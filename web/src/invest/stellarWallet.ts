// Connecting a Stellar wallet and getting a transaction signed. No UI here.
//
//   - Freighter (the browser extension) when it is installed: the fastest path, no QR needed.
//   - Otherwise WalletConnect: the person scans a QR code, or on a phone taps "Open wallet app" (LOBSTR, Varial and
//     others), and the wallet approves the signature.
//
// The WalletConnect client is loaded only when needed. As in autoramp-frontend: the plain WalletConnect link is what
// opens a wallet app on a phone; per-wallet deep links from the registry did not.
import { relayThroughApi, addressesFromSession, buildSignRequest, chainFor, pickStellarSession, signedXdrFrom, WC_STELLAR_METHODS, type StellarWcChain, type WcSessionLike } from "./wcSession";

type SignClientLike = {
  connect: (p: unknown) => Promise<{ uri?: string; approval: () => Promise<WcSessionLike> }>;
  request: <T>(p: ReturnType<typeof buildSignRequest>) => Promise<T>;
  disconnect: (p: { topic: string; reason: { code: number; message: string } }) => Promise<void>;
  on: (event: string, cb: (ev: { topic: string }) => void) => void;
  session: { getAll: () => Array<WcSessionLike & { peer?: { metadata?: { redirect?: { native?: string; universal?: string } } } }> };
};

const errorMessage = (e: unknown): string => (typeof e === "string" ? e : (e as { message?: string })?.message || "The wallet returned an error.");

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Next try uses the other relay hostname, in case this one cannot be reached from here.
    const t = setTimeout(() => { wcPromise = null; relayIndex += 1; reject(new Error(message)); }, ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

// ----- Freighter -----

/** Extensions inject late, so give the check a moment instead of reading `window` once. */
export async function isFreighterAvailable(timeoutMs = 1500): Promise<boolean> {
  if (typeof window === "undefined") return false;
  // A phone's browser has no extension. Only trust Freighter there when it really injected itself (its in-app browser),
  // otherwise the extension check can hang and the person is stuck "waiting" instead of being shown their wallet apps.
  if (window.matchMedia?.("(pointer: coarse)").matches && !(window as any).freighter) return false;
  try {
    const { isConnected } = await import("@stellar/freighter-api");
    const res = await Promise.race([isConnected(), new Promise<{ isConnected: boolean }>((r) => setTimeout(() => r({ isConnected: false }), timeoutMs))]);
    return !!res?.isConnected;
  } catch {
    return false;
  }
}

export async function connectFreighter(passphrase: string): Promise<{ address: string }> {
  const api = await import("@stellar/freighter-api");
  const access = await api.requestAccess();
  if (access.error || !access.address) throw new Error(access.error ? errorMessage(access.error) : "Freighter didn't share an account.");
  const net = await api.getNetwork().catch(() => null);
  if (net && !net.error && net.networkPassphrase && net.networkPassphrase !== passphrase) {
    throw new Error(`Freighter is on ${net.network || "another network"}. Switch it to ${/test/i.test(passphrase) ? "Testnet" : "Mainnet (Public)"} and try again.`);
  }
  return { address: access.address };
}

export async function currentFreighterAddress(): Promise<string | null> {
  try {
    const api = await import("@stellar/freighter-api");
    if (!(await api.isAllowed()).isAllowed) return null;
    const res = await api.getAddress();
    return res.error ? null : res.address || null;
  } catch {
    return null;
  }
}

export async function signWithFreighter(address: string, xdr: string, passphrase: string): Promise<string> {
  const api = await import("@stellar/freighter-api");
  const res = await api.signTransaction(xdr, { networkPassphrase: passphrase, address });
  if (res.error || !res.signedTxXdr) throw new Error(res.error ? errorMessage(res.error) : "Freighter didn't return a signed transaction.");
  return res.signedTxXdr;
}

// ----- WalletConnect -----

// WalletConnect's relay has two hostnames. Some networks cannot resolve one of them (a phone's ERR_NAME_NOT_RESOLVED on
// relay.walletconnect.org left the page stuck), so use .com first, as the pay page does, and fall back to .org.
const RELAYS = ["wss://relay.walletconnect.com", "wss://relay.walletconnect.org"];
let relayIndex = 0;

/**
 * Some phones and carriers cannot resolve the relay's name at all (ERR_NAME_NOT_RESOLVED), so no wallet link is ever made.
 * We check once; if it is unreachable and we know our API's address, the relay WebSocket is sent through the API server
 * (Caddy forwards /wcrelay to the relay). The page still asks for the official relay URL, so the signed token stays valid.
 */
let viaApi = false;
let patched = false;
function useApiRelay(apiBase: string) {
  viaApi = true;
  if (patched) return;
  patched = true;
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(viaApi ? relayThroughApi(String(url), apiBase) : url, protocols);
    }
  } as typeof WebSocket;
}
async function relayReachable(): Promise<boolean> {
  try {
    await fetch("https://relay.walletconnect.org/", { mode: "no-cors", signal: AbortSignal.timeout(4000) });
    return true;
  } catch {
    return false;
  }
}
let wcPromise: Promise<SignClientLike> | null = null;
const deleteListeners = new Set<(topic: string) => void>();

