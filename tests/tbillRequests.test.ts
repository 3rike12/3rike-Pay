import { describe, it, expect, beforeEach, vi } from "vitest";

const rows = vi.hoisted(() => new Map<string, any>());
vi.mock("@/config", () => ({ config: { logLevel: "silent" } }));
const links = vi.hoisted(() => new Map<string, any>());
vi.mock("@/db/prisma", () => ({
  prisma: {
    stellarLink: {
      findUnique: async ({ where }: any) => (links.has(where.userId) ? { ...links.get(where.userId) } : null),
      create: async ({ data }: any) => { links.set(data.userId, { ...data }); return { ...data }; },
      updateMany: async ({ where, data }: any) => { const r = links.get(where.userId); if (!r || (where.address && r.address !== where.address)) return { count: 0 }; Object.assign(r, data); return { count: 1 }; },
    },
    tbillRequest: {
      create: async ({ data }: any) => { const r = { id: `id${rows.size}`, owner: null, txHash: null, positionId: null, failure: null, state: "created", createdAt: new Date(), ...data }; rows.set(r.reference, r); return { ...r }; },
      findUnique: async ({ where }: any) => (rows.has(where.reference) ? { ...rows.get(where.reference) } : null),
      updateMany: async ({ where, data }: any) => {
        const r = rows.get(where.reference);
        if (!r || (where.state?.in && !where.state.in.includes(r.state))) return { count: 0 };
        Object.assign(r, data);
        return { count: 1 };
      },
    },
  },
}));

const v = vi.hoisted(() => ({ prepare: vi.fn(), submit: vi.fn() }));
vi.mock("@/services/tbillVault", async (orig) => ({ ...(await orig<typeof import("@/services/tbillVault")>()), prepare: v.prepare, submit: v.submit }));

import { cancelRequest, createRequest, currentRequest, prepareRequest, submitRequest, setRequestListener, REQUEST_TTL_MS } from "@/services/tbillRequests";
import { TbillError, TbillRejected } from "@/services/tbillVault";

const quote: any = { kind: "borrow", collateral: "XLM", amount: 100, ltvBps: 4000, tenorDays: 91 };
const ALICE = "G" + "A".repeat(55);
const BOB = "G" + "B".repeat(55);
const make = () => createRequest({ userId: "u1", quote });

beforeEach(() => {
  rows.clear();
  links.clear();
  v.prepare.mockReset().mockResolvedValue({ xdr: "UNSIGNED", networkPassphrase: "p", fn: "borrow_and_buy" });
  v.submit.mockReset().mockResolvedValue({ txHash: "H", positionId: 3, explorerUrl: "u" });
  setRequestListener(null);
});

