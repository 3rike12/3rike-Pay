import { whatsapp } from "@/services/whatsapp";
import { updateSession, resetSession } from "@/services/database";
import { ledger } from "@/services/ledger";
import { config } from "@/config";
import { SESSION_STATE } from "@/config/constants";
import { onswitch, type OnswitchPayoutCountry } from "@/services/onswitch";
import { quotePayout, startOnswitchCashout } from "@/services/onswitchCashout";
import { fromUsd } from "@/services/treasury";
import { formatCurrency } from "@/utils/helpers";
import { createLogger } from "@/utils/logger";
import type { RampDetails } from "@/utils/stockNlu";

const logger = createLogger("offramp-bot");

// ============================================
// Cash out to any country (Onswitch off-ramp).
//
// The person may say everything in one sentence ("cash out 50 dollars to my GTBank 0123456789") or nothing ("withdraw").
// `advance` looks at what is known and asks for the next missing piece, in this order:
//   which money (balance / stocks wallet) -> country -> currency -> bank or mobile money -> amount (priced) ->
//   bank + account (or network + number) -> account holder -> confirm.
// Nothing said by the person is trusted blindly: the country, currency and bank are checked against Onswitch's own lists,
// a Nigerian account's owner is looked up and shown, and the whole payout is read back for a Yes before any money moves.
// The money is taken when they say yes, and put back if the payout fails.
// ============================================

const STOP = "Send /cancel to stop.";
const LIST_MAX_ROWS = 10;

type Step = "source" | "country" | "currency" | "channel" | "amount" | "bank" | "account" | "network" | "phone" | "name" | "confirm";
interface Flow {
  step?: Step;
  source?: string; // the currency the money leaves: the balance's own currency, or "USD" for the stocks wallet
  country?: string;
  currency?: string;
  channel?: string;
  amount?: number;
  bankText?: string; // a bank name the person said, not yet matched to a code
  bankCode?: string;
  bankName?: string;
  account?: string;
  network?: string;
  phone?: string;
  holder?: string;
  receive?: number;
  rate?: number;
  usdc?: number;
  /** What was said up front, kept only until `advance` has used it. */
  said?: RampDetails;
}

export interface OfframpDeps {
  balanceCurrency: string;
  blockedByKyc: () => Promise<boolean>;
}

const save = (userId: string, flow: Flow, step: Step) => updateSession(userId, SESSION_STATE.OFFRAMP, { ...flow, step } as Record<string, unknown>);
const say = (phone: string, text: string) => whatsapp.sendTextMessage(phone, text);

/** Match what the person said ("Ghana", "gh", "GHS") to a country we pay out to. */
export function matchPayoutCountry(list: OnswitchPayoutCountry[], said?: string, currency?: string): OnswitchPayoutCountry | undefined {
  const q = (said || "").trim().toLowerCase();
  if (q) {
    const hit = list.find((c) => c.country.toLowerCase() === q || c.name.toLowerCase() === q || c.currencies.some((cur) => cur.toLowerCase() === q));
    if (hit) return hit;
  }
  const cur = (currency || "").toUpperCase();
  if (cur && cur !== "USD") return list.find((c) => c.currencies.includes(cur));
  return undefined;
}

export async function startOfframp(phone: string, user: any, deps: OfframpDeps, said: RampDetails = {}) {
  if (!config.onswitch?.enabled) return say(phone, "Cash-outs to other countries aren't available right now.");
  if (await deps.blockedByKyc()) return true;
  return advance(phone, user, { said }, deps);
}

