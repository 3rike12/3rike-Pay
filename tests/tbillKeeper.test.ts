import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("@/config", () => ({ config: { logLevel: "silent" } }));
vi.mock("@/db/prisma", () => ({ prisma: {} }));
import { runKeeperPass, startTbillKeeper, type KeeperDeps } from "@/services/tbillKeeper";
import { TbillError, type PositionView } from "@/services/tbillVault";

const NOW = 2_000_000_000_000; // ms
const secs = NOW / 1000;
const ALICE = "G" + "A".repeat(55);
const BOB = "G" + "B".repeat(55);

const pos = (over: Partial<PositionView> = {}): PositionView => ({
  id: 0, faceNgn: 25912.94, borrowNgn: 24800, interestNgn: 618.3, feeNgn: 0, collateralUnits: 100, collateralToken: "C", collateralSymbol: "XLM",
  maturesAt: secs + 86400, settled: false, ltvBps: 4000, atRisk: false, ...over,
});
const contractError = (code: number) => Object.assign(new TbillError(`contract #${code}`), { code });

function setup(book: Record<string, PositionView[]>, owners = Object.keys(book).map((o, i) => ({ owner: o, userId: `u${i}` })), over: Partial<KeeperDeps> = {}) {
  const sent: Array<{ userId: string; text: string }> = [];
  const act = vi.fn(async (action: string, _owner: string, _id: number) => ({ amountStroops: action === "settle" ? 4_946_400_000n : 61_943_379n }));
  const deps: KeeperDeps = {
    owners: async () => owners,
    positions: async (o) => book[o] ?? [],
    act: act as any,
    notify: async (userId, text) => void sent.push({ userId, text }),
    now: () => NOW,
    ...over,
  };
  return { deps, act, sent };
}

describe("the keeper pays out matured bills", () => {
  it("settles a matured position and tells the person what they received", async () => {
    const { deps, act, sent } = setup({ [ALICE]: [pos({ maturesAt: secs - 1 })] });
    const report = await runKeeperPass(deps);
    expect(act).toHaveBeenCalledWith("settle", ALICE, 0);
    expect(report).toEqual({ settled: 1, liquidated: 0, skipped: 0, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0].userId).toBe("u0");
    expect(sent[0].text).toContain("paid out");
    expect(sent[0].text).toContain("₦494.64"); // 4,946,400,000 stroops
    expect(sent[0].text).toContain("100 XLM is back");
  });

  it("leaves a bill alone until it matures", async () => {
    const { deps, act } = setup({ [ALICE]: [pos({ maturesAt: secs + 1 })] });
    expect(await runKeeperPass(deps)).toEqual({ settled: 0, liquidated: 0, skipped: 0, failed: 0 });
    expect(act).not.toHaveBeenCalled();
  });

  it("never touches a position that is already closed", async () => {
    const { deps, act } = setup({ [ALICE]: [pos({ maturesAt: secs - 1, settled: true })] });
    await runKeeperPass(deps);
    expect(act).not.toHaveBeenCalled();
  });

  it("a matured position is settled even if it is also at risk (the person gets the full payout)", async () => {
    const { deps, act } = setup({ [ALICE]: [pos({ maturesAt: secs - 1, atRisk: true })] });
    await runKeeperPass(deps);
    expect(act).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledWith("settle", ALICE, 0);
  });
});

describe("the keeper closes at-risk positions", () => {
  it("liquidates one past the at-risk line and says what was taken and what came back", async () => {
    const { deps, act, sent } = setup({ [ALICE]: [pos({ atRisk: true })] });
    const report = await runKeeperPass(deps);
    expect(act).toHaveBeenCalledWith("liquidate", ALICE, 0);
    expect(report.liquidated).toBe(1);
    expect(sent[0].text).toContain("closed early");
    expect(sent[0].text).toContain("6.1943 XLM"); // taken
    expect(sent[0].text).toContain("93.8057 XLM"); // returned
  });

  it("a healthy, unmatured position is left alone", async () => {
    const { deps, act } = setup({ [ALICE]: [pos()] });
    await runKeeperPass(deps);
    expect(act).not.toHaveBeenCalled();
  });
});

