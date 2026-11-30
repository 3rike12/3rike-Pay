import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ConnectSheet from "./ConnectSheet";
import { useStellarWallet } from "./useStellarWallet";

// Where a person signs the T-bill the bot quoted them. Their own wallet holds the keys and does the signing:
// this page never sees a key, and the server only ever receives a transaction that is already signed.

type BorrowQuote = {
  kind: "borrow"; collateral: string; amount: number; ltvBps: number; tenorDays: number;
  collateralValueNgn: number; borrowNgn: number; faceNgn: number; interestNgn: number; profitNgn: number; billFeeNgn: number; billFeeBps: number; atRiskPriceNgn: number;
};
type View = {
  reference: string;
  state: "created" | "prepared" | "submitted" | "confirmed" | "failed" | "expired" | "cancelled";
  expiresAt?: string;
  quote: BorrowQuote;
  failure: string | null;
  txUrl: string | null;
  /** The wallet this request is tied to (shortened), when the person linked one in WhatsApp. */
  wallet: string | null;
  network: { passphrase: string; name: string };
  /** WalletConnect project id, for connecting a wallet app on a phone. */
  walletConnectProjectId: string | null;
};

const api = (path: string) => `${(window as any).PAY_CONFIG?.apiBase || ""}/api/tbills/${path}`;
const ngn = (n: number) => `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const units = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 4 });
const short = (a: string) => `${a.slice(0, 5)}…${a.slice(-4)}`;

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(api(path), body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || "Something went wrong. Please try again.");
  return data as T;
}

export default function InvestPage({ reference }: { reference: string }) {
  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"" | "sign">("");
  const [error, setError] = useState("");
  const poll = useRef<number | null>(null);
  // Seconds until the quote lapses. Prices move, so a quote is only good for a few minutes.
  const [left, setLeft] = useState<number | null>(null);

  const load = useCallback(async () => {
    try { setView(await call<View>(encodeURIComponent(reference))); setLoadError(""); }
    catch (e: any) { setLoadError(/not found/i.test(e.message) ? "We couldn't find that request. Ask the bot for a new quote." : e.message); }
  }, [reference]);

  useEffect(() => { if (reference) load(); else setLoadError("This link isn't valid."); }, [load, reference]);

  // The wallet connection: Freighter if installed, otherwise WalletConnect (QR on a computer, "Open wallet app" on a phone).
  const walletCfg = useMemo(() => (view ? { projectId: view.walletConnectProjectId, passphrase: view.network.passphrase } : null), [view?.walletConnectProjectId, view?.network.passphrase]); // eslint-disable-line react-hooks/exhaustive-deps
  const wallet = useStellarWallet(walletCfg);
  const address = wallet.address ?? "";

  // A transaction the network is still settling: keep asking until it lands.
  useEffect(() => {
    if (view?.state !== "submitted") return;
    poll.current = window.setInterval(load, 3000);
    return () => { if (poll.current) window.clearInterval(poll.current); };
  }, [view?.state, load]);

  useEffect(() => {
    if (!view?.expiresAt || !["created", "prepared"].includes(view.state)) { setLeft(null); return; }
    const end = new Date(view.expiresAt).getTime();
    const tick = () => {
      const s = Math.max(0, Math.round((end - Date.now()) / 1000));
      setLeft(s);
      if (s === 0) { window.clearInterval(id); void load(); } // the server marks it expired; show that
    };
    const id = window.setInterval(tick, 1000);
    tick();
    return () => window.clearInterval(id);
  }, [view?.expiresAt, view?.state, load]);

  async function cancel() {
    wallet.cancel();
    setError("");
    try { setView(await call<View>(`${encodeURIComponent(reference)}/cancel`, {})); }
    catch (e: any) { setError(String(e?.message ?? e)); }
  }

  async function sign() {
    if (!view || !address) return;
    setError(""); setBusy("sign");
    try {
      const prepared = await call<{ xdr: string; networkPassphrase: string }>(`${encodeURIComponent(reference)}/prepare`, { address });
      const signedXdr = await wallet.sign(prepared.xdr);
      setView(await call<View>(`${encodeURIComponent(reference)}/submit`, { signedXdr }));
    } catch (e: any) {
      const m = String(e?.message ?? e);
      setError(/declin|reject|cancel|denied|closed/i.test(m) ? "You didn't sign, so nothing happened. Tap Sign when you're ready." : m);
      await load();
    } finally { setBusy(""); }
  }

  if (loadError) return <Shell><State mark="⚠️" title="This link doesn't work" body={loadError} /></Shell>;
  if (!view) return <Shell><State mark="…" title="Loading" body="" /></Shell>;

  if (view.state === "confirmed") {
    return <Shell><State mark="✅" title="Done" body={`${units(view.quote.amount)} ${view.quote.collateral} is locked and your ${view.quote.tenorDays}-day T-bill is bought.`}>
      <p className="inv-next">After {view.quote.tenorDays} days your {view.quote.collateral} comes back and you get about <b>{ngn(view.quote.profitNgn)}</b> of profit, paid in cNGN.</p>
      {view.txUrl && <p><a href={view.txUrl} target="_blank" rel="noreferrer">See it on the Stellar ledger</a></p>}
      <p className="muted">You can close this page. We've sent you the result on WhatsApp.</p>
    </State></Shell>;
  }
  const again = `borrow against ${units(view.quote.amount)} ${view.quote.collateral} to buy tbills`;
  if (view.state === "failed") return <Shell><State mark="❌" title="That didn't go through" body={`${view.failure || "The transaction failed."} Nothing was locked or bought.`}><p className="inv-next">To try again, send the bot: <b>{again}</b></p></State></Shell>;
  if (view.state === "expired") return <Shell><State mark="⌛" title="This link has expired" body="Quotes last 15 minutes, because prices move."><p className="inv-next">For a fresh one, send the bot: <b>{again}</b></p></State></Shell>;
  if (view.state === "cancelled") return <Shell><State mark="🚫" title="Cancelled" body="Nothing was signed, locked or bought."><p className="inv-next">To start again, send the bot: <b>{again}</b></p></State></Shell>;
  if (view.state === "submitted") return <Shell><State mark="⏳" title="Waiting for the network" body="Your transaction was sent. This takes a few seconds." /></Shell>;

  const q = view.quote;
  // A wallet linked in WhatsApp is only a hint: a phone's wallet app can have a different address, and that is fine.

  return (
    <Shell>
      <div className="card">
        <span className="inv-testnet">{view.network.name} · demo, no real money</span>
        <h1 className="inv-title">A T-bill without selling your {q.collateral}</h1>
        <p className="inv-lead">You keep owning your {q.collateral}. It's locked while the T-bill runs, then returned to you. Nothing is sold.</p>
        <div className="inv-big">+{ngn(q.profitNgn)}</div>
        <div className="sub">what you keep in {q.tenorDays} days, after {ngn(q.interestNgn)} loan interest{q.billFeeNgn > 0 ? ` and a ${ngn(q.billFeeNgn)} fee` : ""}</div>
        <dl className="inv-rows">
          <div className="r"><dt>You lock</dt><dd>{units(q.amount)} {q.collateral}</dd></div>
          <div className="r"><dt>Worth about</dt><dd>{ngn(q.collateralValueNgn)}</dd></div>
          <div className="r"><dt>Loan, spent on the bill ({q.ltvBps / 100}%)</dt><dd>{ngn(q.borrowNgn)}</dd></div>
          <div className="r"><dt>{q.tenorDays}-day T-bill pays</dt><dd>{ngn(q.faceNgn)}</dd></div>
          <div className="r"><dt>Loan interest</dt><dd>−{ngn(q.interestNgn)}</dd></div>
          {q.billFeeNgn > 0 && <div className="r"><dt>3rike fee ({q.billFeeBps / 100}%)</dt><dd>−{ngn(q.billFeeNgn)}</dd></div>}
        </dl>
        <p className="inv-warn">If {q.collateral} falls below about {ngn(q.atRiskPriceNgn)}, the position can be closed early. You'd lose the loan interest and a 5% fee, never the whole {q.collateral}.</p>

        {address ? (
          <div className="inv-wallet"><span>Wallet <code>{short(address)}</code></span><button className="inv-btn ghost" style={{ width: "auto", margin: 0, padding: "6px 12px", fontSize: 14 }} onClick={async () => { await wallet.disconnect(); void wallet.connect(); }} disabled={!!busy || wallet.connecting}>Change</button></div>
        ) : view.wallet ? (
          <p className="inv-note">Linked wallet <code>{view.wallet}</code>. You can also connect a different wallet, such as the one on your phone.</p>
        ) : null}

        {(error || wallet.error) && <p className="inv-err">{error || wallet.error}</p>}

        {!address
          ? <button className="inv-btn" onClick={() => void wallet.connect()} >{wallet.connecting ? "Waiting for your wallet… tap to retry" : "Connect your wallet"}</button>
          : <button className="inv-btn" onClick={sign} disabled={!!busy}>{busy === "sign" ? "Approve in your wallet…" : "Sign and buy"}</button>}
        {busy === "sign" && wallet.walletLink !== null && (
          <p className="inv-note inv-approve">
            {wallet.walletLink ? <a className="inv-btn ghost inv-link" href={wallet.walletLink}>Open your wallet to approve</a> : "Open your wallet app to approve."}
          </p>
        )}
        {left !== null && <p className="inv-note">{left > 0 ? `This quote is good for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} more, because prices move.` : "This quote has run out."}</p>}
        {!busy && <button className="inv-btn ghost" onClick={() => void cancel()}>Cancel</button>}
        <p className="inv-note">Your wallet asks you to approve it. We never see your keys.</p>
      </div>
      <ConnectSheet connecting={wallet.connecting} uri={wallet.uri} onClose={wallet.cancel} projectId={view.walletConnectProjectId} chain="stellar:pubnet" />
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main>
      <header className="inv-brand"><img src="/mark.png" alt="" width={28} height={28} /><span>3rike Pay</span></header>
      {children}
    </main>
  );
}

function State({ mark, title, body, children }: { mark: string; title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="card inv-state">
      <div className="mark">{mark}</div>
      <h1 className="inv-title" style={{ marginTop: 10 }}>{title}</h1>
      {body && <p className="inv-lead">{body}</p>}
      {children}
    </div>
  );
}