async function advance(phone: string, user: any, flow: Flow, deps: OfframpDeps) {
  const said = flow.said ?? {};
  const cur = deps.balanceCurrency.toUpperCase();

  // 1. Which money.
  if (!flow.source) {
    const [bal, usd] = await Promise.all([
      cur === "USD" ? Promise.resolve(0) : ledger.getBalance(user.id, cur).catch(() => 0),
      ledger.getBalance(user.id, "USD").catch(() => 0),
    ]);
    const options: Array<{ id: string; title: string; currency: string }> = [];
    if (bal > 0) options.push({ id: `ofr_src_${cur}`, title: `Balance (${cur})`.slice(0, 20), currency: cur });
    if (usd > 0) options.push({ id: "ofr_src_USD", title: "Stocks wallet (USD)".slice(0, 20), currency: "USD" });
    if (!options.length) {
      await resetSession(user.id);
      return say(phone, "You don't have any money to cash out yet.\n\nAdd money by saying *add money*, or sell some stocks and it lands in your stocks wallet.");
    }
    const wanted = said.source === "stocks" ? "USD" : said.source === "balance" ? cur : undefined;
    const pick = options.find((o) => o.currency === wanted) ?? (options.length === 1 ? options[0] : undefined);
    if (!pick) {
      await save(user.id, flow, "source");
      return whatsapp.sendButtonsMessage(phone, `*Cash out*\n\nWhich money do you want to cash out?\n\nBalance: ${formatCurrency(bal, cur)}\nStocks wallet: ${formatCurrency(usd, "USD")}`, options.map((o) => ({ id: o.id, title: o.title })));
    }
    flow = { ...flow, source: pick.currency };
  }

  // 2. Country (and the currency and channel that go with it).
  let list: OnswitchPayoutCountry[];
  try {
    list = await onswitch.payoutCountries();
  } catch (error: any) {
    logger.warn("Could not load payout countries", { error: error?.message });
    await resetSession(user.id);
    return say(phone, "I couldn't load the list of countries. Please try again in a moment.");
  }
  if (!list.length) {
    await resetSession(user.id);
    return say(phone, "No countries are available for cash-outs right now.");
  }
  if (!flow.country) {
    const m = matchPayoutCountry(list, said.country, said.targetCurrency);
    if (m) flow = { ...flow, country: m.country };
  }
  const entry = list.find((c) => c.country === flow.country);
  if (!entry) {
    await save(user.id, flow, "country");
    const sent = await whatsapp.sendListMessage(
      phone,
      `*Cash out*\n\nWhich country are you sending money to? Pick one, or type the country name.\n\n${STOP}`,
      "Choose country",
      [{ title: "Countries", rows: list.slice(0, LIST_MAX_ROWS).map((c) => ({ id: `ofr_c_${c.country}`, title: c.name.slice(0, 24), description: c.currencies.join(", ") })) }]
    );
    if (!sent) await say(phone, `Which country are you sending money to? Type the country name, e.g. *${list[0].name}*.`);
    return;
  }

  if (!flow.currency) {
    const want = [said.targetCurrency, said.currency].map((c) => (c || "").toUpperCase()).find((c) => entry.currencies.includes(c));
    if (want) flow = { ...flow, currency: want };
    else if (entry.currencies.length === 1) flow = { ...flow, currency: entry.currencies[0] };
    else {
      await save(user.id, flow, "currency");
      return whatsapp.sendButtonsMessage(phone, "Which currency should they receive?", entry.currencies.slice(0, 3).map((c) => ({ id: `ofr_cur_${c}`, title: c })));
    }
  }

  if (!flow.channel) {
    const asked = said.channel && entry.channels.includes(said.channel) ? said.channel : undefined;
    // A mobile number or network with no bank named means mobile money; a bank name or account number means a bank.
    const guess = asked ?? (said.network || said.mobile ? (entry.channels.includes("MOBILEMONEY") ? "MOBILEMONEY" : undefined) : said.bank || said.account ? (entry.channels.includes("BANK") ? "BANK" : undefined) : undefined);
    if (guess) flow = { ...flow, channel: guess };
    else if (entry.channels.length === 1) flow = { ...flow, channel: entry.channels[0] };
    else {
      await save(user.id, flow, "channel");
      return whatsapp.sendButtonsMessage(phone, "How should they receive it?", entry.channels.slice(0, 3).map((c) => ({ id: `ofr_ch_${c}`, title: c === "MOBILEMONEY" ? "Mobile money" : c === "BANK" ? "Bank account" : c.slice(0, 20) })));
    }
  }

  // 3. Amount, in the money it leaves. "50 dollars" from a naira balance is worked out here; the price is shown before anything is sent.
  if (!flow.amount && said.amount) {
    const said3 = (said.currency || "").toUpperCase();
    if (!said3 || said3 === flow.source) flow = { ...flow, amount: said.amount };
    else if (said3 === "USD") flow = { ...flow, amount: Math.ceil(fromUsd(said.amount, flow.source!) * 100) / 100 };
  }
  if (!flow.amount) {
    const bal = await ledger.getBalance(user.id, flow.source!).catch(() => 0);
    await save(user.id, flow, "amount");
    return say(phone, `How much do you want to cash out? You have *${formatCurrency(bal, flow.source!)}*. Reply with an amount in ${flow.source}.\n\n${STOP}`);
  }
  if (flow.receive === undefined) {
    const bal = await ledger.getBalance(user.id, flow.source!).catch(() => 0);
    if (flow.amount > bal) {
      await save(user.id, { ...flow, amount: undefined }, "amount");
      return say(phone, `You only have ${formatCurrency(bal, flow.source!)}. Reply with a smaller amount.`);
    }
    try {
      const q = await quotePayout({ sourceCurrency: flow.source!, amount: flow.amount, country: flow.country!, currency: flow.currency!, channel: flow.channel! });
      flow = { ...flow, receive: q.receive, rate: q.rate, usdc: q.usdc };
    } catch (error: any) {
      await save(user.id, { ...flow, amount: undefined }, "amount");
      return say(phone, `${error?.message || "I couldn't price that."} Reply with a different amount, or send /cancel.`);
    }
  }

  // 4. Where it goes.
  if (flow.channel === "MOBILEMONEY") {
    if (!flow.network) {
      if (said.network) flow = { ...flow, network: said.network.toUpperCase() };
      else {
        await save(user.id, flow, "network");
        return say(phone, `Which mobile money network? Type it, e.g. *MTN*.\n\n${STOP}`);
      }
    }
    if (!flow.phone) {
      if (said.mobile) flow = { ...flow, phone: said.mobile };
      else {
        await save(user.id, flow, "phone");
        return say(phone, `What is the mobile money number?\n\n${STOP}`);
      }
    }
  } else {
    if (!flow.bankCode) {
      const banks = await onswitch.institutions(flow.country!, flow.currency, flow.channel).catch(() => []);
      if (!banks.length) flow = { ...flow, bankCode: "-", bankName: "" }; // this country has no bank list: the account number is enough
      else {
        const text = (flow.bankText || said.bank || "").trim().toLowerCase();
        if (!text) {
          await save(user.id, flow, "bank");
          return say(phone, `Which bank? Type the name, e.g. *GTBank*.\n\n${STOP}`);
        }
        const exact = banks.find((b) => b.name.toLowerCase() === text);
        const matches = exact ? [exact] : banks.filter((b) => b.name.toLowerCase().includes(text));
        if (matches.length === 0) {
          await save(user.id, { ...flow, bankText: undefined }, "bank");
          return say(phone, `I couldn't find a bank called "${flow.bankText || said.bank}". Try a shorter name.`);
        }
        if (matches.length > 1) {
          await save(user.id, { ...flow, bankText: text }, "bank");
          return whatsapp.sendListMessage(phone, `Several banks match "${text}". Pick yours:`, "Choose bank", [
            { title: "Banks", rows: matches.slice(0, LIST_MAX_ROWS).map((b) => ({ id: `ofr_b_${b.code}`, title: b.name.slice(0, 24) })) },
          ]);
        }
        flow = { ...flow, bankCode: matches[0].code, bankName: matches[0].name };
      }
    }
    if (!flow.account) {
      const said2 = said.account;
      if (said2 && /^[A-Za-z0-9]{5,34}$/.test(said2)) flow = { ...flow, account: said2 };
      else {
        await save(user.id, flow, "account");
        return say(phone, `What is the account number${flow.bankName ? " at " + flow.bankName : ""}?\n\n${STOP}`);
      }
    }
  }

  // 5. Who owns it. A Nigerian bank account is looked up, so a wrong number is caught before money moves.
  if (!flow.holder) {
    if (flow.channel !== "MOBILEMONEY" && flow.country === "NG" && flow.bankCode && flow.bankCode !== "-" && flow.account) {
      const found = await onswitch.lookupAccount("NG", { account_number: flow.account, bank_code: flow.bankCode });
      if (found) flow = { ...flow, holder: found.accountName };
    }
    if (!flow.holder && said.holder) flow = { ...flow, holder: said.holder };
    if (!flow.holder) {
      await save(user.id, flow, "name");
      return say(phone, `What is the account holder's full name?\n\n${STOP}`);
    }
  }

  // 6. Read it all back.
  await save(user.id, { ...flow, said: undefined }, "confirm");
  const dest = flow.channel === "MOBILEMONEY" ? `${flow.holder}\n${flow.network} · ${flow.phone}` : `${flow.holder}\n${flow.bankName ? flow.bankName + " · " : ""}${flow.account}`;
  return whatsapp.sendButtonsMessage(
    phone,
    `*Confirm cash-out*\n\nYou send: *${formatCurrency(flow.amount!, flow.source!)}*\nThey receive: *${formatCurrency(flow.receive!, flow.currency!)}*\nRate: ${Math.round(flow.rate! * 100) / 100} ${flow.currency} per $1\n\n${dest}\n\nTap *Yes* to send it, or *No* to stop.`,
    [{ id: "ofr_yes", title: "Yes" }, { id: "ofr_no", title: "No" }]
  );
}

