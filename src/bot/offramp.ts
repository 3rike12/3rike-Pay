import { whatsapp } from "@/services/whatsapp";
import { updateSession, resetSession } from "@/services/database";
import { ledger } from "@/services/ledger";
import { config } from "@/config";
import { SESSION_STATE } from "@/config/constants";
import { onswitch, type OnswitchPayoutCountry } from "@/services/onswitch";
import { quotePayout, startOnswitchCashout } from "@/services/onswitchCashout";
import { formatCurrency } from "@/utils/helpers";
import { createLogger } from "@/utils/logger";

const logger = createLogger("offramp-bot");

// ============================================
// Cash out to any country (Onswitch off-ramp), one conversation:
//   /offramp -> which money (balance or stocks wallet) -> country -> currency -> bank or mobile money -> amount
//   -> bank / account (or mobile network / number) -> name -> confirm -> sent.
// The money is taken from the balance the moment they say yes, and put back if the payout fails.
// ============================================

const STOP = "Send /cancel to stop.";
const LIST_MAX_ROWS = 10;

type Step = "source" | "country" | "currency" | "channel" | "amount" | "bank" | "account" | "network" | "phone" | "name" | "confirm";
interface Flow {
  step?: Step;
  source?: string; // the currency the money leaves, "USD" for the stocks wallet
  country?: string;
  currency?: string;
  channel?: string;
  amount?: number;
  bankCode?: string;
  bankName?: string;
  account?: string;
  network?: string;
  phone?: string;
  holder?: string;
  receive?: number;
  rate?: number;
  usdc?: number;
}

const save = (userId: string, flow: Flow) => updateSession(userId, SESSION_STATE.OFFRAMP, flow as Record<string, unknown>);
const say = (phone: string, text: string) => whatsapp.sendTextMessage(phone, text);

export async function startOfframp(phone: string, user: any, deps: { balanceCurrency: string; blockedByKyc: () => Promise<boolean> }) {
  if (!config.onswitch.enabled) return say(phone, "Cash-outs to other countries aren't available right now.");
  if (await deps.blockedByKyc()) return true;
  const cur = deps.balanceCurrency.toUpperCase();
  const [bal, usd] = await Promise.all([
    cur === "USD" ? Promise.resolve(0) : ledger.getBalance(user.id, cur).catch(() => 0),
    ledger.getBalance(user.id, "USD").catch(() => 0),
  ]);
  const options: Array<{ id: string; title: string; currency: string }> = [];
  if (bal > 0) options.push({ id: `ofr_src_${cur}`, title: `Balance (${cur})`.slice(0, 20), currency: cur });
  if (usd > 0) options.push({ id: "ofr_src_USD", title: "Stocks wallet (USD)".slice(0, 20), currency: "USD" });
  if (!options.length) {
    return say(phone, "You don't have any money to cash out yet.\n\nAdd money with */onramp*, or sell some stocks and it lands in your stocks wallet.");
  }
  if (options.length === 1) return askCountry(phone, user, { source: options[0].currency });
  await save(user.id, { step: "source" });
  return whatsapp.sendButtonsMessage(phone, `*Cash out*\n\nWhich money do you want to cash out?\n\nBalance: ${formatCurrency(bal, cur)}\nStocks wallet: ${formatCurrency(usd, "USD")}`, options.map((o) => ({ id: o.id, title: o.title })));
}

async function askCountry(phone: string, user: any, flow: Flow) {
  let countries: OnswitchPayoutCountry[];
  try {
    countries = await onswitch.payoutCountries();
  } catch (error: any) {
    logger.warn("Could not load payout countries", { error: error?.message });
    return say(phone, "I couldn't load the list of countries. Please try again in a moment.");
  }
  if (!countries.length) return say(phone, "No countries are available for cash-outs right now.");
  await save(user.id, { ...flow, step: "country" });
  const sent = await whatsapp.sendListMessage(
    phone,
    `*Cash out*\n\nWhich country are you sending money to? Pick one, or type the country name.\n\n${STOP}`,
    "Choose country",
    [{ title: "Countries", rows: countries.slice(0, LIST_MAX_ROWS).map((c) => ({ id: `ofr_c_${c.country}`, title: c.name.slice(0, 24), description: c.currencies.join(", ") })) }]
  );
  if (!sent) await say(phone, `Which country are you sending money to? Type the country name, e.g. *${countries[0].name}*.`);
}