/** Called when the wallet ends a session from its own side. */
export function onSessionDeleted(cb: (topic: string) => void): () => void {
  deleteListeners.add(cb);
  return () => deleteListeners.delete(cb);
}

async function getClient(projectId: string): Promise<SignClientLike> {
  if (!wcPromise) {
    wcPromise = (async () => {
      const apiBase: string | undefined = (window as any).PAY_CONFIG?.apiBase || undefined;
      if (apiBase && !(await relayReachable())) useApiRelay(apiBase);
      else viaApi = false;
      const { default: SignClient } = await import("@walletconnect/sign-client");
      const origin = window.location.origin;
      const client = (await SignClient.init({
        projectId,
        // Through our API the token must name the .org relay, which is where Caddy forwards to.
        relayUrl: viaApi ? RELAYS[1] : RELAYS[relayIndex % RELAYS.length],
        metadata: {
          name: "3rike Pay",
          description: "Sign your T-bill",
          url: origin,
          icons: [`${origin}/mark.png`],
          // Lets the wallet app return to this browser tab after approving.
          redirect: { universal: origin },
        } as never,
      })) as unknown as SignClientLike;
      client.on("session_delete", (ev) => deleteListeners.forEach((cb) => cb(ev.topic)));
      return client;
    })().catch((e) => {
      wcPromise = null; // let the next attempt retry
      throw e;
    });
  }
  return wcPromise;
}

/** The latest approved Stellar session for this network, if any. WalletConnect keeps them across reloads. */
export async function findStellarSession(projectId: string, passphrase: string): Promise<{ address: string; topic: string } | null> {
  const client = await getClient(projectId);
  return pickStellarSession(client.session.getAll(), chainFor(passphrase), Math.floor(Date.now() / 1000));
}

/** Start a pairing and wait for the wallet to approve. `onUri` gets the link as soon as it exists. Abort the signal to stop waiting. */
export async function connectWalletConnect(opts: { projectId: string; passphrase: string; onUri: (uri: string) => void; signal?: AbortSignal }): Promise<{ address: string; topic: string }> {
  const client = await withTimeout(getClient(opts.projectId), 15000, "Couldn't reach WalletConnect, so there's no wallet link yet. Check your connection and tap Connect again. If it keeps happening, this site's domain may not be allowed on the WalletConnect project.");
  const chain: StellarWcChain = chainFor(opts.passphrase);
  const { uri, approval } = await withTimeout(client.connect({
    requiredNamespaces: { stellar: { methods: [WC_STELLAR_METHODS.SIGN], chains: [chain], events: [] } },
    optionalNamespaces: { stellar: { methods: [WC_STELLAR_METHODS.SIGN_AND_SUBMIT, WC_STELLAR_METHODS.SIGN_AUTH_ENTRY, WC_STELLAR_METHODS.SIGN_MESSAGE], chains: [chain], events: [] } },
  }), 15000, "Couldn't reach WalletConnect, so there's no wallet link yet. Check your connection and tap Connect again. If it keeps happening, this site's domain may not be allowed on the WalletConnect project.");
  if (uri) opts.onUri(uri);

  const cancelled = new Promise<never>((_, reject) => {
    const abort = () => reject(new Error("The connection window was closed."));
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener("abort", abort, { once: true });
  });
  const session = await Promise.race([approval(), cancelled]);
  const picked = pickStellarSession([session], chain, Math.floor(Date.now() / 1000));
  if (!picked) throw new Error("The wallet didn't share a Stellar account for this network.");
  return picked;
}

/**
 * Ask the connected wallet to sign. `onWalletLink` gets the wallet's own link (if it published one) right away, so a phone
 * can show an "Open your wallet" button instead of leaving the person to find the app to approve in.
 */
export async function signWithWalletConnect(projectId: string, passphrase: string, address: string, xdr: string, onWalletLink?: (url: string | null) => void): Promise<string> {
  const client = await getClient(projectId);
  const chain = chainFor(passphrase);
  const session = client.session.getAll().find((s) => addressesFromSession(s).includes(address) && (s.namespaces?.stellar?.accounts ?? []).some((a) => a.startsWith(chain)));
  if (!session) throw new Error("Your wallet connection has expired. Connect your wallet again.");
  const redirect = session.peer?.metadata?.redirect;
  onWalletLink?.(redirect?.universal || redirect?.native || null);
  const signed = signedXdrFrom(await client.request<{ signedXDR?: string; signedTxXdr?: string }>(buildSignRequest(session.topic, xdr, chain)));
  if (!signed) throw new Error("The wallet didn't return a signed transaction.");
  return signed;
}

export async function disconnectWalletConnect(projectId: string): Promise<void> {
  try {
    const client = await getClient(projectId);
    await Promise.all(client.session.getAll().map((s) => client.disconnect({ topic: s.topic, reason: { code: 6000, message: "User disconnected" } }).catch(() => {})));
  } catch {
    // best effort
  }
}
