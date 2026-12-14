import { whatsapp } from "@/services/whatsapp";
import { updateSession, resetSession } from "@/services/database";
import { config } from "@/config";
import { SESSION_STATE } from "@/config/constants";
import { onswitch, OnswitchError } from "@/services/onswitch";
import { startOnswitchTopup } from "@/services/onswitchTopup";
import { formatCurrency } from "@/utils/helpers";
import { createLogger } from "@/utils/logger";

const logger = createLogger("onramp-bot");

// ============================================
// Add money by bank transfer, from any country Onswitch serves:
//   /onramp -> pick the country (list) -> pick the currency (only if the country has more than one) -> type the amount
//   -> we send the one-time bank account to pay. The balance is credited when the signed webhook says it landed.
// ============================================

const LIST_MAX_ROWS = 10; // WhatsApp's limit per list message; rows beyond it are reached by typing the country name
const cancelHint = "Send /cancel to stop.";

type Flow = { country?: string; currency?: string };

export function onrampEnabled(): boolean {
  return config.onswitch.enabled && !!config.treasury.address;
}

export async function startOnramp(phone: string, user: any) {
  if (!onrampEnabled()) return whatsapp.sendTextMessage(phone, "Adding money by bank transfer isn't available right now. Please try again later.");
  let countries;
  try {
    countries = await onswitch.countries();
  } catch (error: any) {
    logger.warn("Could not load countries", { error: error?.message });
    return whatsapp.sendTextMessage(phone, "I couldn't load the list of countries. Please try again in a moment.");
  }
  if (!countries.length) return whatsapp.sendTextMessage(phone, "No countries are available for bank top-ups right now.");
  await updateSession(user.id, SESSION_STATE.ONRAMP_COUNTRY, {});
  const shown = countries.slice(0, LIST_MAX_ROWS);
  const sent = await whatsapp.sendListMessage(
    phone,
    `*Add money*\n\nWhich country are you paying from? Pick one, or type the country name.\n\n${cancelHint}`,
    "Choose country",
    [{ title: "Countries", rows: shown.map((c) => ({ id: `onr_c_${c.country}`, title: c.name.slice(0, 24), description: c.currencies.join(", ") })) }]
  );
  if (!sent) await whatsapp.sendTextMessage(phone, `Which country are you paying from? Type the country name, e.g. *${countries[0].name}*.`);
}

async function askCurrencyOrAmount(phone: string, user: any, country: string, currencies: string[]) {
  if (currencies.length === 1) return askAmount(phone, user, country, currencies[0]);
  await updateSession(user.id, SESSION_STATE.ONRAMP_CURRENCY, { country });
  return whatsapp.sendButtonsMessage(
    phone,
    `Which currency will you pay in?`,
    currencies.slice(0, 3).map((c) => ({ id: `onr_cur_${c}`, title: c }))
  );
}

async function askAmount(phone: string, user: any, country: string, currency: string) {
  await updateSession(user.id, SESSION_STATE.ONRAMP_AMOUNT, { country, currency });
  return whatsapp.sendTextMessage(phone, `How much do you want to pay in *${currency}*? Reply with an amount, e.g. *${currency === "NGN" ? "5000" : "100"}*.\n\n${cancelHint}`);
}

export async function handleOnrampStep(phone: string, user: any, state: string, flowData: Flow, action?: string, text?: string) {
  const typed = (text || "").trim();
  if (/^\/?cancel$/i.test(typed)) {
    await resetSession(user.id);
    return whatsapp.sendTextMessage(phone, "Cancelled.");
  }

  if (state === SESSION_STATE.ONRAMP_COUNTRY) {
    const countries = await onswitch.countries();
    const code = action?.startsWith("onr_c_") ? action.slice(6) : undefined;
    const q = typed.toLowerCase();
    const match = countries.find((c) => c.country === code) || countries.find((c) => c.name.toLowerCase() === q || c.country.toLowerCase() === q || c.currencies.some((cur) => cur.toLowerCase() === q));
    if (!match) return whatsapp.sendTextMessage(phone, `I don't have that country for bank top-ups. Type another country name, or ${cancelHint.toLowerCase()}`);
    return askCurrencyOrAmount(phone, user, match.country, match.currencies);
  }

  if (state === SESSION_STATE.ONRAMP_CURRENCY) {
    const countries = await onswitch.countries();
    const entry = countries.find((c) => c.country === flowData.country);
    const picked = (action?.startsWith("onr_cur_") ? action.slice(8) : typed).toUpperCase();
    if (!entry || !entry.currencies.includes(picked)) return whatsapp.sendTextMessage(phone, `Pick one of: ${entry?.currencies.join(", ") ?? "the buttons above"}.`);
    return askAmount(phone, user, entry.country, picked);
  }

  // ONRAMP_AMOUNT
  const amount = Number(typed.replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) {
    if (!/\d/.test(typed)) {
      await resetSession(user.id);
      return whatsapp.sendTextMessage(phone, "Okay, I stopped that top-up. Send /onramp to start again.");
    }
    return whatsapp.sendTextMessage(phone, `That doesn't look like an amount. Reply with a number, or ${cancelHint.toLowerCase()}`);
  }
  const { country, currency } = flowData;
  if (!country || !currency) {
    await resetSession(user.id);
    return startOnramp(phone, user);
  }
  const r = await startOnswitchTopup({ userId: user.id, amount, country, currency });
  if (!r.ok) {
    if (r.reason === "below_minimum") return whatsapp.sendTextMessage(phone, `${r.message} Reply with a larger amount.`);
    await resetSession(user.id);
    return whatsapp.sendTextMessage(phone, r.message);
  }
  await resetSession(user.id);
  const d = r.order.deposit;
  if (!d) return whatsapp.sendTextMessage(phone, "I couldn't get the payment account. Please try again.");
  return whatsapp.sendTextMessage(
    phone,
    `*Pay this account*\n\nAmount: *${formatCurrency(d.amount, currency)}*\nBank: ${d.bank_name}\nAccount number: *${d.account_number}*\nAccount name: ${d.account_name}\n\n` +
      `Send exactly that amount from your bank app. The account works once and expires in about 30 minutes. I'll message you the moment your balance is credited.`
  );
}
