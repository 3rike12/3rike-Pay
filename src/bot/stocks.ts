import { parseStockRequest, type StockRequest, type NamedCurrency } from "@/utils/stockNlu";
import { parseStockRequestSmart, looksLikeFollowUp } from "@/nlp/stockIntents";
import { findStock, type StockToken } from "@/services/stocks";
import { checkStockEligibility, eligibilityMessage } from "@/services/stockEligibility";
import type { BuyPreview, SellPreview, StockOrderRow } from "@/services/stockOrders";
import { OrderRefused } from "@/services/orderErrors";

// ============================================
// Stocks in WhatsApp
//
// Understands what a person types ("buy 5k of tesla", "sell half my nvda", "how
// is apple doing", "my stocks") and walks them through it.
//
// Rules this module keeps:
//   - NOTHING is debited until the person says yes to a message that shows the
//     exact cost, what they get, and the worst price they could get.
//   - Pressing yes twice is safe: each confirmation carries one fixed order
//     reference, so a second yes resumes the same order, never makes another.
//   - A quote is only good for a few minutes; after that it is asked again.
//   - A message that is not clearly about stocks is not handled here, so invoices,
//     transfers and top-ups are never hijacked.
//
// Everything it needs from the outside is passed in, so it can be tested without
// WhatsApp or a database.
// ============================================

/** What people can say. Shown by /stocks, "how do stocks work", and the menu. */
export const STOCKS_HELP = [
  "*Stocks*",
  "Buy tokenized stocks from your balance, in your own words:",
  "",
  "• *buy 5000 of Nvidia*: buy with ₦5,000",
  "• *price of Tesla*: price, chart and the month's move",
  "• *my stocks*: what you hold, and what it's worth",
  "• *sell half my Tesla*",
  "• *why is Nvidia up?*: ask the research assistant",
  "• *I have 5000, what should I buy?*: get a plan",
  "",
  "You always see the details and confirm before anything is bought.",
].join("\n");

export const CONFIRM_TTL_MS = 5 * 60_000;

export interface PendingStockOrder {
  id: string;
  kind: "buy" | "sell";
  token: StockToken;
  currency: string;
  /** buy: what the person pays, in their currency. */
  cashAmount?: number;
  /** sell: raw token units, as a string (session data is JSON). */
  units?: string;
  expiresAt: number;
}

export interface StockBotDeps {
  send(phone: string, text: string): Promise<unknown>;
  stocks(): Promise<StockToken[]>;
  setSession(userId: string, data: Record<string, unknown>): Promise<unknown>;
  resetSession(userId: string): Promise<unknown>;
  currencyFor(user: any): string;
  money(amount: number, currency: string): string;
  convert(amount: number, from: string, to: string): number;
  balanceOf(userId: string, currency: string): Promise<number>;
  orders: {
    previewBuy(p: { token: StockToken; cashAmount: number; currency: string }): Promise<BuyPreview>;
    previewSell(p: { token: StockToken; units: bigint; currency: string }): Promise<SellPreview>;
    placeBuy(p: { reference: string; userId: string; token: StockToken; cashAmount: number; currency: string }): Promise<StockOrderRow>;
    placeSell(p: { reference: string; userId: string; token: StockToken; units: bigint; currency: string }): Promise<StockOrderRow>;
    indicativePrice(token: StockToken): Promise<{ usdPerShare: number } | null>;
    unitsForCash(token: StockToken, cashAmount: number, currency: string): Promise<bigint | null>;
  };
  positions: {
    list(userId: string): Promise<Array<{ tokenAddress: string; units: bigint }>>;
    get(userId: string, tokenAddress: string): Promise<bigint>;
  };
  /** The stock each person last talked about, so "why is it up?" has something to be about. */
  recent: {
    get(userId: string): string | null;
    set(userId: string, tokenAddress: string): void;
  };
  /** A market quote for the company's shares (not the trading venue). Null when there is none. */
  market: {
    quote(ticker: string): Promise<{ price: number; changePercent: number; asOf: string } | null>;
  };
  /** A price chart as a picture with its numbers underneath. False when there is none, so the caller can say it in words. */
  chart: {
    send(phone: string, ticker: string, label: string): Promise<boolean>;
  };
  research: {
    /**
     * Put a question to the research assistant. It is given the stocks (never anything about the person), and
     * a budget for "what should I buy" questions. Returns the message to send, or why there is none.
     */
    ask(p: {
      userId: string;
      question: string;
      stocks: StockToken[];
      budget?: { amount: number; currency: string; frequency?: "daily" | "weekly" | "monthly" };
      /** The person's balance currency, which plan amounts are in. */
      currency: string;
    }): Promise<{ kind: "text"; text: string } | { kind: "off" } | { kind: "limit" }>;
  };
  newId(): string;
  now(): number;
}

