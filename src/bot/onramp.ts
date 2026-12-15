import { whatsapp } from "@/services/whatsapp";
import { updateSession, resetSession } from "@/services/database";
import { config } from "@/config";
import { SESSION_STATE } from "@/config/constants";
import { onswitch, type OnswitchCountry } from "@/services/onswitch";
import { startOnswitchTopup } from "@/services/onswitchTopup";
import { formatCurrency } from "@/utils/helpers";
import { createLogger } from "@/utils/logger";
import type { RampDetails } from "@/utils/stockNlu";

const logger = createLogger("onramp-bot");

// ============================================
// Add money by bank transfer, from any country Onswitch serves.
//
// The person may say it all at once ("add 20000 naira") or nothing ("add money"). `advance` looks at what is known and asks
// only for the next missing piece: country -> currency (only when the country has more than one) -> amount -> the one-time
// bank account to pay. The balance is credited when the signed webhook says the money landed.
// ============================================

const LIST_MAX_ROWS = 10; // WhatsApp's limit per list message; further countries are reached by typing the name
const cancelHint = "Send /cancel to stop.";

type Flow = { country?: string; currency?: string; amount?: number };

export function onrampEnabled(): boolean {
  return !!config.onswitch?.enabled && !!config.treasury.address;
}

/** Match what the person said ("Ghana", "gh", "GHS") to a country we can take money from. */
export function matchCountry(countries: OnswitchCountry[], said?: string, currency?: string): OnswitchCountry | undefined {
  const q = (said || "").trim().toLowerCase();
  if (q) {
    const hit = countries.find((c) => c.country.toLowerCase() === q || c.name.toLowerCase() === q || c.currencies.some((cur) => cur.toLowerCase() === q));
    if (hit) return hit;
  }
  const cur = (currency || "").toUpperCase();
  if (cur && cur !== "USD") return countries.find((c) => c.currencies.includes(cur));
  return undefined;
}

export async function startOnramp(phone: string, user: any, said: RampDetails = {}) {
  if (!onrampEnabled()) return whatsapp.sendTextMessage(phone, "Adding money by bank transfer isn't available right now. Please try again later.");
  let countries: OnswitchCountry[];
  try {
    countries = await onswitch.countries();
  } catch (error: any) {
    logger.warn("Could not load countries", { error: error?.message });
    return whatsapp.sendTextMessage(phone, "I couldn't load the list of countries. Please try again in a moment.");
  }
  if (!countries.length) return whatsapp.sendTextMessage(phone, "No countries are available for bank top-ups right now.");

  const flow: Flow = {};
  const entry = matchCountry(countries, said.country, said.targetCurrency || said.currency);
  if (entry) {
    flow.country = entry.country;
    const want = [said.targetCurrency, said.currency].map((c) => (c || "").toUpperCase()).find((c) => entry.currencies.includes(c));
    if (want) flow.currency = want;
    // An amount only counts when it is in the money they will pay in (not "20 dollars" for a naira payment).
    const amountCur = (said.currency || "").toUpperCase();
    if (said.amount && (!amountCur || entry.currencies.includes(amountCur))) flow.amount = said.amount;
  }
  return advance(phone, user, flow, countries);
}

