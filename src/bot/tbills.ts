import type { Quote, BorrowQuote, PositionView, Collateral } from "@/services/tbillVault";
import { parseStockRequest } from "@/utils/stockNlu";
import type { PreviousRequest, Understood } from "@/services/tbillIntent";
import type { TbillRequestRow } from "@/services/tbillRequests";

// ============================================
// T-bills in the bot: plain-language buying of tokenized Nigerian T-bills, against assets a person already
// holds (XLM, cNGN) so nothing is sold. TESTNET.
//
//   - The bot quotes, then sends a link. The person signs in THEIR OWN wallet on that page: the bot never has
//     their keys or their money, and the signature is the confirmation, so there is no YES step in chat.
//   - A message is only handled when it clearly mentions T-bills, so stocks, invoices and transfers are never hijacked.
//   - Everything it needs from outside is passed in, so it can be tested without WhatsApp or a database.
// ============================================

export const TBILLS_HELP = [
  "*T-bills* (testnet demo)",
  "Buy tokenized Nigerian T-bills against what you already hold, without selling it:",
  "",
  "• *borrow against 100 XLM to buy tbills*: lock XLM, we lend the naira",
  "• *invest 200 USDC in 182 day tbills*: USDC works too, and you pick the term (91, 182 or 364 days)",
  "• *my tbills*: what you hold",
  "• *link stellar wallet G…*: tie your wallet to this chat, so quotes only ask you to sign",
  "",
  "You sign in your own wallet. We never hold your keys.",
].join("\n");

export const DEFAULT_LTV_BPS = 4000;
const TENORS = [91, 182, 364];

export type TbillIntent =
  | { action: "help" }
  | { action: "list" }
  | { action: "need_amount" }
  | { action: "unsupported_asset" }
  | { action: "exit" }
  | { action: "earn_hint" }
  | { action: "quote"; kind: "borrow"; collateral: Collateral; amount: number; tenorDays: number; ltvBps: number };

const MENTIONS_TBILLS = /\bt[\s-]?bills?\b|\btreasury[\s-]+bills?\b|\bnigerian\s+t[\s-]?bills?\b/i;

/** "5k" -> 5000, "1,500.50" -> 1500.5. Null when there is no amount. */
function amountIn(text: string): number | null {
  const m = /(\d[\d,]*(?:\.\d+)?)\s*(k|m)?(?=$|[^a-z]|xlm|usdc|usd|lumens?|ngn|cngn|naira)/i.exec(text.replace(/\b(91|182|364)\s*[- ]?days?\b/gi, " ").replace(/\d+\s*%/g, " ").replace(/\b\d+\s*(?:months?|years?)\b/gi, " "));
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  return n * (m[2]?.toLowerCase() === "k" ? 1_000 : m[2]?.toLowerCase() === "m" ? 1_000_000 : 1);
}

function tenorIn(text: string): number {
  const days = /\b(91|182|364)\s*[- ]?days?\b/i.exec(text);
  if (days) return Number(days[1]);
  if (/\b(?:12\s*months?|1\s*year|a\s*year|one\s*year)\b/i.test(text)) return 364;
  if (/\b(?:6|six)\s*months?\b/i.test(text)) return 182;
  if (/\b(?:3|three)\s*months?\b/i.test(text)) return 91;
  return 91;
}

export type WalletIntent = { action: "link"; address: string } | { action: "show" } | { action: "unlink" } | { action: "bad_address" };

const ADDRESS_IN_TEXT = /\bG[A-Z2-7]{55}\b/;
const LOOKS_LIKE_ADDRESS = /\bG[A-Z0-9]{20,}\b/;

/**
 * Linking a Stellar wallet. Narrow on purpose, so a message about the normal wallet balance is never taken:
 * it must carry a Stellar address, or say "stellar" together with wallet/address.
 */
