import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { phoneWallets, type PhoneWallet, type RegistryWallet } from "./wcSession";

// The panel shown while a wallet is being connected over WalletConnect. On a phone the useful thing is "Open wallet
// app" (the plain WalletConnect link opens LOBSTR, Varial and others); on a computer it is the QR code to scan.
const onPhone = () => typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;

// The Stellar wallets WalletConnect knows about, so the phone list is not one hand-picked wallet. Fetched once.
let registry: Promise<RegistryWallet[]> | null = null;
const loadRegistry = (projectId: string, chain: string): Promise<RegistryWallet[]> => {
  registry ??= fetch(`https://explorer-api.walletconnect.com/v3/wallets?projectId=${encodeURIComponent(projectId)}&chains=${encodeURIComponent(chain)}&entries=40&page=1`)
    .then((r) => r.json()).then((d) => Object.values(d?.listings ?? {}) as RegistryWallet[]).catch(() => { registry = null; return []; });
  return registry;
};
const platform = (): "android" | "ios" | "other" => /android/i.test(navigator.userAgent) ? "android" : /iphone|ipad|ipod/i.test(navigator.userAgent) ? "ios" : "other";

export default function ConnectSheet({ uri, onClose, projectId, chain, connecting }: { uri: string | null; onClose: () => void; projectId?: string | null; chain?: string; connecting?: boolean }) {
  const [wallets, setWallets] = useState<PhoneWallet[]>([]);
  const [svg, setSvg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const phone = onPhone();

  useEffect(() => {
    if (!uri) { setSvg(null); return; }
    let live = true;
    QRCode.toString(uri, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#06100e", light: "#ffffff" } })
      .then((out) => live && setSvg(out))
      .catch(() => live && setSvg(null));
    return () => { live = false; };
  }, [uri]);

  useEffect(() => {
    if (!uri || !phone || !projectId || !chain) { setWallets([]); return; }
    let live = true;
    void loadRegistry(projectId, chain).then((list) => live && setWallets(phoneWallets(list, uri, platform())));
    return () => { live = false; };
  }, [uri, phone, projectId, chain]);

  // Before the pairing link exists, still show the sheet so the person sees something is happening.
  if (!uri) {
    if (!connecting) return null;
    return (
      <div className="inv-overlay" role="dialog" aria-modal="true" aria-label="Connecting" onClick={onClose}>
        <div className="inv-sheet" onClick={(e) => e.stopPropagation()}>
          <div className="inv-sheet-head"><h2 className="inv-title">Connect your wallet</h2><button className="inv-x" onClick={onClose} aria-label="Close">×</button></div>
          <p className="inv-wait"><span className="inv-dot" aria-hidden /> Contacting WalletConnect…</p>
          <p className="inv-note">If this takes more than a few seconds, check your connection.</p>
        </div>
      </div>
    );
  }

  const copy = async () => {
    try { await navigator.clipboard.writeText(uri); setCopied(true); setTimeout(() => setCopied(false), 1800); } catch { /* the link is also the button above */ }
  };

  const openApp = <a href={uri} className="inv-btn inv-link">Open wallet app</a>;
  const qr = (
    <div className="inv-qr" aria-label="WalletConnect QR code" role="img">
      {/* The SVG comes from the qrcode library for our own pairing link, not from anything a person typed. */}
      {svg ? <div dangerouslySetInnerHTML={{ __html: svg }} /> : <span className="muted">Preparing the code…</span>}
    </div>
  );

  return (
    <div className="inv-overlay" role="dialog" aria-modal="true" aria-label="Connect your Stellar wallet" onClick={onClose}>
      <div className="inv-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="inv-sheet-head">
          <h2 className="inv-title">Connect your wallet</h2>
          <button className="inv-x" onClick={onClose} aria-label="Close">×</button>
        </div>
        {phone ? (
          <>
            <p className="inv-lead">Open your Stellar wallet (LOBSTR, Varial and others) to approve. You'll come straight back here.</p>
            {openApp}
            {wallets.map((w) => <a key={w.name} href={w.link} className="inv-btn ghost inv-link">Open in {w.name}</a>)}
            <p className="inv-note">Wallet opened but shows nothing? Tap "Copy connection link" below, then paste it in your wallet's WalletConnect screen.</p>
            <details className="inv-more"><summary>On another device?</summary>{qr}</details>
          </>
        ) : (
          <>
            <p className="inv-lead">Scan this with a Stellar wallet that supports WalletConnect, such as LOBSTR or Varial.</p>
            {qr}
            <details className="inv-more"><summary>On this device?</summary>{openApp}</details>
          </>
        )}
        <p className="inv-wait"><span className="inv-dot" aria-hidden /> Waiting for your wallet to approve</p>
        <button className="inv-btn ghost" onClick={copy}>{copied ? "Link copied" : "Copy connection link"}</button>
      </div>
    </div>
  );
}
