import { describe, it, expect, vi } from "vitest";
import { parseTbills, parseTbillsLoose, parseWallet, namesAStock, mightBeMine, createTbillBot, quoteMessage, resultMessage, positionsMessage, timeLeft, DEFAULT_LTV_BPS, TBILLS_HELP } from "@/bot/tbills";
import type { BorrowQuote, PositionView } from "@/services/tbillVault";

const borrowQuote: BorrowQuote = {
  kind: "borrow", collateral: "XLM", amount: 100, ltvBps: 4000, tenorDays: 91,
  collateralValueNgn: 62000, borrowNgn: 24800, faceNgn: 25912.94, interestNgn: 618.3, profitNgn: 494.64, billFeeNgn: 0, billFeeBps: 0, atRiskPriceNgn: 363.12, maxLtvBps: 5000,
};
const usdcQuote: BorrowQuote = { ...borrowQuote, collateral: "USDC", amount: 200, collateralValueNgn: 310000, borrowNgn: 124000, faceNgn: 129564.71, interestNgn: 3091.5, profitNgn: 2473.21, billFeeNgn: 0, billFeeBps: 0, atRiskPriceNgn: 1815.6 };

describe("parseTbills: what a message about T-bills is asking for", () => {
  it("ignores anything that does not mention T-bills, so other commands are never hijacked", () => {
    for (const t of ["buy 5000 of Nvidia", "send 2000 to mum", "borrow against 100 XLM", "invest 10% of my sales", "my balance", "hi", "treasury report"]) {
      expect(parseTbills(t), t).toBeNull();
    }
  });

  it("borrowing against XLM", () => {
    expect(parseTbills("borrow against 100 XLM to buy tbills")).toEqual({ action: "quote", kind: "borrow", collateral: "XLM", amount: 100, tenorDays: 91, ltvBps: DEFAULT_LTV_BPS });
    expect(parseTbills("Invest 250.5 lumens in T-bills without selling")).toMatchObject({ kind: "borrow", collateral: "XLM", amount: 250.5 });
  });

  it("reads the term in days, months or years", () => {
    expect(parseTbills("invest 500 XLM in 182 day tbills")).toMatchObject({ amount: 500, tenorDays: 182 });
    expect(parseTbills("invest 500 XLM in 364-day tbills")).toMatchObject({ tenorDays: 364 });
    expect(parseTbills("invest in 6 month tbills 100 XLM")).toMatchObject({ amount: 100, tenorDays: 182 });
    expect(parseTbills("buy 3 months tbills with 100 xlm")).toMatchObject({ amount: 100, tenorDays: 91 });
    expect(parseTbills("lock 100 xlm for a year of tbills")).toMatchObject({ tenorDays: 364 });
  });

  it("reads how much to borrow when it is said, and never confuses the percent with the amount", () => {
    expect(parseTbills("borrow 50% against 100 XLM to buy tbills")).toMatchObject({ amount: 100, ltvBps: 5000 });
  });

  it("amounts with commas and k", () => {
    expect(parseTbills("borrow against 10,000 XLM to buy tbills")).toMatchObject({ collateral: "XLM", amount: 10000 });
    expect(parseTbills("invest 5k usdc in tbills")).toMatchObject({ collateral: "USDC", amount: 5000 });
    expect(parseTbills("lock 1.5m xlm for tbills")).toMatchObject({ amount: 1_500_000 });
  });

  it("USDC works like XLM: it is something you hold, and can lock without selling", () => {
    expect(parseTbills("borrow against 200 USDC to buy tbills")).toEqual({ action: "quote", kind: "borrow", collateral: "USDC", amount: 200, tenorDays: 91, ltvBps: DEFAULT_LTV_BPS });
    expect(parseTbills("invest 200 usd coin in 182 day tbills")).toMatchObject({ collateral: "USDC", tenorDays: 182 });
  });

  it("only XLM and USDC can be locked: cNGN (naira) is explained, never quoted", () => {
    for (const t of ["buy 10000 cNGN of tbills", "borrow against 10000 cNGN to buy tbills", "invest 5000 naira in tbills", "buy 5k ngn tbills"]) {
      expect(parseTbills(t), t).toEqual({ action: "unsupported_asset" });
    }
    // Naira mentioned alongside a real asset does not change what is being locked.
    expect(parseTbills("borrow against 100 XLM, paid out in naira, to buy tbills")).toMatchObject({ kind: "borrow", collateral: "XLM" });
  });

  it("asks for what is missing instead of guessing", () => {
    expect(parseTbills("buy tbills")).toEqual({ action: "need_amount" });
    expect(parseTbills("buy 5000 tbills")).toEqual({ action: "help" }); // an amount but no asset to lock
  });

  it("my tbills and questions", () => {
    expect(parseTbills("my tbills")).toEqual({ action: "list" });
    expect(parseTbills("show my t-bills")).toEqual({ action: "list" });
    expect(parseTbills("how do tbills work?")).toEqual({ action: "help" });
    expect(parseTbills("what are treasury bills")).toEqual({ action: "help" });
  });
});

