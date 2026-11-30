import { useCallback, useEffect, useRef, useState } from "react";
import { isPending } from "./wcSession";
import {
  connectFreighter, connectWalletConnect, currentFreighterAddress, disconnectWalletConnect, findStellarSession, isFreighterAvailable,
  onSessionDeleted, signWithFreighter, signWithWalletConnect,
} from "./stellarWallet";

// Stellar wallet connection for the signing page: Freighter when the extension is installed, otherwise WalletConnect
// (a QR code on a computer, "Open wallet app" on a phone). Modelled on autoramp-frontend's use-stellar-wallet.
//
// The one thing that makes phones work: while the person is away approving in their wallet app, the browser may reload
// this page and lose the in-page "waiting for approval" promise. WalletConnect keeps the approved session, so on return
// we find it again and carry on, instead of leaving them stuck on "connecting".

export interface WalletConfig {
  /** WalletConnect project id. Without one only Freighter can connect. */
  projectId: string | null;
  passphrase: string;
}

type Kind = "freighter" | "walletconnect";
const ADDRESS_KEY = "invest-stellar-address";
const KIND_KEY = "invest-stellar-kind";
const PENDING_KEY = "invest-stellar-pending";

const store = {
  get: (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode: it still works for this visit */ } },
  del: (k: string) => { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
const readKind = (): Kind => (store.get(KIND_KEY) === "freighter" ? "freighter" : "walletconnect");
const readPending = (): number | null => { const v = Number(store.get(PENDING_KEY)); return Number.isFinite(v) && v > 0 ? v : null; };

export function useStellarWallet(cfg: WalletConfig | null) {
  const [address, setAddress] = useState<string | null>(() => store.get(ADDRESS_KEY));
  const [connecting, setConnecting] = useState(false);
  const [uri, setUri] = useState<string | null>(null);
  const [error, setError] = useState("");
  /** While waiting for a signature on a phone: where to open the wallet app. */
  const [walletLink, setWalletLink] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const syncing = useRef(false);
  const addressRef = useRef(address);
  addressRef.current = address;

  const adopt = useCallback((a: string, kind: Kind) => {
    store.set(KIND_KEY, kind);
    store.set(ADDRESS_KEY, a);
    store.del(PENDING_KEY);
    setAddress(a);
    setConnecting(false);
    setUri(null);
  }, []);

  const clear = useCallback(() => {
    store.del(ADDRESS_KEY);
    store.del(KIND_KEY);
    store.del(PENDING_KEY);
    setAddress(null);
    setConnecting(false);
    setUri(null);
  }, []);

  /** Match what we saved to what the wallet still has. Recovers an approval that happened while the browser was away. */
  const sync = useCallback(async () => {
    if (!cfg || syncing.current) return;
    const current = addressRef.current;
    if (readKind() === "freighter" && current) {
      const now = await currentFreighterAddress();
      if (now && now !== current) adopt(now, "freighter");
      return;
    }
    if (!cfg.projectId) return;
    const pending = isPending(readPending(), Date.now());
    if (!current && !pending) return; // nothing saved, nothing in progress: do not even load WalletConnect
    syncing.current = true;
    try {
      const found = await findStellarSession(cfg.projectId, cfg.passphrase);
      if (found) {
        if (found.address !== current) adopt(found.address, "walletconnect");
        else store.del(PENDING_KEY);
      } else if (current && !pending) {
        clear(); // an address was saved, but the wallet's session is gone
      }
    } catch {
      /* try again next time the page is shown */
    } finally {
      syncing.current = false;
    }
  }, [cfg, adopt, clear]);

  useEffect(() => {
    if (!cfg) return;
    const onReturn = () => { if (document.visibilityState === "visible") void sync(); };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("pageshow", onReturn);
    const stop = onSessionDeleted(() => void sync());
    onReturn();
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("pageshow", onReturn);
      stop();
    };
  }, [cfg, sync]);

  const connect = useCallback(async () => {
    if (!cfg) return;
    abort.current?.abort(); // tapping again while "waiting" starts over, in case the first attempt was lost
    setError("");
    setConnecting(true);
    if (await isFreighterAvailable()) {
      try {
        const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("TIMEOUT")), 20000));
        adopt((await Promise.race([connectFreighter(cfg.passphrase), timeout])).address, "freighter");
        return;
      } catch (e: any) {
        if (e?.message !== "TIMEOUT" || !cfg.projectId) {
          setError(e?.message === "TIMEOUT" ? "Freighter didn't respond." : e?.message || "Couldn't connect to Freighter.");
          setConnecting(false);
          return;
        }
        // Freighter never answered: carry on to a wallet app instead of waiting forever.
      }
    }
    if (!cfg.projectId) {
      setError("No wallet can connect on this page. Open this link in a browser with the Freighter extension.");
      setConnecting(false);
      return;
    }
    store.set(PENDING_KEY, String(Date.now()));
    const controller = new AbortController();
    abort.current = controller;
    try {
      const found = await connectWalletConnect({ projectId: cfg.projectId, passphrase: cfg.passphrase, onUri: setUri, signal: controller.signal });
      adopt(found.address, "walletconnect");
    } catch (e: any) {
      const m = String(e?.message ?? e);
      if (!/window was closed/i.test(m)) setError(m);
    } finally {
      if (abort.current === controller) {
        abort.current = null;
        store.del(PENDING_KEY);
        setConnecting(false);
        setUri(null);
      }
    }
  }, [cfg, adopt]);

  /** Close the connect panel without connecting. */
  const cancel = useCallback(() => { abort.current?.abort(); setUri(null); }, []);

  const disconnect = useCallback(async () => {
    if (cfg?.projectId && readKind() !== "freighter") await disconnectWalletConnect(cfg.projectId);
    clear();
  }, [cfg, clear]);

  /** Have the connected wallet sign `xdr`. The person approves in their wallet. */
  const sign = useCallback(async (xdr: string): Promise<string> => {
    if (!cfg || !addressRef.current) throw new Error("Connect your wallet first.");
    const a = addressRef.current;
    try {
      if (readKind() === "freighter") return await signWithFreighter(a, xdr, cfg.passphrase);
      if (!cfg.projectId) throw new Error("Your wallet connection has expired. Connect your wallet again.");
      return await signWithWalletConnect(cfg.projectId, cfg.passphrase, a, xdr, (url) => setWalletLink(url ?? ""));
    } finally {
      setWalletLink(null);
    }
  }, [cfg]);

  return { address, connecting, uri, error, walletLink, connect, cancel, disconnect, sign };
}
