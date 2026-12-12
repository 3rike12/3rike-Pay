import { parseBillsRequest } from "@/utils/billsNlu";
import { OrderRefused } from "@/services/orderErrors";
import * as bills from "@/services/bills";
import { config } from "@/config";
import { createLogger } from "@/utils/logger";
import crypto from "node:crypto";

const logger = createLogger("bills-bot");

export interface BillsBotDeps {
  send(phone: string, text: string): Promise<unknown>;
  money(amount: number, currency: string): string;
  balanceOf(userId: string, currency: string): Promise<number>;
}

const NGN = "NGN";
const ref = (kind: string) => `${kind}-${crypto.randomUUID()}`;
const bills_ = (units: bigint) => (Number(units) / 1e6).toLocaleString("en-NG", { maximumFractionDigits: 4 });

const HELP = [
  "*Naira T-bills* 🇳🇬 (testnet demo)",
  "• *buy ₦5000 of tbills*: put naira into T-bills",
  "• *my tbills*: what you hold and what it's worth",
  "• *sell my tbills*: cash out to your naira wallet",
  "• *borrow ₦2000 against my tbills*: a loan, with your bills as security",
  "• *my loan* / *repay my loan*",
].join("\n");

/** Naira T-bills over WhatsApp. `tryHandle` answers only messages that are clearly about them and returns false otherwise. */
export function createBillsBot(deps: BillsBotDeps) {
  const m = (n: number) => deps.money(n, NGN);

  async function tryHandle(phone: string, user: any, text: string): Promise<boolean> {
    if (!bills.billsEnabled()) return false;
    const req = parseBillsRequest(text);
    if (!req) return false;
    try {
      switch (req.intent) {
        case "help":
          await deps.send(phone, HELP);
          return true;
        case "holdings": {
          const [h, price, loans] = await Promise.all([bills.holdings(user.id), bills.billPrice(), bills.openLoans(user.id)]);
          if (h.units <= 0n && !loans.length) {
            await deps.send(phone, `You don't hold any naira T-bills yet. Try *buy ₦5000 of tbills*.\n\nA bill is worth ${price.toFixed(4)} naira today and grows a little every day.`);
            return true;
          }
          const lines = [`*Your naira T-bills*`, `${bills_(h.units)} bills, worth about *${m(h.value)}*`, `Price per bill: ${price.toFixed(4)} naira`];
          if (loans.length) lines.push("", ...loans.map((l) => `Loan: you owe ${m(l.owed)} (borrowed ${m(l.principal)}), ${bills_(l.collateralUnits)} bills held as security.`));
          const limit = await bills.borrowLimit(user.id);
          if (limit > 0) lines.push("", `You can borrow up to ${m(limit)} against them.`);
          await deps.send(phone, lines.join("\n"));
          return true;
        }
        case "buy": {
          const r = await bills.buyBills({ reference: ref("bill-buy"), userId: user.id, naira: req.naira });
          if (r.state === "filled") await deps.send(phone, `✅ Bought ${bills_(r.units)} naira T-bills for ${m(r.naira)}.\n\nThey grow in value every day. Send *my tbills* to see them.`);
          else if (r.state === "refunded") await deps.send(phone, `That didn't go through, so your naira is back in your wallet. (${r.failure ?? "the price moved"})`);
          else await deps.send(phone, `⏳ Your ${m(r.naira)} is going into T-bills. It's taking a moment: we'll message you when it's done.`);
          return true;
        }
        case "sell": {
          let units: bigint | undefined;
          if (req.naira) {
            const price = await bills.billPrice();
            units = BigInt(Math.ceil((req.naira / price) * 1e6));
          }
          const r = await bills.sellBills({ reference: ref("bill-sell"), userId: user.id, units });
          if (r.state === "filled") await deps.send(phone, `✅ Sold your T-bills. ${m(r.naira)} is now in your naira wallet.`);
          else if (r.state === "refunded") await deps.send(phone, `That didn't go through, so your bills are back with you. (${r.failure ?? "the price moved"})`);
          else await deps.send(phone, `⏳ Cashing out your T-bills. It's taking a moment: we'll message you when it's done.`);
          return true;
        }
        case "borrow": {
          const loan = await bills.borrow({ reference: ref("bill-loan"), userId: user.id, naira: req.naira });
          await deps.send(phone, `✅ ${m(loan.principal)} is in your naira wallet.\n\nYour T-bills (${bills_(loan.collateralUnits)}) are held as security until you repay. Interest is ${config.bills.loanRatePercent}% a year. Send *repay my loan* any time.`);
          return true;
        }
        case "loans": {
          const loans = await bills.openLoans(user.id);
          await deps.send(phone, loans.length ? loans.map((l) => `You owe *${m(l.owed)}* (borrowed ${m(l.principal)} at ${l.rateBps / 100}% a year). Send *repay my loan* to pay it off and get your T-bills back.`).join("\n\n") : "You don't have a loan.");
          return true;
        }
        case "repay": {
          const l = await bills.repay({ userId: user.id });
          await deps.send(phone, `✅ Loan repaid: ${m(l.owed)}. Your ${bills_(l.collateralUnits)} T-bills are back with you.`);
          return true;
        }
      }
    } catch (error: any) {
      if (error instanceof OrderRefused || error?.name === "OrderRefused") {
        await deps.send(phone, error.message);
        return true;
      }
      logger.error("Bills request failed", { error: error?.message });
      await deps.send(phone, "Something went wrong with that. Please try again in a moment.");
      return true;
    }
    return false;
  }

  return { tryHandle };
}