export function parseWallet(text: string): WalletIntent | null {
  const t = text.trim();
  const address = ADDRESS_IN_TEXT.exec(t)?.[0];
  const aboutStellarWallet = /\bstellar\b/i.test(t) && /\b(wallet|address)\b/i.test(t);
  if (/\bunlink\b|\b(remove|forget|disconnect)\b/i.test(t) && aboutStellarWallet) return { action: "unlink" };
  if (address && /\b(link|connect|use|set|add|save|my|wallet|address|stellar)\b/i.test(t)) return { action: "link", address };
  // They tried to link something that is not an address (a typo, a truncated copy): say so rather than ignore it.
  if (!address && /\b(link|connect|set|add|save)\b/i.test(t) && aboutStellarWallet) {
    return LOOKS_LIKE_ADDRESS.test(t) ? { action: "bad_address" } : { action: "show" };
  }
  if (aboutStellarWallet && /\b(my|show|which|what)\b/i.test(t)) return { action: "show" };
  return null;
}

const EARN_WORDS = /\b(earn|interest|yield|returns?|profit|grow|make money|work for me|without selling|not sell|don'?t want to sell|keep my)\b|\bto work\b/i;
const INVEST_VERBS = /\b(invest|lock|borrow|stake|put|use|deposit)\b/i;
const ASKS_RETURN = /\bhow much (will|would|can|do) i (make|earn|get)\b/i;
// Not "\b": there is no word boundary between a digit and a letter, so "5xlm" would not be seen as XLM.
const ASSET_WORDS = /(?<![a-z])(xlm|lumens?|stellar|usdc|usd coin)(?![a-z])/gi;
/** Words around an asset that are never part of a company's name. */
const FILLER = /\b(usd|coin|for|a|an|the|my|in|into|of|to|on|with|one|three|six|twelve|\d+|days?|weeks?|months?|years?|tbills?|bills?|it|them|this|that|me|please|help|some|all|any|and|but|i|have|dont|don'?t|wanna|want|would|like|can|could|you|just|now|today|not|no|sell|selling|sold|keep|without|hold|own|still|but|earn|earning|interest|yield|profit|returns?|grow|make|money|invest|investing|borrow|lock|more)\b/gi;
const XLM_RE = /(?<![a-z])(xlm|lumens?|stellar)(?![a-z])/i;
const USDC_RE = /(?<![a-z])(usdc|usd coin)(?![a-z])/i;
const CNGN_RE = /(?<![a-z])(cngn|c-ngn|naira|ngn)(?![a-z])/i;

/**
 * Does the message clearly name a stock? Only clear cases count: a plain "buy/invest N in <company>" request (the strict stock
 * parser, not its guessing classifier, which reads almost anything as a stock), or an explicit word like "stock" or "shares".
 * What is left over once the asset words and the filler and time words are taken out is a stock name. Anything less clear is
 * left to the model, whose instructions say that buying a stock or company is not this.
 */
export function namesAStock(raw: string): boolean {
  // "200usdc" and "5xlm" are read as "200 usdc" and "5 xlm", which is how the stock parser expects an amount.
  const text = raw.replace(/(\d)(?=[a-z])/gi, "$1 ");
  if (/\b(stocks?|shares?|equit(?:y|ies)|etfs?|nasdaq|nyse|s&p)\b/i.test(text)) return true;
  const stock = parseStockRequest(text) as ({ intent: string; query?: string } | null);
  if (!stock || stock.intent === "plan") return false;
  const left = (stock.query ?? "")
    .replace(ASSET_WORDS, " ")
    .replace(FILLER, " ")
    .trim();
  return left.length > 0;
}

/**
 * A cheap look at whether a message could be about this at all, so the model is only asked about those. Anything about XLM, USDC,
 * T-bills, borrowing or collateral, a Stellar address, or earning on what you hold.
 */
export function mightBeMine(text: string): boolean {
  const t = text || "";
  if (/\bG[A-Z2-7]{20,}/.test(t)) return true;
  if (/(?<![a-z])(xlm|lumens?|stellar|usdc|usd coin|t[\s-]?bills?|treasury|collateral|borrow\w*|without selling|crypto|coins?|tokens?)(?![a-z])/i.test(t)) return true;
  return /\b(earn|interest|yield|returns?|grow|passive)\b/i.test(t) && /\b(money|savings?|funds?|holdings?|naira|assets?|what i (have|hold|own))\b/i.test(t);
}

/**
 * A message that never says "T-bill" but is plainly about putting XLM or USDC to work ("invest 5 XLM", "can I earn on
 * my USDC"). Only tried after the strict parse found nothing. It never takes a real stock request: "invest 200 USDC in
 * Tesla" has a stock name in it, and goes to the stock bot.
 */
export function parseTbillsLoose(text: string): TbillIntent | null {
  const t = text.trim();
  const xlm = XLM_RE.test(t);
  const usdc = USDC_RE.test(t);
  if (!xlm && !usdc) return null;
  if (!(INVEST_VERBS.test(t) || EARN_WORDS.test(t) || ASKS_RETURN.test(t))) return null;

  if (namesAStock(t)) return null;

  const amount = amountIn(t);
  if (amount === null) return { action: "earn_hint" };
  const pct = /(\d{1,2})\s*%/.exec(t);
  return { action: "quote", kind: "borrow", collateral: usdc && !xlm ? "USDC" : "XLM", amount, tenorDays: tenorIn(t), ltvBps: pct ? Number(pct[1]) * 100 : DEFAULT_LTV_BPS };
}

/** What a message about T-bills is asking for, or null when it is not about T-bills at all. */
export function parseTbills(text: string): TbillIntent | null {
  const t = text.trim();
  if (!MENTIONS_TBILLS.test(t)) return null;

  // "sell my tbills": there is no early exit, so say so instead of showing a list that looks like an answer.
  if (/\b(sell|withdraw|cash ?out|redeem|exit|liquidate|cancel|close)\b/i.test(t) && !/\b(buy|invest|borrow|lock)\b/i.test(t)) return { action: "exit" };
  if (/\b(my|show|list|view|check)\b.*\b(t[\s-]?bills?|treasury)/i.test(t) && !/\b(buy|invest|borrow|lock)\b/i.test(t)) return { action: "list" };
  if (/\b(how|what|explain|help|about)\b/i.test(t) && !/\d/.test(t)) return { action: "help" };

  const amount = amountIn(t);
  const wantsLoan = /\b(borrow|against|without selling|keep my|lock|collateral)\b/i.test(t);
  const xlm = XLM_RE.test(t);
  const usdc = USDC_RE.test(t);
  const cngn = CNGN_RE.test(t);

  const hasAsset = xlm || usdc || cngn;
  // An amount, an asset and "tbill" is a request even with no verb: "5 xlm tbill 182 days".
  if (!/\b(buy|invest|borrow|lock|get|put)\b/i.test(t) && !(amount !== null && hasAsset)) return { action: "help" };
  if (amount === null) return { action: "need_amount" };
  const tenorDays = tenorIn(t);

  if (xlm || usdc) {
    const pct = /(\d{1,2})\s*%/.exec(t);
    const ltvBps = pct ? Number(pct[1]) * 100 : DEFAULT_LTV_BPS;
    return { action: "quote", kind: "borrow", collateral: usdc ? "USDC" : "XLM", amount, tenorDays, ltvBps };
  }
  // Naira (cNGN) is what the loan is paid in, not something to borrow against: say what does work.
  if (cngn) return { action: "unsupported_asset" };
  // An amount but no asset: ask for the asset rather than guess one.
  return { action: "help" };
}

const ngn = (n: number) => `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const units = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 4 });
const DEMO_NOTE = "_Testnet demo: no real money moves._";

/** `wallet` is the person's linked wallet (shortened), or null if they have not linked one. */
export function quoteMessage(q: Quote, link: string, wallet: string | null = null): string {
  const body = borrowMessage(q, link);
  const note = wallet
    ? `Signing with your linked wallet ${wallet}.`
    : "Tip: send *link stellar wallet G…* once, and next time you only have to sign.";
  return `${body}\n\n${note}`;
}

function borrowMessage(q: BorrowQuote, link: string): string {
  const price = q.collateralValueNgn / q.amount;
  return [
    `*A T-bill without selling your ${q.collateral}*`,
    "",
    `You lock: ${units(q.amount)} ${q.collateral} (about ${ngn(q.collateralValueNgn)})`,
    `Loan, spent on the bill: ${ngn(q.borrowNgn)} (${q.ltvBps / 100}%)`,
    `The ${q.tenorDays}-day T-bill pays: ${ngn(q.faceNgn)}`,
    `Loan interest: ${ngn(q.interestNgn)}`,
    ...(q.billFeeNgn > 0 ? [`3rike fee (${q.billFeeBps / 100}%): ${ngn(q.billFeeNgn)}`] : []),
    "",
    `*You keep about ${ngn(q.profitNgn)} in ${q.tenorDays} days*${q.billFeeNgn > 0 ? " after interest and fees" : ""}, and your ${q.collateral} comes back. Nothing is sold.`,
    "",
    `If ${q.collateral} falls below about ${ngn(q.atRiskPriceNgn)} (now ${ngn(price)}), the position can be closed early: you'd lose the interest and a 5% fee, never the whole ${q.collateral}.`,
    "",
    `Review and sign in your own wallet:\n${link}`,
    "",
    `Your ${q.collateral} stays in your wallet until you sign. The link works for 15 minutes.`,
    DEMO_NOTE,
  ].join("\n");
}

