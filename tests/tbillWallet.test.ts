import { describe, it, expect, beforeEach, vi } from "vitest";

const links = vi.hoisted(() => new Map<string, any>());
vi.mock("@/config", () => ({ config: { logLevel: "silent" } }));
vi.mock("@/db/prisma", () => ({
  prisma: {
    stellarLink: {
      findUnique: async ({ where }: any) => (links.has(where.userId) ? { ...links.get(where.userId) } : null),
      create: async ({ data }: any) => { links.set(data.userId, { ...data }); return { ...data }; },
      upsert: async ({ where, create, update }: any) => {
        const next = links.has(where.userId) ? { ...links.get(where.userId), ...update } : { ...create };
        links.set(where.userId, next);
        return { ...next };
      },
      updateMany: async ({ where, data }: any) => {
        const r = links.get(where.userId);
        if (!r || (where.address && r.address !== where.address)) return { count: 0 };
        Object.assign(r, data);
        return { count: 1 };
      },
      deleteMany: async ({ where }: any) => ({ count: links.delete(where.userId) ? 1 : 0 }),
    },
  },
}));

import { getLink, linkWallet, unlinkWallet, noteSigned, isStellarAddress, shortAddress } from "@/services/tbillWallet";

const A = "GDV2MBP3RC6GJMEAD4OGF4V5OB3YXHCGT4S2XQO32NIHGZZ7MNAKJ6Q4";
const B = "GCAKBMOOIVA2PWEBAADKV5LJLLQRC6JOG7XW3JCO2WPLJCL7JOJMKDNQ";

beforeEach(() => links.clear());

describe("linking a Stellar wallet", () => {
  it("recognises only real Stellar addresses", () => {
    expect(isStellarAddress(A)).toBe(true);
    for (const bad of ["", "GDV2MB", A.slice(0, 55), A + "A", A.toLowerCase(), "0x" + "a".repeat(40), `${A} `, "S" + A.slice(1)]) {
      expect(isStellarAddress(bad), bad).toBe(false);
    }
  });

  it("links a wallet, unverified, and trims what was pasted", async () => {
    expect(await linkWallet("u1", `  ${A}\n`)).toMatchObject({ userId: "u1", address: A, verified: false });
    expect((await getLink("u1"))!.address).toBe(A);
  });

  it("refuses an invalid address and links nothing", async () => {
    await expect(linkWallet("u1", "GDV2MB")).rejects.toThrow(/Stellar address/);
    expect(await getLink("u1")).toBeNull();
  });

  it("linking the same wallet again changes nothing, and a different one starts unverified again", async () => {
    await linkWallet("u1", A);
    await noteSigned("u1", A);
    expect((await linkWallet("u1", A)).verified).toBe(true); // same wallet: stays verified
    expect(await linkWallet("u1", B)).toMatchObject({ address: B, verified: false }); // a new one has not signed yet
  });

  it("unlinks, and says whether there was anything to unlink", async () => {
    await linkWallet("u1", A);
    expect(await unlinkWallet("u1")).toBe(true);
    expect(await getLink("u1")).toBeNull();
    expect(await unlinkWallet("u1")).toBe(false);
  });

  it("each person has their own link", async () => {
    await linkWallet("u1", A);
    await linkWallet("u2", B);
    expect((await getLink("u1"))!.address).toBe(A);
    expect((await getLink("u2"))!.address).toBe(B);
  });
});

describe("noteSigned: a wallet proved itself by signing", () => {
  it("links a first wallet, verified", async () => {
    await noteSigned("u1", A);
    expect(await getLink("u1")).toMatchObject({ address: A, verified: true });
  });

  it("verifies the linked wallet when it is the one that signed", async () => {
    await linkWallet("u1", A);
    await noteSigned("u1", A);
    expect((await getLink("u1"))!.verified).toBe(true);
  });

  it("never silently re-points the link to a different wallet", async () => {
    await linkWallet("u1", A);
    await noteSigned("u1", B);
    expect(await getLink("u1")).toMatchObject({ address: A, verified: false });
  });
});

it("shortens an address for display", () => {
  expect(shortAddress(A)).toBe("GDV2M…J6Q4");
});
