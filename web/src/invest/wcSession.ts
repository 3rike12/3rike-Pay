// The pure parts of connecting a Stellar wallet over WalletConnect: no network, no browser, so they can be tested.
// Follows how autoramp-frontend does it (lib/stellar-wc-restore.ts, lib/stellar-walletconnect.ts).

export type StellarWcChain = "stellar:pubnet" | "stellar:testnet";

export interface WcSessionLike {
  topic: string;
  /** Unix seconds. */
  expiry: number;
  namespaces?: { stellar?: { accounts?: string[] } };
}

export const WC_STELLAR_METHODS = {
  SIGN: "stellar_signXDR",
  SIGN_AND_SUBMIT: "stellar_signAndSubmitXDR",
  SIGN_AUTH_ENTRY: "stellar_signAuthEntry",
  SIGN_MESSAGE: "stellar_signMessage",
} as const;

const G_ADDRESS = /^G[A-Z2-7]{55}$/;

/** WalletConnect names a Stellar network by chain id. The page is told which network it is on by its passphrase. */
export function chainFor(passphrase: string): StellarWcChain {
  return /test/i.test(passphrase) ? "stellar:testnet" : "stellar:pubnet";
}

/** Accounts in a session look like "stellar:testnet:G...". */
export function addressesFromSession(session: WcSessionLike): string[] {
  return (session.namespaces?.stellar?.accounts ?? []).map((a) => String(a).split(":")[2]).filter((a): a is string => !!a);
}

/**
 * The latest unexpired session that has an account on `chain`. Sessions for the other network are ignored, so a
 * testnet session can never connect a mainnet page.
 */
export function pickStellarSession(sessions: WcSessionLike[], chain: StellarWcChain, nowSeconds: number): { address: string; topic: string } | null {
  const candidates: Array<{ address: string; topic: string; expiry: number }> = [];
  for (const s of sessions ?? []) {
    if (!s || typeof s.expiry !== "number" || s.expiry <= nowSeconds) continue;
    for (const account of s.namespaces?.stellar?.accounts ?? []) {
      const [ns, net, address] = String(account).split(":");
      if (ns === "stellar" && `${ns}:${net}` === chain && G_ADDRESS.test(address ?? "")) candidates.push({ address, topic: s.topic, expiry: s.expiry });
    }
  }
  candidates.sort((a, b) => b.expiry - a.expiry);
  const best = candidates[0];
  return best ? { address: best.address, topic: best.topic } : null;
}

/** The request the wallet receives to sign a transaction. */
export function buildSignRequest(topic: string, xdr: string, chain: StellarWcChain) {
  return { topic, chainId: chain, request: { method: WC_STELLAR_METHODS.SIGN, params: { xdr } } };
}

/** Wallets answer with either key, depending on the wallet. */
export function signedXdrFrom(result: { signedXDR?: string; signedTxXdr?: string } | null | undefined): string | null {
  return result?.signedXDR || result?.signedTxXdr || null;
}

/** A connect attempt counts as "pending" for this long after it starts: longer than a wallet approval ever needs. */
export const WC_PENDING_WINDOW_MS = 15 * 60_000;

/** While the person is away in their wallet app the browser may reload this page, losing the in-page promise. */
export function isPending(startedAt: number | null | undefined, now: number): boolean {
  return !!startedAt && Number.isFinite(startedAt) && now - startedAt >= 0 && now - startedAt <= WC_PENDING_WINDOW_MS;
}

// ----- Stellar wallets that can be opened from a phone, from the WalletConnect registry -----

export interface RegistryWallet { name: string; mobile?: { native?: string | null; universal?: string | null }; app?: { android?: string | null; ios?: string | null } }
export interface PhoneWallet { name: string; link: string }

/** The link that opens a wallet app and hands it the pairing `uri`, the way Reown AppKit builds it. Null when it has none. */
export function walletLinkFor(w: RegistryWallet, uri: string): string | null {
  const enc = encodeURIComponent(uri);
  const universal = (w.mobile?.universal || "").trim();
  if (/^https:\/\//.test(universal)) {
    // Some wallets publish a link that already ends in /wc.
    return /\/wc\/?$/.test(universal) ? `${universal.replace(/\/$/, "")}?uri=${enc}` : `${universal.replace(/\/?$/, "/")}wc?uri=${enc}`;
  }
  const native = (w.mobile?.native || "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\/\S*$/i.test(native)) return `${native.replace(/\/?$/, "/")}wc?uri=${enc}`;
  return null;
}

/** Wallets that exist on this kind of phone and can be opened by link, in the registry's order. */
export function phoneWallets(list: RegistryWallet[], uri: string, platform: "android" | "ios" | "other", max = 8): PhoneWallet[] {
  const out: PhoneWallet[] = [];
  for (const w of list) {
    if (platform !== "other" && !w.app?.[platform]) continue;
    const link = walletLinkFor(w, uri);
    if (link && w.name) out.push({ name: w.name.trim(), link });
    if (out.length >= max) break;
  }
  return out;
}