export async function handleOfframpStep(phone: string, user: any, flow: Flow, deps: OfframpDeps, action?: string, text?: string) {
  const typed = (text || "").trim();
  if (/^\/?(cancel|stop)$/i.test(typed) || action === "ofr_no") {
    await resetSession(user.id);
    return say(phone, "Cancelled. Nothing was sent.");
  }
  // What was said up front is spent once the first question is asked; later answers fill one gap each.
  const base: Flow = { ...flow, said: flow.said };
  const step = flow.step;

  if (step === "source") {
    const code = action?.startsWith("ofr_src_") ? action.slice(8) : undefined;
    if (!code) return say(phone, "Tap one of the buttons to pick which money to cash out.");
    return advance(phone, user, { ...base, source: code }, deps);
  }

  if (step === "country") {
    const list = await onswitch.payoutCountries();
    const code = action?.startsWith("ofr_c_") ? action.slice(6) : undefined;
    const entry = list.find((c) => c.country === code) || matchPayoutCountry(list, typed);
    if (!entry) return say(phone, `I don't pay out to that country. Type another country name, or send /cancel.`);
    return advance(phone, user, { ...base, country: entry.country }, deps);
  }

  if (step === "currency") {
    const entry = (await onswitch.payoutCountries()).find((c) => c.country === flow.country);
    const picked = (action?.startsWith("ofr_cur_") ? action.slice(8) : typed).toUpperCase();
    if (!entry || !entry.currencies.includes(picked)) return say(phone, `Pick one of: ${entry?.currencies.join(", ") ?? "the buttons above"}.`);
    return advance(phone, user, { ...base, currency: picked }, deps);
  }

  if (step === "channel") {
    const ch = action?.startsWith("ofr_ch_") ? action.slice(7) : "";
    if (!ch) return say(phone, "Tap one of the buttons.");
    return advance(phone, user, { ...base, channel: ch }, deps);
  }

  if (step === "amount") {
    const amount = Number(typed.replace(/[^0-9.]/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) {
      if (!/\d/.test(typed)) {
        await resetSession(user.id);
        return say(phone, "Okay, I stopped that cash-out. Say *cash out* to start again.");
      }
      return say(phone, "That doesn't look like an amount. Reply with a number, or send /cancel.");
    }
    return advance(phone, user, { ...base, amount, receive: undefined, said: { ...base.said, amount: undefined } }, deps);
  }

  if (step === "bank") {
    const code = action?.startsWith("ofr_b_") ? action.slice(6) : undefined;
    if (code) {
      const banks = await onswitch.institutions(flow.country!, flow.currency, flow.channel).catch(() => []);
      const hit = banks.find((b) => b.code === code);
      if (hit) return advance(phone, user, { ...base, bankCode: hit.code, bankName: hit.name }, deps);
    }
    if (!typed) return say(phone, "Type the bank's name.");
    return advance(phone, user, { ...base, bankText: typed, said: { ...base.said, bank: undefined } }, deps);
  }

  if (step === "account") {
    const account = typed.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9-]{5,34}$/.test(account)) return say(phone, "That doesn't look like an account number. Check it and send it again.");
    return advance(phone, user, { ...base, account, said: { ...base.said, account: undefined } }, deps);
  }

  if (step === "network") {
    if (typed.length < 2) return say(phone, "Type the mobile money network, e.g. *MTN*.");
    return advance(phone, user, { ...base, network: typed.toUpperCase() }, deps);
  }

  if (step === "phone") {
    const num = typed.replace(/[^\d+]/g, "");
    if (num.replace(/\D/g, "").length < 8) return say(phone, "That doesn't look like a phone number. Send it again.");
    return advance(phone, user, { ...base, phone: num }, deps);
  }

  if (step === "name") {
    if (typed.length < 3) return say(phone, "Send the account holder's full name.");
    return advance(phone, user, { ...base, holder: typed }, deps);
  }

  if (step === "confirm") {
    if (!(action === "ofr_yes" || /^(yes|y|confirm)$/i.test(typed))) return say(phone, "Tap *Yes* to send the cash-out, or *No* to stop.");
    await resetSession(user.id);
    const beneficiary: Record<string, string> =
      flow.channel === "MOBILEMONEY"
        ? { holder_type: "INDIVIDUAL", holder_name: flow.holder!, mobile_network: flow.network!, mobile_number: flow.phone! }
        : { holder_type: "INDIVIDUAL", holder_name: flow.holder!, account_number: flow.account!, ...(flow.bankCode && flow.bankCode !== "-" ? { bank_code: flow.bankCode } : {}) };
    const r = await startOnswitchCashout({
      userId: user.id,
      sourceCurrency: flow.source!,
      amount: flow.amount!,
      country: flow.country!,
      currency: flow.currency!,
      channel: flow.channel!,
      beneficiary,
      who: flow.holder!,
    });
    if (!r.ok) return say(phone, r.message);
    return say(
      phone,
      `*Cash-out started*\n\n${formatCurrency(flow.amount!, flow.source!)} → ${formatCurrency(r.quote.receive, flow.currency!)}\n${flow.holder}\n\n` +
        (r.status === "awaiting_signature" ? "We're processing this now. We'll message you when it's been sent." : "It usually arrives within minutes. We'll message you when it's sent.")
    );
  }

  await resetSession(user.id);
  return say(phone, "Say *cash out* to start a cash-out.");
}