async function advance(phone: string, user: any, flow: Flow, countries?: OnswitchCountry[]) {
  const all = countries ?? (await onswitch.countries());
  const entry = all.find((c) => c.country === flow.country);

  if (!entry) {
    await updateSession(user.id, SESSION_STATE.ONRAMP_COUNTRY, {});
    const sent = await whatsapp.sendListMessage(
      phone,
      `*Add money*\n\nWhich country are you paying from? Pick one, or type the country name.\n\n${cancelHint}`,
      "Choose country",
      [{ title: "Countries", rows: all.slice(0, LIST_MAX_ROWS).map((c) => ({ id: `onr_c_${c.country}`, title: c.name.slice(0, 24), description: c.currencies.join(", ") })) }]
    );
    if (!sent) await whatsapp.sendTextMessage(phone, `Which country are you paying from? Type the country name, e.g. *${all[0].name}*.`);
    return;
  }

  if (!flow.currency) {
    if (entry.currencies.length === 1) flow = { ...flow, currency: entry.currencies[0] };
    else {
      await updateSession(user.id, SESSION_STATE.ONRAMP_CURRENCY, { ...flow });
      return whatsapp.sendButtonsMessage(phone, `Which currency will you pay in?`, entry.currencies.slice(0, 3).map((c) => ({ id: `onr_cur_${c}`, title: c })));
    }
  }

  if (!flow.amount) {
    await updateSession(user.id, SESSION_STATE.ONRAMP_AMOUNT, { ...flow });
    return whatsapp.sendTextMessage(phone, `How much do you want to pay in *${flow.currency}*? Reply with an amount, e.g. *${flow.currency === "NGN" ? "5000" : "100"}*.\n\n${cancelHint}`);
  }

  const r = await startOnswitchTopup({ userId: user.id, amount: flow.amount, country: flow.country!, currency: flow.currency! });
  if (!r.ok) {
    if (r.reason === "below_minimum") {
      await updateSession(user.id, SESSION_STATE.ONRAMP_AMOUNT, { country: flow.country, currency: flow.currency });
      return whatsapp.sendTextMessage(phone, `${r.message} Reply with a larger amount.`);
    }
    await resetSession(user.id);
    return whatsapp.sendTextMessage(phone, r.message);
  }
  await resetSession(user.id);
  const d = r.order.deposit;
  if (!d) return whatsapp.sendTextMessage(phone, "I couldn't get the payment account. Please try again.");
  return whatsapp.sendTextMessage(
    phone,
    `*Pay this account*\n\nAmount: *${formatCurrency(d.amount, flow.currency!)}*\nBank: ${d.bank_name}\nAccount number: *${d.account_number}*\nAccount name: ${d.account_name}\n\n` +
      `Send exactly that amount from your bank app. The account works once and expires in about 30 minutes. I'll message you the moment your balance is credited.`
  );
}

export async function handleOnrampStep(phone: string, user: any, state: string, flowData: Flow, action?: string, text?: string) {
  const typed = (text || "").trim();
  if (/^\/?cancel$/i.test(typed)) {
    await resetSession(user.id);
    return whatsapp.sendTextMessage(phone, "Cancelled.");
  }
  const countries = await onswitch.countries();

  if (state === SESSION_STATE.ONRAMP_COUNTRY) {
    const code = action?.startsWith("onr_c_") ? action.slice(6) : undefined;
    const match = countries.find((c) => c.country === code) || matchCountry(countries, typed);
    if (!match) return whatsapp.sendTextMessage(phone, `I don't have that country for bank top-ups. Type another country name, or ${cancelHint.toLowerCase()}`);
    return advance(phone, user, { country: match.country }, countries);
  }

  if (state === SESSION_STATE.ONRAMP_CURRENCY) {
    const entry = countries.find((c) => c.country === flowData.country);
    const picked = (action?.startsWith("onr_cur_") ? action.slice(8) : typed).toUpperCase();
    if (!entry || !entry.currencies.includes(picked)) return whatsapp.sendTextMessage(phone, `Pick one of: ${entry?.currencies.join(", ") ?? "the buttons above"}.`);
    return advance(phone, user, { country: entry.country, currency: picked }, countries);
  }

  // ONRAMP_AMOUNT
  const amount = Number(typed.replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) {
    if (!/\d/.test(typed)) {
      await resetSession(user.id);
      return whatsapp.sendTextMessage(phone, "Okay, I stopped that top-up. Say *add money* to start again.");
    }
    return whatsapp.sendTextMessage(phone, `That doesn't look like an amount. Reply with a number, or ${cancelHint.toLowerCase()}`);
  }
  if (!flowData.country || !flowData.currency) {
    await resetSession(user.id);
    return startOnramp(phone, user);
  }
  return advance(phone, user, { ...flowData, amount }, countries);
}