async function askAmount(phone: string, user: any, flow: Flow) {
  const bal = await ledger.getBalance(user.id, flow.source!).catch(() => 0);
  await save(user.id, { ...flow, step: "amount" });
  return say(phone, `How much do you want to cash out? You have *${formatCurrency(bal, flow.source!)}*. Reply with an amount in ${flow.source}.\n\n${STOP}`);
}

async function askChannelOrAmount(phone: string, user: any, flow: Flow, entry: OnswitchPayoutCountry) {
  if (entry.channels.length === 1) return askAmount(phone, user, { ...flow, channel: entry.channels[0] });
  await save(user.id, { ...flow, step: "channel" });
  return whatsapp.sendButtonsMessage(phone, "How should they receive it?", entry.channels.slice(0, 3).map((c) => ({ id: `ofr_ch_${c}`, title: c === "MOBILEMONEY" ? "Mobile money" : c === "BANK" ? "Bank account" : c.slice(0, 20) })));
}

async function askBeneficiary(phone: string, user: any, flow: Flow) {
  if (flow.channel === "MOBILEMONEY") {
    await save(user.id, { ...flow, step: "network" });
    return say(phone, `Which mobile money network? Type it, e.g. *MTN*.\n\n${STOP}`);
  }
  await save(user.id, { ...flow, step: "bank" });
  return say(phone, `Which bank? Type the name, e.g. *GTBank*.\n\n${STOP}`);
}

async function askConfirm(phone: string, user: any, flow: Flow) {
  await save(user.id, { ...flow, step: "confirm" });
  const dest = flow.channel === "MOBILEMONEY" ? `${flow.holder}\n${flow.network} · ${flow.phone}` : `${flow.holder}\n${flow.bankName ? flow.bankName + " · " : ""}${flow.account}`;
  return whatsapp.sendButtonsMessage(
    phone,
    `*Confirm cash-out*\n\nYou send: *${formatCurrency(flow.amount!, flow.source!)}*\nThey receive: *${formatCurrency(flow.receive!, flow.currency!)}*\nRate: ${Math.round(flow.rate! * 100) / 100} ${flow.currency} per $1\n\n${dest}\n\nTap *Yes* to send it, or *No* to stop.`,
    [{ id: "ofr_yes", title: "Yes" }, { id: "ofr_no", title: "No" }]
  );
}

