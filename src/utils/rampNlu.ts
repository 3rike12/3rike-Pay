// ============================================
// Plain-language requests for the two bank ramps, so nobody has to remember /onramp and /offramp:
//   "add money", "top up", "fund my wallet", "deposit 5000"            -> onramp  (bank transfer in)
//   "cash out", "withdraw", "send my money to my bank in Ghana"        -> offramp (bank or mobile money out)
// Deliberately narrow: anything about stocks, purses, bills, gifts or invoices is left to the handlers that own those words,
// and only short messages count, so a long sentence that happens to contain "deposit" is never hijacked.
// ============================================

export type RampIntent = "onramp" | "offramp";

const OTHER_PRODUCT = /\b(stocks?|shares?|invest\w*|portfolio|purses?|bills?|t-?bills?|loans?|gift\w*|invoice\w*|airtime|data|crypto invoice)\b/i;

const OFFRAMP = [
  /\bcash ?-? ?out\b/i,
  /\boff ?-? ?ramp\b/i,
  /\bwithdraw(al|ing)?\b/i,
  /\b(send|move|transfer|take|get|pull)\b.{0,25}\b(my )?(money|cash|funds|usdc|dollars?|naira)\b.{0,25}\b(out|home|to (my|a|the) (bank|mobile|momo|account)|to (ghana|kenya|nigeria|uganda|tanzania|rwanda|zambia|south africa|cameroon|senegal))\b/i,
];

const ONRAMP = [
  /^\s*(please\s+)?(top ?-? ?up|topup)\b/i,
  /\b(add|put|load|deposit|fund|top ?-? ?up|topup)\b.{0,25}\b(money|funds?|cash|naira|usdc|dollars?|balance|wallet|account)\b/i,
  /\b(buy|get)\b.{0,10}\busdc\b/i,
  /\b(on ?-? ?ramp|bank transfer in)\b/i,
  /^\s*deposit\b/i,
  /\bi want to (add|deposit|fund)\b/i,
];

export function parseRampIntent(text: string): RampIntent | null {
  const t = (text || "").trim();
  if (!t || t.length > 90 || t.startsWith("/")) return null;
  if (OTHER_PRODUCT.test(t)) return null;
  if (OFFRAMP.some((r) => r.test(t))) return "offramp";
  if (ONRAMP.some((r) => r.test(t))) return "onramp";
  return null;
}