describe("a T-bill request", () => {
  it("is created from a quote, good for 15 minutes", async () => {
    const r = await make();
    expect(r.state).toBe("created");
    expect(r.kind).toBe("borrow");
    expect(r.reference.length).toBeGreaterThanOrEqual(12);
    expect(r.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(REQUEST_TTL_MS);
    expect((await make()).reference).not.toBe(r.reference);
  });

  it("expires if nobody finishes it, and then refuses to prepare", async () => {
    const r = await make();
    const later = r.expiresAt.getTime() + 1;
    expect((await currentRequest(r.reference, later))!.state).toBe("expired");
    await expect(prepareRequest(r.reference, ALICE, later)).rejects.toThrow(/expired/);
    expect(v.prepare).not.toHaveBeenCalled();
  });

  it("an unknown reference is refused", async () => {
    await expect(prepareRequest("nope", ALICE)).rejects.toThrow(/isn't valid/);
    await expect(submitRequest("nope", "x")).rejects.toThrow(/isn't valid/);
  });

  it("preparing remembers the wallet, and a refresh with the same wallet is fine", async () => {
    const r = await make();
    await prepareRequest(r.reference, ALICE);
    await prepareRequest(r.reference, ALICE);
    expect((await currentRequest(r.reference))!).toMatchObject({ state: "prepared", owner: ALICE });
  });

  it("a different wallet (such as the phone's) can take over before anything is signed", async () => {
    const r = await make();
    await prepareRequest(r.reference, ALICE);
    await prepareRequest(r.reference, BOB);
    expect((await currentRequest(r.reference))!).toMatchObject({ state: "prepared", owner: BOB });
  });

  it("a refusal at preparing (too much borrowed, no bills) leaves it ready to retry", async () => {
    const r = await make();
    v.prepare.mockRejectedValueOnce(new TbillError("There are no T-bills left in stock right now."));
    await expect(prepareRequest(r.reference, ALICE)).rejects.toThrow(/no T-bills left/);
    expect((await currentRequest(r.reference))!.state).toBe("created");
    await expect(prepareRequest(r.reference, ALICE)).resolves.toBeTruthy();
  });

  it("will not submit before a wallet was connected", async () => {
    const r = await make();
    await expect(submitRequest(r.reference, "SIGNED")).rejects.toThrow(/Connect your wallet/);
    expect(v.submit).not.toHaveBeenCalled();
  });
});

describe("submitting a signed transaction", () => {
  const ready = async () => {
    const r = await make();
    await prepareRequest(r.reference, ALICE);
    return r.reference;
  };

  it("confirms it, records the hash and position, and tells the person once", async () => {
    const heard: any[] = [];
    setRequestListener((row) => void heard.push(row));
    const ref = await ready();
    const done = await submitRequest(ref, "SIGNED");
    expect(done).toMatchObject({ state: "confirmed", txHash: "H", positionId: 3 });
    expect(v.submit).toHaveBeenCalledWith("SIGNED", ALICE, "borrow_and_buy");
    expect(heard).toHaveLength(1);
  });

  it("a second tap or tab gets the same answer and never sends it twice", async () => {
    const heard: any[] = [];
    setRequestListener((row) => void heard.push(row));
    const ref = await ready();
    const [a, b] = await Promise.all([submitRequest(ref, "SIGNED"), submitRequest(ref, "SIGNED")]);
    expect(v.submit).toHaveBeenCalledTimes(1);
    expect([a.state, b.state].includes("confirmed")).toBe(true);
    await submitRequest(ref, "SIGNED"); // and a late repeat
    expect(v.submit).toHaveBeenCalledTimes(1);
    expect(heard).toHaveLength(1);
  });

  it("a wrong or unsigned transaction can be tried again", async () => {
    const ref = await ready();
    v.submit.mockRejectedValueOnce(new TbillRejected("That transaction isn't signed."));
    await expect(submitRequest(ref, "BAD")).rejects.toThrow(/isn't signed/);
    expect((await currentRequest(ref))!.state).toBe("prepared");
    expect((await submitRequest(ref, "GOOD")).state).toBe("confirmed");
  });

  it("a failure on the network is final, recorded, and announced", async () => {
    const heard: any[] = [];
    setRequestListener((row) => void heard.push(row));
    const ref = await ready();
    v.submit.mockRejectedValueOnce(new TbillError("The transaction failed on the network, so nothing was locked or bought."));
    await expect(submitRequest(ref, "SIGNED")).rejects.toThrow(/nothing was locked/);
    const row = (await currentRequest(ref))!;
    expect(row.state).toBe("failed");
    expect(row.failure).toMatch(/nothing was locked/);
    expect(heard).toHaveLength(1);
    // And a repeat does not send it again.
    await submitRequest(ref, "SIGNED");
    expect(v.submit).toHaveBeenCalledTimes(1);
  });

  it("an unexpected error is final but is never shown raw", async () => {
    const ref = await ready();
    v.submit.mockRejectedValueOnce(new Error("socket hang up 10.1.2.3"));
    const err: any = await submitRequest(ref, "SIGNED").catch((e) => e);
    expect(err).toBeInstanceOf(TbillError);
    expect(err.message).not.toMatch(/socket|10\.1/);
    expect((await currentRequest(ref))!.failure).not.toMatch(/socket|10\.1/);
  });

  it("one still pending keeps its hash and is NOT marked failed", async () => {
    const ref = await ready();
    v.submit.mockRejectedValueOnce(Object.assign(new TbillError("still processing"), { pending: true, txHash: "HP" }));
    const row = await submitRequest(ref, "SIGNED");
    expect(row.state).toBe("submitted");
    expect(row.txHash).toBe("HP");
  });

  it("will not submit once it has expired", async () => {
    const ref = await ready();
    await expect(submitRequest(ref, "SIGNED", Date.now() + REQUEST_TTL_MS + 1000)).rejects.toThrow(/expired/);
    expect(v.submit).not.toHaveBeenCalled();
  });

  it("a listener that throws does not undo a confirmed request", async () => {
    setRequestListener(() => { throw new Error("whatsapp down"); });
    const ref = await ready();
    expect((await submitRequest(ref, "SIGNED")).state).toBe("confirmed");
  });
});

describe("a person's linked wallet", () => {
  it("a request starts with it as the suggested wallet, but another can be used", async () => {
    links.set("u1", { userId: "u1", address: ALICE, verified: false });
    const r = await make();
    expect(r.owner).toBe(ALICE);
    await expect(prepareRequest(r.reference, BOB)).resolves.toBeTruthy();
    expect(v.prepare).toHaveBeenCalledWith(BOB, expect.anything());
  });

  it("with no linked wallet the request starts with none", async () => {
    expect((await make()).owner).toBeNull();
  });

  it("the first wallet that signs becomes their verified link", async () => {
    const r = await make();
    await prepareRequest(r.reference, ALICE);
    await submitRequest(r.reference, "SIGNED");
    expect(links.get("u1")).toMatchObject({ address: ALICE, verified: true });
  });

  it("signing with another wallet does not replace a link made after the request", async () => {
    const r = await make(); // made before they linked
    links.set("u1", { userId: "u1", address: BOB, verified: false });
    await prepareRequest(r.reference, ALICE);
    await submitRequest(r.reference, "SIGNED");
    expect(links.get("u1")).toMatchObject({ address: BOB, verified: false });
  });

  it("a failed signing does not link anything", async () => {
    const r = await make();
    await prepareRequest(r.reference, ALICE);
    v.submit.mockRejectedValueOnce(new TbillError("The transaction failed on the network, so nothing was locked or bought."));
    await submitRequest(r.reference, "SIGNED").catch(() => {});
    expect(links.has("u1")).toBe(false);
  });

  it("a confirmed request still confirms if remembering the wallet fails", async () => {
    const r = await make();
    await prepareRequest(r.reference, ALICE);
    // The link store breaks: the money already moved, so the request must still be reported as done.
    const orig = links.set.bind(links);
    links.set = () => { throw new Error("db down"); };
    try { expect((await submitRequest(r.reference, "SIGNED")).state).toBe("confirmed"); } finally { links.set = orig; }
  });
});

describe("cancelling", () => {
  it("a request nobody has signed can be cancelled, and then cannot be prepared or submitted", async () => {
    const r = await make();
    await prepareRequest(r.reference, ALICE);
    expect((await cancelRequest(r.reference)).state).toBe("cancelled");
    expect((await cancelRequest(r.reference)).state).toBe("cancelled");
    await expect(prepareRequest(r.reference, ALICE)).rejects.toThrow(/cancelled/);
    await expect(submitRequest(r.reference, "signed")).rejects.toThrow(/cancelled/);
  });
});