function setup(overrides: Record<string, unknown> = {}) {
  const sent: string[] = [];
  const deps: any = {
    send: vi.fn(async (_p: string, t: string) => void sent.push(t)),
    linkFor: (ref: string) => `https://3rike.test/invest/${ref}`,
    quote: { borrow: vi.fn(async () => borrowQuote) },
    createRequest: vi.fn(async () => ({ reference: "REF123" })),
    positions: vi.fn(async () => [] as PositionView[]),
    wallet: { get: vi.fn(async () => null), link: vi.fn(async () => ({})), unlink: vi.fn(async () => true) },
    userMessage: (e: any) => (e?.userFacing ? e.message : null),
    ...overrides,
  };
  return { bot: createTbillBot(deps), deps, sent };
}
const user = { id: "u1", phone: "2348000000000" };

describe("the T-bill bot", () => {
  it("quotes a loan, records the request, and sends a link to sign (no YES step)", async () => {
    const { bot, deps, sent } = setup();
    expect(await bot.tryHandle(user.phone, user, "borrow against 100 XLM to buy tbills")).toBe(true);
    expect(deps.quote.borrow).toHaveBeenCalledWith({ collateral: "XLM", amount: 100, ltvBps: 4000, tenorDays: 91 });
    expect(deps.createRequest).toHaveBeenCalledWith({ userId: "u1", quote: borrowQuote });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("https://3rike.test/invest/REF123");
    expect(sent[0]).toContain("₦24,800.00");
    expect(sent[0]).toContain("₦494.64");
    expect(sent[0]).toMatch(/own wallet/i);
    expect(sent[0]).toMatch(/testnet/i);
  });

  it("quotes a USDC loan the same way", async () => {
    const { bot, deps, sent } = setup({ quote: { borrow: vi.fn(async () => usdcQuote) } });
    await bot.tryHandle(user.phone, user, "borrow against 200 usdc to buy tbills");
    expect(deps.quote.borrow).toHaveBeenCalledWith({ collateral: "USDC", amount: 200, ltvBps: 4000, tenorDays: 91 });
    expect(sent[0]).toContain("without selling your USDC");
    expect(sent[0]).toContain("₦124,000.00");
  });

  it("a cNGN request is explained, with no quote and no request made", async () => {
    const { bot, deps, sent } = setup();
    expect(await bot.tryHandle(user.phone, user, "buy 10000 cngn of tbills")).toBe(true);
    expect(deps.quote.borrow).not.toHaveBeenCalled();
    expect(deps.createRequest).not.toHaveBeenCalled();
    expect(sent[0]).toMatch(/XLM.*USDC/);
    expect(sent[0]).toMatch(/cNGN isn't something to borrow against/);
  });

  it("does not touch a message that is not about T-bills", async () => {
    const { bot, deps, sent } = setup();
    expect(await bot.tryHandle(user.phone, user, "buy 5000 of Nvidia")).toBe(false);
    expect(sent).toHaveLength(0);
    expect(deps.createRequest).not.toHaveBeenCalled();
  });

  it("makes no request when the quote is refused, and says why in the error's own words", async () => {
    const refused = Object.assign(new Error("You can borrow at most 50% of what you lock."), { userFacing: true });
    const { bot, deps, sent } = setup({ quote: { borrow: vi.fn(async () => { throw refused; }), buy: vi.fn() } });
    await bot.tryHandle(user.phone, user, "borrow 90% against 100 XLM to buy tbills");
    expect(deps.createRequest).not.toHaveBeenCalled();
    expect(sent[0]).toBe("You can borrow at most 50% of what you lock.");
  });

  it("an unexpected failure is reported generically, never as a raw error", async () => {
    const { bot, sent } = setup({ quote: { borrow: vi.fn(async () => { throw new Error("ECONNRESET 10.0.0.4:443"); }), buy: vi.fn() } });
    await bot.tryHandle(user.phone, user, "borrow against 100 XLM to buy tbills");
    expect(sent[0]).not.toMatch(/ECONNRESET|10\.0/);
    expect(sent[0]).toMatch(/try again/i);
  });

  it("asks how much when there is no amount, and shows help for questions", async () => {
    const { bot, sent } = setup();
    await bot.tryHandle(user.phone, user, "buy tbills");
    await bot.tryHandle(user.phone, user, "how do tbills work");
    expect(sent[0]).toMatch(/how much/i);
    expect(sent[1]).toBe(TBILLS_HELP);
  });

  it("lists the person's positions", async () => {
    const pos: PositionView = { id: 0, faceNgn: 25912.94, borrowNgn: 24800, interestNgn: 618.3, feeNgn: 0, collateralUnits: 100, collateralToken: "C...", collateralSymbol: "XLM", maturesAt: 1, settled: false, ltvBps: 4099, atRisk: false };
    const { bot, deps, sent } = setup({ positions: vi.fn(async () => [pos]) });
    await bot.tryHandle(user.phone, user, "my tbills");
    expect(deps.positions).toHaveBeenCalledWith("u1");
    expect(sent[0]).toContain("100 XLM locked");
    expect(sent[0]).toContain("₦25,912.94");
    expect(sent[0]).toContain("ready to pay out"); // maturesAt is long past in this fixture
  });

  it("/tbills: help alone, and sub-commands read like sentences", async () => {
    const { bot, sent } = setup();
    await bot.handleCommand(user.phone, user, "");
    await bot.handleCommand(user.phone, user, "my");
    await bot.handleCommand(user.phone, user, "borrow against 100 XLM");
    expect(sent[0]).toBe(TBILLS_HELP);
    expect(sent[1]).toMatch(/don't hold any T-bills/);
    expect(sent[2]).toContain("invest/REF123");
  });
});

describe("messages", () => {
  it("a loan quote shows the price at which it becomes at risk", () => {
    const m = quoteMessage(borrowQuote, "https://x/y");
    expect(m).toContain("₦363.12");
    expect(m).toContain("now ₦620.00");
  });

  it("confirmed and failed results", () => {
    const base = { collateral: "XLM", amount: 100, tenorDays: 91, txHash: "abc" };
    const ok = resultMessage({ ...base, state: "confirmed", failure: null }, "https://stellar.expert/tx/abc");
    expect(ok).toContain("100 XLM is locked");
    expect(ok).toContain("https://stellar.expert/tx/abc");
    const bad = resultMessage({ ...base, state: "failed", failure: "There are no T-bills left in stock right now." }, null);
    expect(bad).toContain("Nothing was locked or bought");
    expect(bad).toContain("no T-bills left");
  });

  it("an at-risk position is flagged", () => {
    const m = positionsMessage([{ id: 1, faceNgn: 1000, borrowNgn: 500, interestNgn: 10, feeNgn: 0, collateralUnits: 1, collateralToken: "C", collateralSymbol: "XLM", maturesAt: 1, settled: false, ltvBps: 8000, atRisk: true }]);
    expect(m).toContain("at risk");
  });
});

const GADDR = "GDV2MBP3RC6GJMEAD4OGF4V5OB3YXHCGT4S2XQO32NIHGZZ7MNAKJ6Q4";

describe("parseWallet: linking a Stellar wallet", () => {
  it("a message with a Stellar address and link words links it", () => {
    expect(parseWallet(`link stellar wallet ${GADDR}`)).toEqual({ action: "link", address: GADDR });
    expect(parseWallet(`my wallet is ${GADDR}`)).toEqual({ action: "link", address: GADDR });
    expect(parseWallet(GADDR)).toBeNull(); // a bare address with no words is not enough to act on
    expect(parseWallet(`use ${GADDR}`)).toEqual({ action: "link", address: GADDR });
  });

  it("is narrow: ordinary wallet talk is never taken", () => {
    for (const t of ["what is my wallet balance", "top up my wallet", "wallet", "show my balance", "link my bank account", "borrow against 100 XLM", "my stellar friend", "hi"]) {
      expect(parseWallet(t), t).toBeNull();
    }
  });

  it("asks to see it, and to remove it", () => {
    expect(parseWallet("which stellar wallet do I have linked")).toEqual({ action: "show" });
    expect(parseWallet("show my stellar wallet")).toEqual({ action: "show" });
    expect(parseWallet("unlink stellar wallet")).toEqual({ action: "unlink" });
    expect(parseWallet("remove my stellar address")).toEqual({ action: "unlink" });
  });

  it("says so when the address is incomplete, instead of ignoring it", () => {
    expect(parseWallet("link stellar wallet GDV2MBP3RC6GJMEAD4OGF4V5OB3Y")).toEqual({ action: "bad_address" });
    expect(parseWallet("link stellar wallet")).toEqual({ action: "show" });
  });
});

describe("the bot and the linked wallet", () => {
  it("links the wallet and says it is now tied to quotes", async () => {
    const { bot, deps, sent } = setup();
    expect(await bot.tryHandle(user.phone, user, `link stellar wallet ${GADDR}`)).toBe(true);
    expect(deps.wallet.link).toHaveBeenCalledWith("u1", GADDR);
    expect(sent[0]).toContain("GDV2M…J6Q4");
    expect(sent[0]).not.toContain(GADDR); // the full address is not echoed back
    expect(sent[0]).toMatch(/only this wallet/i);
  });

  it("a refused link says why", async () => {
    const { bot, sent } = setup({ wallet: { get: vi.fn(), link: vi.fn(async () => { throw new Error("That doesn't look like a Stellar address."); }), unlink: vi.fn() } });
    await bot.tryHandle(user.phone, user, `link stellar wallet ${GADDR}`);
    expect(sent[0]).toBe("That doesn't look like a Stellar address.");
  });

  it("a quote names the linked wallet, or tells you how to link one", async () => {
    const linked = setup({ wallet: { get: vi.fn(async () => ({ address: GADDR, verified: true })), link: vi.fn(), unlink: vi.fn() } });
    await linked.bot.tryHandle(user.phone, user, "borrow against 100 XLM to buy tbills");
    expect(linked.sent[0]).toContain("linked wallet GDV2M…J6Q4");

    const plain = setup();
    await plain.bot.tryHandle(user.phone, user, "borrow against 100 XLM to buy tbills");
    expect(plain.sent[0]).toMatch(/link stellar wallet/i);
  });

  it("shows, and removes, the linked wallet", async () => {
    const { bot, deps, sent } = setup({ wallet: { get: vi.fn(async () => ({ address: GADDR, verified: false })), link: vi.fn(), unlink: vi.fn(async () => true) } });
    await bot.tryHandle(user.phone, user, "show my stellar wallet");
    await bot.tryHandle(user.phone, user, "unlink stellar wallet");
    expect(sent[0]).toContain("GDV2M…J6Q4");
    expect(sent[0]).toMatch(/not yet used to sign/);
    expect(deps.wallet.unlink).toHaveBeenCalledWith("u1");
    expect(sent[1]).toMatch(/unlinked/);
  });

  it("/stellar works as a command", async () => {
    const { bot, deps, sent } = setup();
    await bot.handleStellarCommand(user.phone, user, "");
    await bot.handleStellarCommand(user.phone, user, GADDR);
    await bot.handleStellarCommand(user.phone, user, "unlink");
    await bot.handleStellarCommand(user.phone, user, "GDV2MB");
    expect(sent[0]).toMatch(/haven't linked/);
    expect(deps.wallet.link).toHaveBeenCalledWith("u1", GADDR);
    expect(sent[2]).toMatch(/unlinked/);
    expect(sent[3]).toMatch(/complete Stellar address/);
  });
});

describe("how positions read in chat", () => {
  const now = 1_000_000_000_000; // ms
  const secs = now / 1000;
  const pos = (over: Partial<PositionView>): PositionView => ({ id: 0, faceNgn: 25912.94, borrowNgn: 24800, interestNgn: 618.3, feeNgn: 0, collateralUnits: 100, collateralToken: "C", collateralSymbol: "XLM", maturesAt: secs + 3 * 86400, settled: false, ltvBps: 4000, atRisk: false, ...over });

  it("says what is locked, what it pays, and when", () => {
    expect(positionsMessage([pos({})], now)).toContain("• 100 XLM locked → pays ₦25,912.94 · matures in 3 days");
    expect(positionsMessage([pos({ collateralUnits: 200, collateralSymbol: "USDC" })], now)).toContain("200 USDC locked");
  });

  it("a matured one says it is ready to pay out; a finished one says it is closed", () => {
    expect(positionsMessage([pos({ maturesAt: secs - 1 })], now)).toContain("ready to pay out");
    expect(positionsMessage([pos({ settled: true })], now)).toContain("paid out or closed");
  });

  it("at risk wins over the countdown", () => {
    expect(positionsMessage([pos({ atRisk: true })], now)).toContain("⚠️ at risk");
  });

  it("timeLeft picks a readable unit and never shows zero or negative", () => {
    expect(timeLeft(secs + 40, now)).toBe("in 40 s");
    expect(timeLeft(secs + 600, now)).toBe("in 10 min");
    expect(timeLeft(secs + 5 * 3600, now)).toBe("in 5 h");
    expect(timeLeft(secs + 91 * 86400, now)).toBe("in 91 days");
    expect(timeLeft(secs, now)).toBeNull();
    expect(timeLeft(secs - 500, now)).toBeNull();
  });
});

describe("the quote message", () => {
  it("says the loan is spent on the bill, not paid out, and states the real risk", () => {
    const m = quoteMessage(borrowQuote, "https://x/y");
    expect(m).toContain("Loan, spent on the bill");
    expect(m).not.toMatch(/We lend you/);
    expect(m).toContain("5% fee");
    expect(m).toContain("Nothing is sold");
    expect(m).toContain("in 91 days");
  });
});

// What people actually type. The messages below are the kind a person sends without knowing the "right" words.
const read = (m: string) => parseTbills(m) ?? parseTbillsLoose(m);

describe("understanding what people mean, without the magic word", () => {
  it("investing or locking XLM or USDC is a T-bill request even if nobody says T-bill", () => {
    expect(read("invest 5 XLM")).toEqual({ action: "quote", kind: "borrow", collateral: "XLM", amount: 5, tenorDays: 91, ltvBps: DEFAULT_LTV_BPS });
    expect(read("lock 50 xlm")).toMatchObject({ action: "quote", collateral: "XLM", amount: 50 });
    expect(read("use my 200 usdc to earn")).toMatchObject({ action: "quote", collateral: "USDC", amount: 200 });
    expect(read("i have 200 usdc, how can i earn from it")).toMatchObject({ action: "quote", collateral: "USDC", amount: 200 });
  });

  it("'how much will I make' is answered with a real estimate", () => {
    expect(read("how much will I make on 100 xlm")).toMatchObject({ action: "quote", collateral: "XLM", amount: 100 });
  });

  it("a term in plain words is understood, and is not mistaken for the amount", () => {
    expect(read("invest 100 xlm for a year")).toMatchObject({ amount: 100, tenorDays: 364 });
    expect(read("invest 5 xlm for 6 months")).toMatchObject({ amount: 5, tenorDays: 182 });
    expect(read("lock 20 xlm for 3 months")).toMatchObject({ amount: 20, tenorDays: 91 });
  });

  it("a question with no amount gets a helpful nudge, not silence", () => {
    for (const m of ["can I earn on my XLM", "can i get interest on my usdc", "I want to invest my xlm without selling it", "borrow against my xlm"]) {
      expect(read(m), m).toEqual({ action: "earn_hint" });
    }
  });

  it("an amount, an asset and 'tbill' is enough, with no verb", () => {
    expect(read("5 xlm tbill 182 days")).toMatchObject({ action: "quote", collateral: "XLM", amount: 5, tenorDays: 182 });
  });

  it("wanting out of a T-bill is explained, not answered with a list", () => {
    for (const m of ["sell my tbills", "withdraw my tbills", "cash out my t-bills", "redeem my tbills"]) expect(read(m), m).toEqual({ action: "exit" });
    expect(read("my tbills")).toEqual({ action: "list" }); // asking to SEE them is still a list
  });
});

describe("T-bills never take what belongs to stocks or other flows", () => {
  it("a stock request that mentions XLM or USDC stays with the stock bot", () => {
    for (const m of ["invest 200 usdc in tesla", "buy 200 usdc of nvidia", "invest 50 usdc in apple for a year", "buy 5000 of Tesla", "invest 5000 in nvidia"]) {
      expect(read(m), m).toBeNull();
    }
  });

  it("paying, sending, topping up and asking prices are left alone", () => {
    for (const m of ["top up 50 usdc", "withdraw my usdc", "send 5 usdc to john", "I paid 5 usdc", "pay with xlm", "why is xlm up", "what is the price of xlm", "hi", "yes"]) {
      expect(read(m), m).toBeNull();
    }
  });

  it("a message that names neither asset is never loosely taken", () => {
    for (const m of ["invest 100", "I want to earn money", "lock my account", "how can i earn interest"]) expect(parseTbillsLoose(m), m).toBeNull();
  });
});

describe("the bot's replies to those", () => {
  it("quotes straight from a natural sentence", async () => {
    const { bot, deps, sent } = setup();
    expect(await bot.tryHandle(user.phone, user, "invest 5 XLM")).toBe(true);
    expect(deps.quote.borrow).toHaveBeenCalledWith({ collateral: "XLM", amount: 5, ltvBps: 4000, tenorDays: 91 });
    expect(sent[0]).toContain("invest/REF123");
  });

  it("explains instead of quoting when there is no amount, and says how", async () => {
    const { bot, deps, sent } = setup();
    await bot.tryHandle(user.phone, user, "can I earn on my XLM");
    expect(deps.quote.borrow).not.toHaveBeenCalled();
    expect(sent[0]).toMatch(/without selling it/);
    expect(sent[0]).toContain("borrow against 100 XLM to buy tbills");
  });

  it("tells someone who wants out that bills pay out by themselves", async () => {
    const { bot, deps, sent } = setup();
    await bot.tryHandle(user.phone, user, "sell my tbills");
    expect(deps.positions).not.toHaveBeenCalled();
    expect(sent[0]).toMatch(/pay out on their own/);
    expect(sent[0]).toMatch(/no early exit/);
  });

  it("does not touch a stock request", async () => {
    const { bot, sent } = setup();
    expect(await bot.tryHandle(user.phone, user, "invest 200 usdc in tesla")).toBe(false);
    expect(sent).toHaveLength(0);
  });
});

describe("the exact messages that failed in a real chat", () => {
  it("a number glued to the asset is read: 5xlm, 200usdc, 5XLM", () => {
    expect(read("Invest 5xlm in TBills")).toEqual({ action: "quote", kind: "borrow", collateral: "XLM", amount: 5, tenorDays: 91, ltvBps: DEFAULT_LTV_BPS });
    expect(read("Borrow against 5xlm to buy TBills")).toEqual({ action: "quote", kind: "borrow", collateral: "XLM", amount: 5, tenorDays: 91, ltvBps: DEFAULT_LTV_BPS });
    expect(read("Borrow against 5 xlm to buy TBills")).toMatchObject({ action: "quote", collateral: "XLM", amount: 5 });
    expect(read("invest 200usdc in tbills")).toMatchObject({ action: "quote", collateral: "USDC", amount: 200 });
    expect(read("5XLM tbills")).toMatchObject({ action: "quote", collateral: "XLM", amount: 5 });
    expect(read("invest 5xlm")).toMatchObject({ action: "quote", collateral: "XLM", amount: 5 });
    expect(read("lock 5xlm for 6 months")).toMatchObject({ amount: 5, tenorDays: 182 });
    expect(read("borrow 50% against 100xlm to buy tbills")).toMatchObject({ amount: 100, ltvBps: 5000 });
  });

  it("a stock request is still a stock request, however the amount is glued", () => {
    expect(read("invest 200usdc in tesla")).toBeNull();
    expect(read("buy 5xlm of nvidia")).toBeNull();
  });

  it("a number that is not an amount of anything we know is not taken as one", () => {
    expect(read("buy 5xyz tbills")).toEqual({ action: "need_amount" });
  });
});

describe("the model as a reader of what the rules do not understand", () => {
  const asks = (answer: any, over: Record<string, unknown> = {}) => setup({ interpret: vi.fn(async () => answer), ...over });
  const MY_QUOTE = { kind: "tbill", intent: { action: "quote", kind: "borrow", collateral: "XLM", amount: 5, tenorDays: 91, ltvBps: 4000 } };

  it("is asked when the rules found nothing but the message could be about this, and its answer is acted on", async () => {
    const { bot, deps, sent } = asks(MY_QUOTE);
    expect(await bot.tryHandle(user.phone, user, "what would happen if i did something with 5 xlm and a year")).toBe(true);
    expect(deps.interpret).toHaveBeenCalledTimes(1);
    expect(deps.quote.borrow).toHaveBeenCalledWith({ collateral: "XLM", amount: 5, ltvBps: 4000, tenorDays: 91 });
    expect(sent[0]).toContain("invest/REF123");
  });

  it("is NOT asked when the rules already understood, so clear messages stay instant and free", async () => {
    const { bot, deps } = asks(MY_QUOTE);
    await bot.tryHandle(user.phone, user, "Invest 5xlm in TBills");
    expect(deps.interpret).not.toHaveBeenCalled();
    expect(deps.quote.borrow).toHaveBeenCalledTimes(1);
  });

  it("is not asked about things that cannot be about this: greetings, stocks, other flows", async () => {
    const { bot, deps, sent } = asks(MY_QUOTE);
    for (const m of ["hello there", "yes", "what is my balance", "send 2000 to mum", "invest 200 usdc in tesla", "buy 5000 of Nvidia"]) {
      expect(await bot.tryHandle(user.phone, user, m), m).toBe(false);
    }
    expect(deps.interpret).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("when the model says it is not about this, or is off, the message carries on to the other handlers", async () => {
    expect(await asks(null).bot.tryHandle(user.phone, user, "is there a way for my xlm to be useful without parting with it")).toBe(false);
    const noModel = setup();
    expect(await noModel.bot.tryHandle(user.phone, user, "is there a way for my xlm to be useful without parting with it")).toBe(false);
  });

  it("a model that throws never breaks the chat", async () => {
    const { bot, sent } = setup({ interpret: vi.fn(async () => { throw new Error("model down"); }) });
    expect(await bot.tryHandle(user.phone, user, "is there a way for my xlm to be useful without parting with it")).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it("is a safety net: the rules said 'how much?' but the message has a number, so the model gets a look", async () => {
    const { bot, deps, sent } = asks(MY_QUOTE);
    await bot.tryHandle(user.phone, user, "i want tbills, my budget is 5 hundred"); // the rules only manage "help" here
    expect(deps.interpret).toHaveBeenCalledTimes(1);
    expect(deps.quote.borrow).toHaveBeenCalled(); // the model's reading was used
    expect(sent[0]).toContain("invest/REF123");
  });

  it("... and if the model has nothing, the rules' own answer still goes out", async () => {
    const { bot, sent } = asks(null);
    await bot.tryHandle(user.phone, user, "i want tbills, my budget is 5 hundred");
    expect(sent[0]).toBe(TBILLS_HELP);
  });

  it("a wallet intent from the model is handled like a typed one", async () => {
    const { bot, deps, sent } = asks({ kind: "wallet", intent: { action: "link", address: GADDR } });
    // "remember this for me" has none of the words the rules look for (link, save, wallet...): the model reads it.
    const q = asks({ kind: "wallet", intent: { action: "link", address: GADDR } });
    await q.bot.tryHandle(user.phone, user, `${GADDR} remember this for me`);
    expect(q.deps.interpret).toHaveBeenCalled();
    expect(q.deps.wallet.link).toHaveBeenCalledWith("u1", GADDR);
    expect(q.sent[0]).toMatch(/Linked/);
    void sent; void deps;
  });

  it("remembers the last request, so 'make it 200 USDC' has something to refer to", async () => {
    const calls: any[] = [];
    const interpret = vi.fn(async (_t: string, _u: string, previous: any) => { calls.push(previous); return calls.length === 1 ? MY_QUOTE : null; });
    const { bot } = setup({ interpret });
    await bot.tryHandle(user.phone, user, "what would happen if i did something with 5 xlm and a year");
    await bot.tryHandle(user.phone, user, "make it 200 usdc if that works");
    expect(calls[0]).toBeNull();
    // What it remembers is the quote that was actually produced (this test's fake quote service always returns 100 XLM, 91 days).
    expect(calls[1]).toEqual({ collateral: "XLM", amount: 100, tenorDays: 91 });
  });
});

describe("the guard that keeps stock requests with the stock bot", () => {
  it("clear stock requests are never taken, glued amount or not", () => {
    for (const m of ["invest 200 usdc in tesla", "invest 200usdc in tesla", "buy 200 usdc of nvidia", "invest 50 usdc in apple for a year", "should i buy tesla stock with my usdc", "buy shares with my xlm"]) {
      expect(namesAStock(m), m).toBe(true);
      expect(read(m), m).toBeNull();
    }
  });

  it("ordinary words around an asset are not mistaken for a company", () => {
    for (const m of ["i have some usdc and dont wanna sell it, help me", "I wanna invest 5xlm and not sell it", "i dont want to sell my usdc but want to earn", "invest 5 xlm without selling", "is there a way for my xlm to be useful without parting with it"]) {
      expect(namesAStock(m), m).toBe(false);
    }
  });

  it("whether a message could be about this at all", () => {
    for (const m of ["is my xlm safe", "borrow against my coins", "can i earn interest on my savings", `link ${GADDR}`, "what are tbills"]) expect(mightBeMine(m), m).toBe(true);
    for (const m of ["hello", "yes", "what is my balance", "send 2000 to mum", "buy 5000 of Tesla", "my invoice"]) expect(mightBeMine(m), m).toBe(false);
  });
});

describe("the quote shows the fee, and the profit is what is left after it", () => {
  const feeQuote: BorrowQuote = { ...borrowQuote, billFeeNgn: 124, billFeeBps: 50, profitNgn: 370.64, atRiskPriceNgn: 364.89 };

  it("names the 3rike fee, with its percentage, and the profit after interest and fees", () => {
    const m = quoteMessage(feeQuote, "https://x/y");
    expect(m).toContain("3rike fee (0.5%): ₦124.00");
    expect(m).toContain("You keep about ₦370.64 in 91 days");
    expect(m).toContain("after interest and fees");
    expect(m).toContain("Nothing is sold");
  });

  it("says nothing about a fee when there is none", () => {
    const m = quoteMessage(borrowQuote, "https://x/y");
    expect(m).not.toMatch(/3rike fee/);
    expect(m).not.toMatch(/after interest and fees/);
    expect(m).toContain("You keep about ₦494.64");
  });
});