export function resultMessage(row: Pick<TbillRequestRow, "state" | "failure" | "kind" | "collateral" | "amount" | "tenorDays" | "txHash">, txUrl: string | null): string {
  if (row.state === "confirmed") {
    const what = `${units(row.amount)} ${row.collateral} is locked and your ${row.tenorDays}-day T-bill is bought.`;
    return [`✅ *Done.* ${what}`, txUrl ? `Transaction: ${txUrl}` : "", "", "Send *my tbills* to see it."].filter((l, i) => l || i === 2).join("\n");
  }
  return `❌ That didn't go through${row.failure ? `: ${row.failure}` : ""}\n\nNothing was locked or bought. Ask me again whenever you like.`;
}

/** A bill reached maturity and was paid out. `payoutNgn` is the profit, paid in cNGN. */
export function paidOutMessage(p: { collateralUnits: number; collateralSymbol: string; payoutNgn: number }): string {
  return [
    "✅ *Your T-bill paid out.*",
    "",
    `You received ${ngn(p.payoutNgn)} profit in cNGN, and your ${units(p.collateralUnits)} ${p.collateralSymbol} is back in your wallet.`,
    "",
    "Send *my tbills* to see your positions.",
  ].join("\n");
}

/** A position fell past the at-risk line and was closed early. */
export function liquidatedMessage(p: { collateralUnits: number; collateralSymbol: string; seizedUnits: number }): string {
  const back = Math.max(p.collateralUnits - p.seizedUnits, 0);
  return [
    "⚠️ *Your position was closed early.*",
    "",
    `${p.collateralSymbol} fell below the safe level, so the loan interest and a 5% fee were taken from your collateral: ${units(p.seizedUnits)} ${p.collateralSymbol}.`,
    back > 0 ? `The other ${units(back)} ${p.collateralSymbol} is back in your wallet.` : "There was nothing left to return.",
    "",
    "Send *my tbills* to see your positions.",
  ].join("\n");
}

