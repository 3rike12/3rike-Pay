import { describe, it, expect, afterEach, vi } from "vitest";
vi.mock("@/config", () => ({ config: { logLevel: "silent" } }));
import { Account, BASE_FEE, Contract, Keypair, Networks, Address, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { checkSigned, submit, toStroops, fromStroops, tbillConfig, setStellarServer, quoteBorrow, keeperCall, resetTbillCache, COLLATERALS, TbillError, TbillRejected } from "@/services/tbillVault";

const cfg = tbillConfig();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });

/** A real transaction calling `fn` on `contract` for `args`, signed (or not) by `signer`. */
function tx(opts: { source: Keypair; contract?: string; fn?: string; first?: string; sign?: Keypair | null; ops?: number }) {
  const owner = opts.source.publicKey();
  const c = new Contract(opts.contract ?? cfg.vault);
  const builder = new TransactionBuilder(new Account(owner, "100"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET });
  for (let i = 0; i < (opts.ops ?? 1); i++) {
    builder.addOperation(c.call(opts.fn ?? "borrow_and_buy", new Address(opts.first ?? owner).toScVal(), i128(1000000000n), u32(4000), u32(91)));
  }
  const built = builder.setTimeout(300).build();
  if (opts.sign !== null) built.sign(opts.sign ?? opts.source);
  return built.toXDR();
}