describe("the keeper is safe to run again and again", () => {
  it("'already closed', 'not matured' and 'not at risk' from the contract mean nothing to do: no alarm, no message", async () => {
    for (const code of [9, 10, 13]) {
      const { deps, sent } = setup({ [ALICE]: [pos({ maturesAt: secs - 1 })] });
      deps.act = vi.fn(async () => { throw contractError(code); });
      expect(await runKeeperPass(deps), `code ${code}`).toEqual({ settled: 0, liquidated: 0, skipped: 1, failed: 0 });
      expect(sent).toHaveLength(0);
    }
  });

  it("a second pass after the first finds nothing to do", async () => {
    const book = { [ALICE]: [pos({ maturesAt: secs - 1 })] };
    const { deps, act, sent } = setup(book);
    deps.act = vi.fn(async (a: string, o: string, id: number) => { book[o][id].settled = true; return act(a, o, id); });
    await runKeeperPass(deps);
    const second = await runKeeperPass(deps);
    expect(second).toEqual({ settled: 0, liquidated: 0, skipped: 0, failed: 0 });
    expect(sent).toHaveLength(1);
  });

  it("two rows for the same wallet cause one call, and one message", async () => {
    const { deps, act, sent } = setup({ [ALICE]: [pos({ maturesAt: secs - 1 })] }, [{ owner: ALICE, userId: "u1" }, { owner: ALICE, userId: "u2" }]);
    await runKeeperPass(deps);
    expect(act).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].userId).toBe("u1");
  });
});

describe("one problem never stops the rest", () => {
  it("a real failure is counted and logged, and the next position is still paid", async () => {
    const { deps, act, sent } = setup({ [ALICE]: [pos({ id: 0, maturesAt: secs - 1 }), pos({ id: 1, maturesAt: secs - 1 })] });
    act.mockImplementationOnce(async () => { throw new Error("socket hang up"); });
    expect(await runKeeperPass(deps)).toEqual({ settled: 1, liquidated: 0, skipped: 0, failed: 1 });
    expect(act).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
  });

  it("a contract error that is NOT a 'nothing to do' code counts as a failure", async () => {
    const { deps } = setup({ [ALICE]: [pos({ maturesAt: secs - 1 })] });
    deps.act = vi.fn(async () => { throw contractError(12); }); // the pool is short
    expect((await runKeeperPass(deps)).failed).toBe(1);
  });

  it("an unreadable wallet is skipped and the others still run", async () => {
    const { deps, act } = setup({ [ALICE]: [], [BOB]: [pos({ maturesAt: secs - 1 })] });
    deps.positions = async (o) => { if (o === ALICE) throw new Error("rpc down"); return [pos({ maturesAt: secs - 1 })]; };
    expect(await runKeeperPass(deps)).toEqual({ settled: 1, liquidated: 0, skipped: 0, failed: 1 });
    expect(act).toHaveBeenCalledWith("settle", BOB, 0);
  });

  it("a message that cannot be sent does not undo or hide the payout", async () => {
    const { deps } = setup({ [ALICE]: [pos({ maturesAt: secs - 1 })] });
    deps.notify = async () => { throw new Error("whatsapp down"); };
    expect(await runKeeperPass(deps)).toEqual({ settled: 1, liquidated: 0, skipped: 0, failed: 0 });
  });

  it("works through a backlog steadily: no more than maxActions in one pass", async () => {
    const book = { [ALICE]: [0, 1, 2, 3, 4].map((id) => pos({ id, maturesAt: secs - 1 })) };
    const { deps, act } = setup(book, undefined, { maxActions: 2 });
    deps.act = vi.fn(async (a: string, o: string, id: number) => { book[o][id].settled = true; return act(a, o, id); });
    expect((await runKeeperPass(deps)).settled).toBe(2);
    expect((await runKeeperPass(deps)).settled).toBe(2);
    expect((await runKeeperPass(deps)).settled).toBe(1);
  });
});

describe("the per-pass limit", () => {
  it("once it is reached the other wallets are not even read, so a big backlog does not mean a flood of network calls", async () => {
    const read = vi.fn(async () => [pos({ maturesAt: secs - 1 })]);
    const { deps } = setup({ [ALICE]: [], [BOB]: [] }, undefined, { maxActions: 1, positions: read });
    await runKeeperPass(deps);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("starting the keeper", () => {
  beforeEach(() => { delete process.env.TBILL_KEEPER_SECRET; });

  it("without a keeper key it does nothing, and says nothing is wrong", () => {
    const stop = startTbillKeeper({ notify: async () => {} });
    expect(typeof stop).toBe("function");
    stop();
  });
});