/** "in 3 days", "in 12 min", "in 40 s", or null once it is due. */
export function timeLeft(maturesAtSecs: number, nowMs: number): string | null {
  const secs = Math.ceil(maturesAtSecs - nowMs / 1000);
  if (secs <= 0) return null;
  if (secs < 90) return `in ${secs} s`;
  if (secs < 90 * 60) return `in ${Math.round(secs / 60)} min`;
  if (secs < 48 * 3600) return `in ${Math.round(secs / 3600)} h`;
  return `in ${Math.round(secs / 86400)} days`;
}

export function positionsMessage(rows: PositionView[], nowMs: number = Date.now()): string {
  if (rows.length === 0) return "You don't hold any T-bills yet. Try: *borrow against 100 XLM to buy tbills*.";
  const lines = rows.map((p) => {
    const left = timeLeft(p.maturesAt, nowMs);
    const status = p.settled ? "paid out or closed" : p.atRisk ? "⚠️ at risk" : left ? `matures ${left}` : "ready to pay out";
    const locked = p.collateralUnits > 0 ? `${units(p.collateralUnits)} ${p.collateralSymbol} locked → ` : "";
    return `• ${locked}pays ${ngn(p.faceNgn)} · ${status}`;
  });
  return `*Your T-bills*\n\n${lines.join("\n")}`;
}