describe("checkSigned: only the exact transaction we prepared is accepted", () => {
  const alice = Keypair.random();
  const mallory = Keypair.random();

  it("accepts our vault's call, from the owner, signed", () => {
    expect(checkSigned(tx({ source: alice }), alice.publicKey(), "borrow_and_buy").ok).toBe(true);
  });

  it("refuses an unsigned transaction", () => {
    const r = checkSigned(tx({ source: alice, sign: null }), alice.publicKey(), "borrow_and_buy");
    expect(r).toEqual({ ok: false, error: "That transaction isn't signed." });
  });

  it("refuses one from a different account than the request's wallet", () => {
    const r = checkSigned(tx({ source: mallory }), alice.publicKey(), "borrow_and_buy");
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/isn't from your wallet/);
  });

  it("refuses a call to another contract (a token, not our vault)", () => {
    const r = checkSigned(tx({ source: alice, contract: cfg.assets.CNGN }), alice.publicKey(), "borrow_and_buy");
    expect(r).toEqual({ ok: false, error: "That isn't the transaction we prepared." });
  });

  it("refuses a different function on our vault", () => {
    expect(checkSigned(tx({ source: alice, fn: "settle" }), alice.publicKey(), "borrow_and_buy").ok).toBe(false);
    expect(checkSigned(tx({ source: alice, fn: "buy" }), alice.publicKey(), "borrow_and_buy").ok).toBe(false);
  });

  it("refuses a call made on behalf of someone else", () => {
    expect(checkSigned(tx({ source: alice, first: mallory.publicKey() }), alice.publicKey(), "borrow_and_buy").ok).toBe(false);
  });

  it("refuses a transaction carrying extra operations", () => {
    expect(checkSigned(tx({ source: alice, ops: 2 }), alice.publicKey(), "borrow_and_buy").ok).toBe(false);
  });

  it("refuses a call with no arguments at all", () => {
    const built = new TransactionBuilder(new Account(alice.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(cfg.vault).call("borrow_and_buy")).setTimeout(30).build();
    built.sign(alice);
    expect(checkSigned(built.toXDR(), alice.publicKey(), "borrow_and_buy").ok).toBe(false);
  });

  it("refuses garbage", () => {
    expect(checkSigned("not xdr", alice.publicKey(), "buy")).toEqual({ ok: false, error: "That isn't a valid signed transaction." });
  });
});

describe("submit: sending it and reading how it ended", () => {
  const alice = Keypair.random();
  afterEach(() => setStellarServer(null));
  const fake = (sendStatus: string, statuses: any[]) => {
    const calls = { sent: 0, polled: 0 };
    setStellarServer({
      sendTransaction: async () => { calls.sent++; return { status: sendStatus, hash: "HASH1" }; },
      getTransaction: async () => statuses[Math.min(calls.polled++, statuses.length - 1)],
    } as any);
    return calls;
  };

  it("sends once and reads the new position id from the contract's answer", async () => {
    const calls = fake("PENDING", [{ status: "NOT_FOUND" }, { status: "SUCCESS", returnValue: nativeToScVal(7, { type: "u32" }) }]);
    const done = await submit(tx({ source: alice }), alice.publicKey(), "borrow_and_buy", { pollMs: 1 });
    expect(done.positionId).toBe(7);
    expect(done.txHash).toBe("HASH1");
    expect(done.explorerUrl).toContain("HASH1");
    expect(calls.sent).toBe(1);
  });

  it("refuses a wrong transaction BEFORE sending anything", async () => {
    const calls = fake("PENDING", [{ status: "SUCCESS" }]);
    await expect(submit(tx({ source: alice, fn: "settle" }), alice.publicKey(), "borrow_and_buy")).rejects.toBeInstanceOf(TbillRejected);
    expect(calls.sent).toBe(0);
  });

  it("a transaction that fails on the network says nothing was locked", async () => {
    fake("PENDING", [{ status: "FAILED" }]);
    await expect(submit(tx({ source: alice }), alice.publicKey(), "borrow_and_buy", { pollMs: 1 })).rejects.toThrow(/nothing was locked/);
  });

  it("a rejected send is reported, not treated as success", async () => {
    fake("ERROR", []);
    await expect(submit(tx({ source: alice }), alice.publicKey(), "borrow_and_buy")).rejects.toBeInstanceOf(TbillError);
  });

  it("one that is still pending keeps its hash instead of being called failed", async () => {
    fake("PENDING", [{ status: "NOT_FOUND" }]);
    const err: any = await submit(tx({ source: alice }), alice.publicKey(), "borrow_and_buy", { pollMs: 1, attempts: 3 }).catch((e) => e);
    expect(err.pending).toBe(true);
    expect(err.txHash).toBe("HASH1");
  });
});

describe("amounts", () => {
  it("converts to whole stroops and back without float drift", () => {
    expect(toStroops(100)).toBe(1_000_000_000n);
    expect(toStroops(0.1234567)).toBe(1_234_567n);
    expect(fromStroops(toStroops(250.5))).toBe(250.5);
  });
  it("refuses zero, negative and non-numbers", () => {
    for (const bad of [0, -1, NaN, Infinity, 1e-9]) expect(() => toStroops(bad)).toThrow(TbillError);
  });
});

describe("what can be locked as collateral", () => {
  it("is XLM and USDC only", () => {
    expect(COLLATERALS).toEqual(["XLM", "USDC"]);
    expect(tbillConfig().assets.XLM).toBeTruthy();
    expect(tbillConfig().assets.USDC).toBeTruthy();
  });

  it("refuses cNGN, and anything else, before asking the network anything", async () => {
    setStellarServer({ getAccount: () => { throw new Error("the network must not be called"); } } as any);
    try {
      for (const asset of ["CNGN", "NGNTB", "BTC", ""]) {
        await expect(quoteBorrow({ collateral: asset as any, amount: 100, ltvBps: 4000, tenorDays: 91 }), asset).rejects.toThrow("You can borrow against XLM or USDC.");
      }
    } finally { setStellarServer(null); }
  });
});

describe("keeperCall: paying out someone else's position", () => {
  const keeper = Keypair.random();
  const alice = Keypair.random();
  afterEach(() => setStellarServer(null));

  /** A network that accepts what it is given and records it. */
  const network = (opts: { prepareError?: string; result?: bigint } = {}) => {
    const seen: { tx?: any; sent: number } = { sent: 0 };
    setStellarServer({
      getAccount: async (a: string) => new Account(a, "5"),
      prepareTransaction: async (tx: any) => { if (opts.prepareError) throw new Error(opts.prepareError); return tx; },
      sendTransaction: async (tx: any) => { seen.tx = tx; seen.sent++; return { status: "PENDING", hash: "KHASH" }; },
      getTransaction: async () => ({ status: "SUCCESS", returnValue: nativeToScVal(opts.result ?? 4_946_400_000n, { type: "i128" }) }),
    } as any);
    return seen;
  };

  it("is signed and paid for by the KEEPER, names the owner, and returns what the contract paid", async () => {
    const seen = network();
    const out = await keeperCall(keeper.secret(), "settle", alice.publicKey(), 3, { pollMs: 1 });
    expect(out).toEqual({ txHash: "KHASH", amountStroops: 4_946_400_000n });
    expect(seen.tx.source).toBe(keeper.publicKey());
    expect(seen.tx.signatures).toHaveLength(1);
    // It is the vault's `settle` for Alice's position 3: nothing else.
    const checked = checkSigned(seen.tx.toXDR(), keeper.publicKey(), "settle");
    expect(checked.ok).toBe(false); // the owner argument is Alice, not the keeper: this is not "a call for the signer"
    const call = (seen.tx.operations[0] as any).func.invokeContract;
    expect(call.functionName.toString()).toBe("settle");
    expect(scValToNative(call.args[0])).toBe(alice.publicKey());
    expect(scValToNative(call.args[1])).toBe(3);
  });

  it("can liquidate too", async () => {
    const seen = network({ result: 61_943_379n });
    const out = await keeperCall(keeper.secret(), "liquidate", alice.publicKey(), 0, { pollMs: 1 });
    expect(out.amountStroops).toBe(61_943_379n);
    expect((seen.tx.operations[0] as any).func.invokeContract.functionName.toString()).toBe("liquidate");
  });

  it("a position that is not due, already closed or not at risk is refused with the contract's own code, and nothing is sent", async () => {
    for (const code of [9, 10, 13]) {
      const seen = network({ prepareError: `HostError: Error(Contract, #${code})` });
      const err: any = await keeperCall(keeper.secret(), "settle", alice.publicKey(), 0).catch((e) => e);
      expect(err, `code ${code}`).toBeInstanceOf(TbillError);
      expect(err.code).toBe(code);
      expect(seen.sent).toBe(0);
    }
  });

  it("a rejected send is an error, not a success", async () => {
    setStellarServer({
      getAccount: async (a: string) => new Account(a, "5"),
      prepareTransaction: async (tx: any) => tx,
      sendTransaction: async () => ({ status: "ERROR", hash: "X" }),
    } as any);
    await expect(keeperCall(keeper.secret(), "settle", alice.publicKey(), 0)).rejects.toBeInstanceOf(TbillError);
  });

  it("a malformed key fails before anything is asked of the network", async () => {
    const seen = network();
    await expect(keeperCall("not-a-secret", "settle", alice.publicKey(), 0)).rejects.toBeTruthy();
    expect(seen.sent).toBe(0);
  });
});

describe("quoteBorrow: the quote matches the contract's own arithmetic, fee included", () => {
  /** A network that answers a read like the vault does: by function name. */
  const chain = (terms: { share: number; fee: number; yieldBps?: number }) => {
    const yieldBps = BigInt(terms.yieldBps ?? 1800);
    const answers: Record<string, (args: any[]) => any> = {
      limits: () => nativeToScVal({ max_ltv_bps: 5000, liquidation_ltv_bps: 7000, borrow_apr_bps: 1000 }),
      fee_terms: () => nativeToScVal([terms.share, terms.fee]),
      price: () => nativeToScVal(6_200_000_000n, { type: "i128" }), // 620 NGN per XLM, times 1e7
      quote_face: (args) => {
        const principal = BigInt(scValToNative(args[0]));
        const days = BigInt(scValToNative(args[1]));
        return nativeToScVal((principal * (10_000n * 365n + yieldBps * days)) / (10_000n * 365n), { type: "i128" });
      },
    };
    resetTbillCache();
    setStellarServer({
      getAccount: async (a: string) => new Account(a, "1"),
      simulateTransaction: async (tx: any) => {
        const call = (tx.operations[0] as any).func.invokeContract;
        return { result: { retval: answers[call.functionName.toString()](call.args) } };
      },
    } as any);
  };
  afterEach(() => { setStellarServer(null); resetTbillCache(); });

  const quote = () => quoteBorrow({ collateral: "XLM", amount: 100, ltvBps: 4000, tenorDays: 91 });

  it("with no fee it is the quote we have always shown", async () => {
    chain({ share: 0, fee: 0 });
    expect(await quote()).toMatchObject({ borrowNgn: 24800, faceNgn: 25912.94, interestNgn: 618.3, billFeeNgn: 0, billFeeBps: 0, profitNgn: 494.64, atRiskPriceNgn: 363.12 });
  });

  it("with a 0.5% fee the fee comes out of the profit, and the danger price moves up a little", async () => {
    chain({ share: 2000, fee: 50 });
    const q = await quote();
    expect(q).toMatchObject({ borrowNgn: 24800, faceNgn: 25912.94, interestNgn: 618.3, billFeeNgn: 124, billFeeBps: 50, profitNgn: 370.64 });
    // The fee is part of what is owed, so the position is flagged a little sooner: owed 25,542.30 / (100 XLM x 70%).
    expect(q.atRiskPriceNgn).toBeGreaterThan(363.12);
    expect(q.atRiskPriceNgn).toBeCloseTo(364.89, 2);
  });

  it("the protocol's interest share is not an extra cost: it does not change what the borrower sees", async () => {
    chain({ share: 5000, fee: 50 });
    const high = await quote();
    chain({ share: 0, fee: 50 });
    const none = await quote();
    expect(high.profitNgn).toBe(none.profitNgn);
    expect(high.interestNgn).toBe(none.interestNgn);
  });

  it("refuses, in words, a term whose yield cannot cover the loan, its interest and the fee", async () => {
    chain({ share: 0, fee: 200, yieldBps: 1050 });
    await expect(quote()).rejects.toThrow(/doesn't earn enough to cover the loan and the fee/);
  });
});
