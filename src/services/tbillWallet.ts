import { prisma } from "@/db/prisma";

// ============================================
// The Stellar wallet a person links in WhatsApp. A PUBLIC address only: it lets quotes be tied to one wallet
// (so only that wallet can sign them) and lets "my tbills" read the chain for it. It never grants any power
// over money: the vault releases nothing without the owner's own signature.
//
// It starts unverified (it is only what the person typed). Once that wallet has really signed a request for
// them, it is marked verified.
// ============================================

export const STELLAR_ADDRESS = /^G[A-Z2-7]{55}$/;

export interface WalletLink {
  userId: string;
  address: string;
  verified: boolean;
}

const table = () => (prisma as any).stellarLink;

export const isStellarAddress = (value: string) => STELLAR_ADDRESS.test(value);

export async function getLink(userId: string): Promise<WalletLink | null> {
  return table().findUnique({ where: { userId } });
}

/** Link (or replace) a person's wallet. A new address starts unverified. */
export async function linkWallet(userId: string, address: string): Promise<WalletLink> {
  const a = address.trim();
  if (!isStellarAddress(a)) throw new Error("That doesn't look like a Stellar address. It starts with G and is 56 characters long.");
  const existing = await getLink(userId);
  if (existing?.address === a) return existing;
  return table().upsert({ where: { userId }, create: { userId, address: a, verified: false }, update: { address: a, verified: false } });
}

export async function unlinkWallet(userId: string): Promise<boolean> {
  const { count } = await table().deleteMany({ where: { userId } });
  return count > 0;
}

/**
 * `owner` just signed a request for this person. If they have no link, link it (verified: they proved it). If it is
 * the one already linked, mark it verified. A DIFFERENT linked wallet is left alone: signing with another wallet
 * must not silently re-point the link.
 */
export async function noteSigned(userId: string, owner: string): Promise<void> {
  const existing = await getLink(userId);
  if (!existing) {
    await table().create({ data: { userId, address: owner, verified: true } });
  } else if (existing.address === owner && !existing.verified) {
    await table().updateMany({ where: { userId, address: owner }, data: { verified: true } });
  }
}

export const shortAddress = (a: string) => `${a.slice(0, 5)}…${a.slice(-4)}`;