export interface TbillBotDeps {
  send(phone: string, text: string): Promise<unknown>;
  /** The page where a person signs. */
  linkFor(reference: string): string;
  quote: {
    borrow(p: { collateral: Collateral; amount: number; ltvBps: number; tenorDays: number }): Promise<BorrowQuote>;
  };
  createRequest(p: { userId: string; quote: Quote }): Promise<{ reference: string }>;
  /** The Stellar wallet a person linked here: a public address only. */
  wallet: {
    get(userId: string): Promise<{ address: string; verified: boolean } | null>;
    link(userId: string, address: string): Promise<unknown>;
    unlink(userId: string): Promise<boolean>;
  };
  /** The positions of every wallet this person has signed with. */
  positions(userId: string): Promise<PositionView[]>;
  /**
   * Optional: read a message the rules above did not understand, with the model. Returns what it means, or null. It can
   * only pick an intent; it never acts. Without it the bot understands the clear phrasings only.
   */
  interpret?(text: string, userId: string, previous: PreviousRequest | null): Promise<Understood | null>;
  /** A message for a failure that should be shown as is (the error's own words), or null for an unexpected one. */
  userMessage(error: unknown): string | null;
}

export function createTbillBot(deps: TbillBotDeps) {
  const say = (phone: string, text: string) => deps.send(phone, text);

  /** True when the message was about T-bills and has been answered; false to let the next handler have it. */
  // The last quote per person for a while, so "make it 200 USDC" or "same for a year" has something to refer to.
  const recent = new Map<string, PreviousRequest & { at: number }>();
  const RECENT_MS = 15 * 60_000;
  const recentFor = (userId: string): PreviousRequest | null => {
    const r = recent.get(userId);
    if (!r || Date.now() - r.at > RECENT_MS) return null;
    return { collateral: r.collateral, amount: r.amount, tenorDays: r.tenorDays };
  };
  /** The model is a convenience: if it fails for any reason the message is simply not understood, as before. */
  const safely = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch {
      return null;
    }
  };

  const shortOf = (a: string) => `${a.slice(0, 5)}…${a.slice(-4)}`;

  async function handleWallet(phone: string, user: any, intent: WalletIntent): Promise<void> {
    switch (intent.action) {
      case "link":
        try {
          await deps.wallet.link(user.id, intent.address);
          await say(phone, `✅ Linked ${shortOf(intent.address)}.\n\nYour T-bill quotes are now tied to this wallet, so the page only asks you to sign, and only this wallet can. Send *unlink stellar wallet* to remove it.`);
        } catch (error) {
          await say(phone, deps.userMessage(error) ?? (error as Error)?.message ?? "I couldn't link that wallet. Please try again.");
        }
        return;
      case "unlink":
        await say(phone, (await deps.wallet.unlink(user.id)) ? "Done, your Stellar wallet is unlinked." : "You don't have a Stellar wallet linked.");
        return;
      case "bad_address":
        await say(phone, "That doesn't look like a complete Stellar address. It starts with G and is 56 characters long. Copy it again from your wallet.");
        return;
      case "show": {
        const link = await deps.wallet.get(user.id);
        await say(phone, link
          ? `Your linked Stellar wallet is ${shortOf(link.address)}${link.verified ? " (verified: you've signed with it)" : " (not yet used to sign)"}.`
          : "You haven't linked a Stellar wallet. Send *link stellar wallet G…* with your address.");
        return;
      }
    }
  }

  async function tryHandle(phone: string, user: any, text: string): Promise<boolean> {
    const walletIntent = parseWallet(text);
    if (walletIntent) {
      await handleWallet(phone, user, walletIntent);
      return true;
    }
    let intent = parseTbills(text) ?? parseTbillsLoose(text);
    // Unsure: the rules found nothing, or only a "how much?" / help even though the message has a number in it (a sign they
    // missed something). If it could be about this, let the model read it. It can only pick an intent; it cannot act.
    const unsure = !intent || (["need_amount", "help", "earn_hint"].includes(intent.action) && /\d/.test(text));
    if (unsure && deps.interpret && mightBeMine(text) && !namesAStock(text)) {
      const read = await safely(() => deps.interpret!(text, user.id, recentFor(user.id)));
      if (read?.kind === "wallet") {
        await handleWallet(phone, user, read.intent);
        return true;
      }
      if (read?.kind === "tbill") intent = read.intent;
    }
    if (!intent) return false;

    switch (intent.action) {
      case "help":
        await say(phone, TBILLS_HELP);
        return true;
      case "need_amount":
        await say(phone, "How much? You can borrow against XLM or USDC. For example *borrow against 100 XLM to buy tbills*, or *invest 200 USDC in tbills*.");
        return true;
      case "exit":
        await say(phone, "T-bills pay out on their own when they mature (91, 182 or 364 days): your XLM or USDC comes back with the profit, and I'll message you. There's no early exit yet.\n\nSend *my tbills* to see yours and when they mature.");
        return true;
      case "earn_hint":
        await say(phone, "You can put your XLM or USDC to work without selling it: lock it, we lend you naira against it, and that buys a T-bill.\n\nTry: *borrow against 100 XLM to buy tbills* or *invest 200 USDC in tbills*.");
        return true;
      case "unsupported_asset":
        await say(phone, "You can borrow against *XLM* or *USDC* to buy T-bills. The loan itself is paid in naira (cNGN), so cNGN isn't something to borrow against.\n\nTry: *borrow against 100 XLM to buy tbills* or *invest 200 USDC in tbills*.");
        return true;
      case "list":
        try {
          await say(phone, positionsMessage(await deps.positions(user.id)));
        } catch (error) {
          await say(phone, deps.userMessage(error) ?? "I couldn't load your T-bills right now. Please try again.");
        }
        return true;
      case "quote":
        try {
          const quote: Quote = await deps.quote.borrow({ collateral: intent.collateral, amount: intent.amount, ltvBps: intent.ltvBps, tenorDays: intent.tenorDays });
          const { reference } = await deps.createRequest({ userId: user.id, quote });
          recent.set(user.id, { collateral: quote.collateral, amount: quote.amount, tenorDays: quote.tenorDays, at: Date.now() });
          const linked = await deps.wallet.get(user.id).catch(() => null);
          await say(phone, quoteMessage(quote, deps.linkFor(reference), linked ? shortOf(linked.address) : null));
        } catch (error) {
          await say(phone, deps.userMessage(error) ?? "I couldn't price that right now. Please try again in a moment.");
        }
        return true;
    }
  }

  async function handleCommand(phone: string, user: any, args: string): Promise<boolean> {
    const a = args.trim();
    if (!a) {
      await say(phone, TBILLS_HELP);
      return true;
    }
    // "/tbills my" and "/tbills borrow 100 XLM" read like the plain sentences they stand for.
    if (await tryHandle(phone, user, /t[\s-]?bills?|treasury/i.test(a) ? a : `${a} tbills`)) return true;
    await say(phone, TBILLS_HELP);
    return true;
  }

  /** `/stellar`: show the linked wallet, `/stellar G…` to link, `/stellar unlink` to remove. */
  async function handleStellarCommand(phone: string, user: any, args: string): Promise<boolean> {
    const a = args.trim();
    const intent: WalletIntent | null = !a ? { action: "show" } : /^unlink|^remove/i.test(a) ? { action: "unlink" } : ADDRESS_IN_TEXT.test(a) ? { action: "link", address: ADDRESS_IN_TEXT.exec(a)![0] } : { action: "bad_address" };
    await handleWallet(phone, user, intent);
    return true;
  }

  return { tryHandle, handleCommand, handleStellarCommand };
}