export async function handleOfframpStep(phone: string, user: any, flow: Flow, action?: string, text?: string) {
  const typed = (text || "").trim();
  if (/^\/?(cancel|stop)$/i.test(typed) || action === "ofr_no") {
    await resetSession(user.id);
    return say(phone, "Cancelled. Nothing was sent.");
  }
  const step = flow.step;

  if (step === "source") {
    const code = action?.startsWith("ofr_src_") ? action.slice(8) : undefined;
    if (!code) return say(phone, "Tap one of the buttons to pick which money to cash out.");
    return askCountry(phone, user, { source: code });
  }

  if (step === "country") {
    const countries = await onswitch.payoutCountries();
    const code = action?.startsWith("ofr_c_") ? action.slice(6) : undefined;
    const q = typed.toLowerCase();
    const entry = countries.find((c) => c.country === code) || countries.find((c) => c.name.toLowerCase() === q || c.country.toLowerCase() === q || c.currencies.some((cur) => cur.toLowerCase() === q));
    if (!entry) return say(phone, `I don't pay out to that country. Type another country name, or send /cancel.`);
    if (entry.currencies.length > 1) {
      await save(user.id, { ...flow, country: entry.country, step: "currency" });
      return whatsapp.sendButtonsMessage(phone, "Which currency should they receive?", entry.currencies.slice(0, 3).map((c) => ({ id: `ofr_cur_${c}`, title: c })));
    }
    return askChannelOrAmount(phone, user, { ...flow, country: entry.country, currency: entry.currencies[0] }, entry);
  }

  if (step === "currency") {
    const entry = (await onswitch.payoutCountries()).find((c) => c.country === flow.country);
    const picked = (action?.startsWith("ofr_cur_") ? action.slice(8) : typed).toUpperCase();
    if (!entry || !entry.currencies.includes(picked)) return say(phone, `Pick one of: ${entry?.currencies.join(", ") ?? "the buttons above"}.`);
    return askChannelOrAmount(phone, user, { ...flow, currency: picked }, entry);
  }

  if (step === "channel") {
    const ch = action?.startsWith("ofr_ch_") ? action.slice(7) : "";
    if (!ch) return say(phone, "Tap one of the buttons.");
    return askAmount(phone, user, { ...flow, channel: ch });
  }

  if (step === "amount") {
    const amount = Number(typed.replace(/[^0-9.]/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) {
      if (!/\d/.test(typed)) {
        await resetSession(user.id);
        return say(phone, "Okay, I stopped that cash-out. Send /offramp to start again.");
      }
      return say(phone, "That doesn't look like an amount. Reply with a number, or send /cancel.");
    }
    const bal = await ledger.getBalance(user.id, flow.source!).catch(() => 0);
    if (amount > bal) return say(phone, `You only have ${formatCurrency(bal, flow.source!)}. Reply with a smaller amount.`);
    try {
      const q = await quotePayout({ sourceCurrency: flow.source!, amount, country: flow.country!, currency: flow.currency!, channel: flow.channel! });
      return askBeneficiary(phone, user, { ...flow, amount, receive: q.receive, rate: q.rate, usdc: q.usdc });
    } catch (error: any) {
      return say(phone, `${error?.message || "I couldn't price that."} Try a different amount, or send /cancel.`);
    }
  }

  if (step === "bank") {
    const banks = await onswitch.institutions(flow.country!, flow.currency, flow.channel).catch(() => []);
    // This country has no bank list: take the account number as it is.
    if (!banks.length) return save(user.id, { ...flow, step: "account" }).then(() => say(phone, `What is the account number?\n\n${STOP}`));
    const code = action?.startsWith("ofr_b_") ? action.slice(6) : undefined;
    const q = typed.toLowerCase();
    let hit = banks.find((b) => b.code === code) || banks.find((b) => b.name.toLowerCase() === q);
    if (!hit) {
      const matches = banks.filter((b) => b.name.toLowerCase().includes(q));
      if (matches.length === 0) return say(phone, `I couldn't find a bank called "${typed}". Try a shorter name.`);
      if (matches.length > 1) {
        return whatsapp.sendListMessage(phone, `Several banks match "${typed}". Pick yours:`, "Choose bank", [
          { title: "Banks", rows: matches.slice(0, LIST_MAX_ROWS).map((b) => ({ id: `ofr_b_${b.code}`, title: b.name.slice(0, 24) })) },
        ]);
      }
      hit = matches[0];
    }
    await save(user.id, { ...flow, bankCode: hit.code, bankName: hit.name, step: "account" });
    return say(phone, `What is the account number at ${hit.name}?\n\n${STOP}`);
  }

  if (step === "account") {
    const account = typed.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9-]{5,34}$/.test(account)) return say(phone, "That doesn't look like an account number. Check it and send it again.");
    // Where the bank can tell us the owner, show it so a wrong number is caught before any money moves.
    if (flow.country === "NG" && flow.bankCode) {
      const found = await onswitch.lookupAccount("NG", { account_number: account, bank_code: flow.bankCode });
      if (found) return askConfirm(phone, user, { ...flow, account, holder: found.accountName });
    }
    await save(user.id, { ...flow, account, step: "name" });
    return say(phone, `What is the account holder's full name?\n\n${STOP}`);
  }

  if (step === "network") {
    if (typed.length < 2) return say(phone, "Type the mobile money network, e.g. *MTN*.");
    await save(user.id, { ...flow, network: typed.toUpperCase(), step: "phone" });
    return say(phone, `What is the mobile money number?\n\n${STOP}`);
  }

  if (step === "phone") {
    const num = typed.replace(/[^\d+]/g, "");
    if (num.replace(/\D/g, "").length < 8) return say(phone, "That doesn't look like a phone number. Send it again.");
    await save(user.id, { ...flow, phone: num, step: "name" });
    return say(phone, `What is the account holder's full name?\n\n${STOP}`);
  }

  if (step === "name") {
    if (typed.length < 3) return say(phone, "Send the account holder's full name.");
    return askConfirm(phone, user, { ...flow, holder: typed });
  }

  if (step === "confirm") {
    if (!(action === "ofr_yes" || /^(yes|y|confirm)$/i.test(typed))) return say(phone, "Tap *Yes* to send the cash-out, or *No* to stop.");
    await resetSession(user.id);
    const beneficiary: Record<string, string> =
      flow.channel === "MOBILEMONEY"
        ? { holder_type: "INDIVIDUAL", holder_name: flow.holder!, mobile_network: flow.network!, mobile_number: flow.phone! }
        : { holder_type: "INDIVIDUAL", holder_name: flow.holder!, account_number: flow.account!, ...(flow.bankCode ? { bank_code: flow.bankCode } : {}) };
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
  return startOfframpHint(phone);
}

const startOfframpHint = (phone: string) => say(phone, "Send /offramp to start a cash-out.");