/** What to say when something unexpected went wrong placing an order. Honest: money may have moved. */
const GENERIC_PLACE_ERROR =
  "Something went wrong while placing that order. If you were charged, the order will finish or be refunded automatically. Send *my stocks* in a few minutes to check.";
const GENERIC_PRICE_ERROR = "I couldn't price that right now. Please try again.";

const userSafe = (error: unknown, fallback: string) => (error instanceof OrderRefused ? error.message : fallback);

const YES = /^(y|yes|yep|yeah|confirm|ok|okay|sure|do it|go ahead|proceed)[.!]*$/i;
const NO = /^(n|no|nope|cancel|stop|abort|never ?mind|dont|don't)[.!]*$/i;

const sharesText = (units: bigint, t: Pick<StockToken, "decimals" | "multiplier">) => {
  const n = (Number(units) / 10 ** t.decimals) * t.multiplier;
  return n >= 100 ? n.toFixed(2) : n.toFixed(4).replace(/\.?0+$/, "") || "0";
};
const label = (t: StockToken) => `${t.name} (${t.ticker})`;
const FINE_PRINT = "_Tokenized stock: an onchain certificate that tracks the share, not the share itself._";

export function createStockBot(deps: StockBotDeps) {
  const say = (phone: string, text: string) => deps.send(phone, text);

  /** The person's amount, in their own balance currency. */
  const inUserCurrency = (amount: number, named: NamedCurrency | undefined, userCurrency: string) =>
    named && named !== userCurrency ? deps.convert(amount, named, userCurrency) : amount;

  async function resolve(phone: string, stocks: StockToken[], query: string, userId?: string): Promise<StockToken | null> {
    const hit = findStock(stocks, query);
    if (hit.kind === "found") {
      if (userId) deps.recent.set(userId, hit.stock.address); // remembered for "why is it up?"
      // A misspelling was matched: say what we took it to mean, so a wrong guess is never silent.
      if (hit.fuzzy) await say(phone, `Assuming you mean ${hit.stock.name} (${hit.stock.ticker}).`);
      return hit.stock;
    }
    if (hit.kind === "ambiguous") {
      const options = hit.matches.slice(0, 5).map((s) => `• ${s.ticker}: ${s.name}`).join("\n");
      await say(phone, `That could be more than one stock:\n\n${options}\n\nSend the ticker you mean, e.g. *buy 5000 of ${hit.matches[0].ticker}*.`);
      return null;
    }
    await say(phone, `I couldn't find a stock called "${query}". Send *stocks* to see what's available.`);
    return null;
  }

  async function propose(phone: string, user: any, pending: PendingStockOrder, body: string) {
    await deps.setSession(user.id, { ...pending });
    return say(phone, `${body}\n\n${FINE_PRINT}\n\nReply *YES* to confirm or *NO* to cancel. This quote is good for 5 minutes.`);
  }

  // ----- reading -----

  async function list(phone: string, stocks: StockToken[]) {
    if (stocks.length === 0) return say(phone, "No stocks are available right now. Please try again shortly.");
    const shown = stocks.slice(0, 20).map((s) => `• ${s.ticker}: ${s.name}`).join("\n");
    const more = stocks.length > 20 ? `\n…and ${stocks.length - 20} more.` : "";
    return say(phone, `*Stocks you can buy*\n\n${shown}${more}\n\nTry: *buy 5000 of ${stocks[0].ticker}*, or ask *how is ${stocks[0].ticker} doing*.`);
  }

  async function holdings(phone: string, user: any, stocks: StockToken[]) {
    const held = await deps.positions.list(user.id);
    if (held.length === 0) return say(phone, "You don't hold any stocks yet. Try: *buy 5000 of Tesla*.");
    const currency = deps.currencyFor(user);
    let total = 0;
    let priced = true;
    const lines: string[] = [];
    for (const h of held) {
      const s = stocks.find((x) => x.address === h.tokenAddress);
      if (!s) {
        lines.push(`• ${h.units} units of ${h.tokenAddress.slice(0, 8)}…`);
        priced = false;
        continue;
      }
      const price = await deps.orders.indicativePrice(s).catch(() => null);
      const shares = (Number(h.units) / 10 ** s.decimals) * s.multiplier;
      if (price) {
        const worth = deps.convert(shares * price.usdPerShare, "USD", currency);
        total += worth;
        lines.push(`• *${s.ticker}*: ${sharesText(h.units, s)} shares, about ${deps.money(Math.round(worth), currency)}`);
      } else {
        priced = false;
        lines.push(`• *${s.ticker}*: ${sharesText(h.units, s)} shares`);
      }
    }
    const foot = priced ? `\n\n*Total: about ${deps.money(Math.round(total), currency)}*` : "";
    return say(phone, `*Your stocks*\n\n${lines.join("\n")}${foot}\n\nSell any time: *sell half my ${stocks.find((x) => x.address === held[0].tokenAddress)?.ticker ?? "stock"}*.`);
  }

  async function quote(phone: string, token: StockToken) {
    const venue = await deps.orders.indicativePrice(token).catch(() => null);
    // The picture and its numbers first. If there is none, the market price in words.
    const sent = await deps.chart.send(phone, token.ticker, label(token)).catch(() => false);
    const lines: string[] = [];
    if (!sent) {
      const market = await deps.market.quote(token.ticker).catch(() => null);
      if (market) {
        const move = market.changePercent === 0 ? "unchanged" : `${market.changePercent > 0 ? "up" : "down"} ${Math.abs(market.changePercent)}%`;
        lines.push(`*${label(token)}*`, `$${market.price.toFixed(2)} per share, ${move} since the previous close (as of ${market.asOf}).`);
      } else if (!venue) lines.push(`*${label(token)}*`, "Price: not available right now.");
      else lines.push(`*${label(token)}*`);
    }
    if (venue) lines.push(`You'd pay about $${venue.usdPerShare.toFixed(2)} per share to buy here right now.`);
    if (token.multiplier !== 1) lines.push(`1 token = ${token.multiplier.toFixed(4)} shares (this changes with dividends).`);
    lines.push("", `To buy: *buy 5000 of ${token.ticker}*`, `To see why it moved: *why is ${token.ticker} up?*`);
    return say(phone, lines.join("\n"));
  }

  // ----- buying and selling -----

  async function buy(phone: string, user: any, token: StockToken, amount: number, named?: NamedCurrency) {
    const currency = deps.currencyFor(user);
    const cashAmount = inUserCurrency(amount, named, currency);
    let preview: BuyPreview;
    try {
      preview = await deps.orders.previewBuy({ token, cashAmount, currency });
    } catch (error) {
      return say(phone, userSafe(error, GENERIC_PRICE_ERROR));
    }
    const balance = await deps.balanceOf(user.id, currency);
    if (balance < cashAmount) {
      const short = cashAmount - balance;
      return say(phone, `You have ${deps.money(balance, currency)} and this needs ${deps.money(cashAmount, currency)}, so you're ${deps.money(Math.ceil(short), currency)} short.\n\nAdd money with */topup*, then send the same request again.`);
    }
    const perShare = Number(preview.estimatedTokenUnits) > 0 ? preview.usd / ((Number(preview.estimatedTokenUnits) / 10 ** token.decimals) * token.multiplier) : null;
    return propose(
      phone, user,
      { id: deps.newId(), kind: "buy", token, currency, cashAmount, expiresAt: deps.now() + CONFIRM_TTL_MS },
      [
        `*Buy ${label(token)}*`,
        "",
        `You pay: *${deps.money(cashAmount, currency)}* (about $${preview.usd.toFixed(2)})`,
        `You get: about *${sharesText(preview.estimatedTokenUnits, token)} shares*${perShare ? ` at $${perShare.toFixed(2)} each` : ""}`,
        `At worst: ${sharesText(preview.minTokenUnits, token)} shares if the price moves`,
        `Balance after: ${deps.money(Math.max(0, balance - cashAmount), currency)}`,
      ].join("\n")
    );
  }

  async function sell(phone: string, user: any, token: StockToken, req: Extract<StockRequest, { intent: "sell" }>) {
    const currency = deps.currencyFor(user);
    const held = await deps.positions.get(user.id, token.address);
    if (held <= 0n) return say(phone, `You don't hold any ${token.ticker}.`);

    let units: bigint | null = null;
    let note = "";
    if (req.fraction !== undefined) {
      units = req.fraction >= 1 ? held : (held * BigInt(Math.round(req.fraction * 10_000))) / 10_000n;
    } else if (req.amount !== undefined) {
      const cash = inUserCurrency(req.amount, req.currency, currency);
      units = await deps.orders.unitsForCash(token, cash, currency);
      if (units === null) return say(phone, "I couldn't price that right now. Please try again.");
      if (units > held) {
        units = held;
        note = "\n\nThat's more than you hold, so this sells all of it.";
      }
    } else {
      return say(phone, `How much ${token.ticker} do you want to sell? For example *sell half my ${token.ticker}*, *sell all my ${token.ticker}* or *sell 2000 of ${token.ticker}*.`);
    }
    if (units <= 0n) return say(phone, "That's too small to sell.");

    let preview: SellPreview;
    try {
      preview = await deps.orders.previewSell({ token, units, currency });
    } catch (error) {
      return say(phone, userSafe(error, GENERIC_PRICE_ERROR));
    }
    const atLeast = deps.money(Math.floor(preview.estimatedCash * 0.99), currency);
    return propose(
      phone, user,
      { id: deps.newId(), kind: "sell", token, currency, units: units.toString(), expiresAt: deps.now() + CONFIRM_TTL_MS },
      `*Sell ${label(token)}*\n\nYou sell: about ${sharesText(units, token)} shares\nYou get: about ${deps.money(preview.estimatedCash, currency)}\nAt worst: about ${atLeast} (if the price moves)${note}`
    );
  }

  // ----- the research assistant -----

  async function ask(phone: string, user: any, question: string, tokens: StockToken[], budget?: { amount: number; currency: string; frequency?: "daily" | "weekly" | "monthly" }) {
    try {
      const r = await deps.research.ask({ userId: user.id, question, stocks: tokens, budget, currency: deps.currencyFor(user) });
      if (r.kind === "off") return say(phone, "The research assistant isn't available yet.");
      if (r.kind === "limit") return say(phone, "You've asked a lot of questions today, so I'll pause there. Please try again tomorrow.");
      return say(phone, r.text);
    } catch {
      // Never show an internal error. The assistant only explains, so nothing was charged or changed.
      return say(phone, "I couldn't answer that just now. Please try again in a moment.");
    }
  }

  const NO_RECURRING = "Repeat buys aren't available yet. To buy once, send *buy 5000 of Tesla*.";

  // ----- the entry points -----

  /**
   * Handle a message if it is about stocks. Returns false when it is not, so the
   * caller carries on with its other handlers.
   */
  /**
   * A message, or each line of a multi-line one ("how about TSLA, what's the price?" then "and can it go up?").
   * A multi-line message is split only when EVERY line is about stocks (a stock request, or after the first line a
   * follow-up); anything else is treated as one message, exactly as before, so other parts of the app are never
   * cut up or claimed.
   */
  async function tryHandle(phone: string, user: any, text: string): Promise<boolean> {
    const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 1 && lines.length <= 4) {
      const talking = !!deps.recent.get(user.id);
      const allAboutStocks = lines.every((l, i) => parseStockRequestSmart(l) !== null || ((i > 0 || talking) && looksLikeFollowUp(l)));
      if (allAboutStocks) {
        for (const line of lines) await handleOne(phone, user, line);
        return true;
      }
    }
    return handleOne(phone, user, text.trim());
  }

  async function handleOne(phone: string, user: any, text: string): Promise<boolean> {
    let req = parseStockRequestSmart(text);
    // "Can it go up?" means nothing alone, but right after talking about a stock it is a question about that stock.
    if (!req && deps.recent.get(user.id) && looksLikeFollowUp(text)) req = { intent: "research", question: text, queries: [] };
    if (!req) return false;

    const eligibility = checkStockEligibility({ phone, country: user?.business?.country });
    if (!eligibility.ok) {
      await say(phone, eligibilityMessage(eligibility));
      return true;
    }

    let stocks: StockToken[];
    try {
      stocks = await deps.stocks();
    } catch {
      await say(phone, "Stocks aren't available right now. Please try again shortly.");
      return true;
    }

    switch (req.intent) {
      case "list":
        await list(phone, stocks);
        return true;
      case "holdings":
        await holdings(phone, user, stocks);
        return true;
      case "quote": {
        const token = await resolve(phone, stocks, req.query, user.id);
        if (token) await quote(phone, token);
        return true;
      }
      case "buy": {
        const token = await resolve(phone, stocks, req.query, user.id);
        if (token) await buy(phone, user, token, req.amount, req.currency);
        return true;
      }
      case "sell": {
        const token = await resolve(phone, stocks, req.query, user.id);
        if (token) await sell(phone, user, token, req);
        return true;
      }
      case "research": {
        const tokens: StockToken[] = [];
        for (const q of req.queries) {
          const token = await resolve(phone, stocks, q, user.id);
          if (!token) return true; // resolve() has already said what is wrong
          tokens.push(token);
        }
        if (tokens.length === 0) {
          // No stock named ("why is it up?"): the one they were just talking about.
          const last = deps.recent.get(user.id);
          const t = last ? stocks.find((x) => x.address === last) : undefined;
          if (t) tokens.push(t);
        }
        if (tokens.length === 0) {
          // Otherwise what they hold, so "should I sell?" has something to be about.
          for (const h of (await deps.positions.list(user.id)).slice(0, 3)) {
            const t = stocks.find((x) => x.address === h.tokenAddress);
            if (t) tokens.push(t);
          }
        }
        if (tokens.length === 0) {
          await say(phone, "Which stock do you mean? For example: *why is Tesla down?* or *should I buy Nvidia?*");
          return true;
        }
        // Show the chart for the first stock they asked about, then the answer.
        await deps.chart.send(phone, tokens[0].ticker, label(tokens[0])).catch(() => false);
        await ask(phone, user, req.question, tokens);
        return true;
      }
      case "plan": {
        if (req.budget === undefined) {
          await say(phone, "How much can you put in, and how often? For example: *I have 5000 a week, what should I buy?*");
          return true;
        }
        const currency = deps.currencyFor(user);
        const amount = inUserCurrency(req.budget, req.currency, currency);
        await ask(phone, user, req.question, stocks.slice(0, 5), { amount, currency, frequency: req.frequency });
        return true;
      }
      case "stocks_help":
        await say(phone, STOCKS_HELP);
        return true;
      case "buy_hint": {
        // They want to buy but did not say how much: show how, never guess an order.
        const hit = req.query ? findStock(stocks, req.query) : null;
        const t = hit?.kind === "found" ? hit.stock : null;
        await say(phone, t ? `How much ${t.name} (${t.ticker}) would you like to buy? For example: *buy 5000 of ${t.ticker}*.` : "Which stock, and how much? For example: *buy 5000 of Nvidia*. Send *stocks* to see how it works.");
        return true;
      }
      case "sell_hint": {
        const hit = req.query ? findStock(stocks, req.query) : null;
        const t = hit?.kind === "found" ? hit.stock : null;
        await say(phone, t ? `How much ${t.ticker} would you like to sell? For example: *sell half my ${t.ticker}* or *sell all my ${t.ticker}*.` : "Which stock, and how much? For example: *sell half my Tesla*. Send *my stocks* to see what you hold.");
        return true;
      }
      case "recurring_buy":
        await say(phone, NO_RECURRING);
        return true;
    }
  }

  /** The person is answering a pending order. */
  async function handleConfirm(phone: string, user: any, flowData: Record<string, unknown>, text: string): Promise<unknown> {
    const pending = flowData as unknown as PendingStockOrder;
    const answer = (text || "").trim();

    if (!pending?.id || !pending.token) {
      await deps.resetSession(user.id);
      return say(phone, "There's nothing waiting for your confirmation.");
    }

    if (NO.test(answer)) {
      await deps.resetSession(user.id);
      return say(phone, "Cancelled. Nothing was charged.");
    }

    if (!YES.test(answer)) {
      // Something else: a new request replaces the old one; anything else is a nudge.
      if (parseStockRequest(answer)) {
        await deps.resetSession(user.id);
        if (await tryHandle(phone, user, answer)) return;
      }
      return say(phone, "Reply *YES* to confirm or *NO* to cancel.");
    }

    if (deps.now() > pending.expiresAt) {
      await deps.resetSession(user.id);
      return say(phone, "That quote has expired because prices move. Send your request again for a fresh one.");
    }

    // One fixed reference per confirmation: a second yes resumes this order, it never makes another.
    const reference = `stk:${pending.id}`;
    await deps.resetSession(user.id);

    try {
      const order =
        pending.kind === "buy"
          ? await deps.orders.placeBuy({ reference, userId: user.id, token: pending.token, cashAmount: pending.cashAmount!, currency: pending.currency })
          : await deps.orders.placeSell({ reference, userId: user.id, token: pending.token, units: BigInt(pending.units!), currency: pending.currency });
      return say(phone, await outcomeMessage(order, pending, user.id));
    } catch (error) {
      return say(phone, userSafe(error, GENERIC_PLACE_ERROR));
    }
  }

  async function outcomeMessage(order: StockOrderRow, pending: PendingStockOrder, userId: string): Promise<string> {
    const t = pending.token;
    switch (order.state) {
      case "filled": {
        const balance = await deps.balanceOf(userId, order.currency).catch(() => null);
        const left = balance === null ? "" : `\nBalance: ${deps.money(balance, order.currency)}`;
        return order.side === "buy"
          ? `*Bought* ✓\n\n${sharesText(order.tokenUnits, t)} shares of ${label(t)}\nPaid: ${deps.money(order.cashAmount, order.currency)}${left}\n\nSee everything you hold: *my stocks*`
          : `*Sold* ✓\n\n${sharesText(order.tokenUnits, t)} shares of ${label(t)}\nReceived: ${deps.money(order.cashAmount, order.currency)}${left}`;
      }
      case "refunded":
        return order.side === "buy"
          ? `The trade couldn't be completed at an acceptable price, so ${deps.money(order.cashAmount, order.currency)} was returned to your balance. Nothing was lost.`
          : `The trade couldn't be completed at an acceptable price, so your shares were returned.`;
      case "failed":
        return `That order didn't go through, and nothing was charged. ${order.failure ?? ""}`.trim();
      default:
        return "Your order is being processed. We'll message you as soon as it's done.";
    }
  }

  /**
   * The message for an order that has now finished, sent to its owner. Used for
   * orders resolved later than the person's own confirmation (a slow venue).
   */
  function settledMessage(order: StockOrderRow, token: StockToken | undefined): string | null {
    if (order.state !== "filled" && order.state !== "refunded") return null;
    const name = token ? label(token) : "your stock";
    const shares = token ? sharesText(order.tokenUnits, token) : "";
    if (order.state === "filled") {
      return order.side === "buy"
        ? `Your order is complete. You bought about ${shares} shares of ${name} for ${deps.money(order.cashAmount, order.currency)}.`
        : `Your order is complete. You sold about ${shares} shares of ${name} and received ${deps.money(order.cashAmount, order.currency)}.`;
    }
    return order.side === "buy"
      ? `Your ${name} order couldn't be completed at an acceptable price, so ${deps.money(order.cashAmount, order.currency)} was returned to your balance.`
      : `Your ${name} sale couldn't be completed at an acceptable price, so your shares were returned.`;
  }

  /** `/stocks`, `/stock TSLA` and `/portfolio`. */
  async function handleCommand(phone: string, user: any, command: string, args: string): Promise<boolean> {
    const a = args.trim();
    if (command === "stocks" && !a) {
      await say(phone, STOCKS_HELP);
      return true;
    }
    const text = command === "portfolio" || command === "holdings" ? "my stocks" : command === "stock" && a ? `price of ${a}` : "list stocks";
    return tryHandle(phone, user, text);
  }

  return { tryHandle, handleConfirm, handleCommand, settledMessage };
}
