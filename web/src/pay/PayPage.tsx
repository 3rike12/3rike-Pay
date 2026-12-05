import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { useConnect, useConnection, useDisconnect, useSendTransaction, useSwitchChain } from "wagmi";

type Token = { symbol: string; chain: string; label: string };
type PayData = {
  reference: string; merchant: string; amount: number; currency: string; status: string;
  expiresAt?: string; items?: Array<{ name: string; qty: number; unitPrice: number }>;
  merchantInfo?: Record<string, string>; issuedAt?: string; tokens?: Token[]; enabled: boolean;
  walletChainIds?: number[]; quote?: any; receipt?: any;
  walletConnectProjectId?: string | null;
};

type WalletListing = { id: string; name: string; universal: string; image?: string };
const explorerCache: Record<string, Promise<WalletListing[]>> = {};
// Full wallet directory from WalletConnect's explorer: every wallet's
// universal link plus its real logo. Pinned wallets cover entries the
// directory misses or renames; a short hardcoded list remains as the
// offline fallback when the explorer can't be reached.
const pinnedWallets = [
  { match: ["metamask"], name: "MetaMask", universal: "https://metamask.app.link" },
  { match: ["trust wallet"], name: "Trust Wallet", universal: "https://link.trustwallet.com" },
  { match: ["rainbow"], name: "Rainbow", universal: "https://rainbow.me" },
  { match: ["coinbase", "base (formerly"], name: "Coinbase Wallet", universal: "https://go.cb-w.com" },
  { match: ["okx"], name: "OKX Wallet", universal: "https://www.okx.com" },
  { match: ["phantom"], name: "Phantom", universal: "https://phantom.app/ul" },
];
function fetchWalletList(projectId: string): Promise<WalletListing[]> {
  if (!explorerCache[projectId]) {
    explorerCache[projectId] = (async () => {
      const pages = await Promise.all([1, 2].map(async (page) => {
        const params = new URLSearchParams({ projectId, version: "2", entries: "100", page: String(page) });
        const response = await fetch(`https://explorer-api.walletconnect.com/w3m/v1/getAllListings?${params}`);
        if (!response.ok) throw new Error("wallet directory failed");
        return response.json();
      }));
      const seen = new Set<string>();
      const out: WalletListing[] = [];
      for (const body of pages) {
        for (const item of Object.values<any>(body.listings || {})) {
          const name = String(item?.name || "Wallet");
          const key = name.toLowerCase();
          const universal = item?.mobile?.universal;
          if (seen.has(key) || typeof universal !== "string" || !universal.startsWith("https://")) continue;
          seen.add(key);
          const imageId = item?.image_id;
          out.push({
            id: String(item.id || name),
            name,
            universal,
            image: typeof imageId === "string" && imageId
              ? `https://explorer-api.walletconnect.com/w3m/v1/getWalletImage/${imageId}?projectId=${projectId}`
              : undefined,
          });
        }
      }
      for (const pinned of pinnedWallets) {
        if ([...seen].some((name) => pinned.match.some((token) => name.includes(token)))) continue;
        out.push({ id: pinned.name, name: pinned.name, universal: pinned.universal });
      }
      const top = ["metamask", "trust", "coinbase", "base (formerly", "rainbow", "phantom", "okx", "binance", "bybit", "bitget"];
      const rank = (name: string) => { const i = top.findIndex((t) => name.toLowerCase().includes(t)); return i < 0 ? top.length : i; };
      out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
      return out;
    })();
    explorerCache[projectId].catch(() => { delete explorerCache[projectId]; });
  }
  return explorerCache[projectId];
}
// Some directory links already end in /wc (e.g. https://my.tt/wc/); most are a
// bare host needing /wc appended. Both feed the wallet the same pairing URI.
const wcLink = (universal: string, uri: string) => {
  const base = universal.replace(/\/+$/, "");
  const path = base.toLowerCase().endsWith("/wc") ? "" : "/wc";
  return `${base}${path}?uri=${encodeURIComponent(uri)}`;
};

const chainIds: Record<string, number> = {
  eth: 1, base: 8453, op: 10, pol: 137, arb: 42161, avax: 43114, gnosis: 100,
  "base-sepolia": 84532, "arb-sepolia": 421614, "ethereum-sepolia": 11155111, bsc: 97, aurora: 1313161555,
};
const chainNames: Record<string, string> = { eth: "Ethereum", base: "Base", op: "Optimism", pol: "Polygon", arb: "Arbitrum", avax: "Avalanche", gnosis: "Gnosis" };
const tokenNames: Record<string, string> = { USDC: "USD Coin", USDT: "Tether USD", ETH: "Ether" };
const priorities = ["base", "arb", "op", "eth", "pol", "avax", "gnosis"];
const api = (ref: string) => `${(window as any).PAY_CONFIG?.apiBase || ""}/api/pay/${encodeURIComponent(ref)}`;
const money = (amount: number, currency: string) => {
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: 2 }).format(amount); }
  catch { return `${currency} ${Number(amount).toLocaleString()}`; }
};
const ordered = (items: string[], priority: string[]) => [...items].sort((a, b) => (priority.indexOf(a) < 0 ? 99 : priority.indexOf(a)) - (priority.indexOf(b) < 0 ? 99 : priority.indexOf(b)));
const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

export default function PayPage({ initial }: { initial: PayData }) {
  const [invoice, setInvoice] = useState(initial);
  const [selection, setSelection] = useState<{ chain: string; symbol: string } | null>(null);
  const [quote, setQuote] = useState<any>(initial.quote?.depositAddress ? initial.quote : null);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [modal, setModal] = useState<"wallet" | "paywith" | null>(null);
  const [wcUri, setWcUri] = useState<string | null>(null);
  const [wcQr, setWcQr] = useState<string | null>(null);
  const [walletList, setWalletList] = useState<WalletListing[] | null>(null);
  const [walletQuery, setWalletQuery] = useState("");
  const [wcConnector, setWcConnector] = useState<(typeof connectors)[number] | null>(null);
  const [pairingStale, setPairingStale] = useState(false);
  const pairingRef = useRef(0);
  const [showItems, setShowItems] = useState(false);
  const [showMerchant, setShowMerchant] = useState(false);
  const [left, setLeft] = useState(0);
  const [copyLabel, setCopyLabel] = useState("Copy address");
  const [status, setStatus] = useState(initial.status);
  const { address, connector } = useConnection();
  const { connectAsync, connectors, error: connectError } = useConnect();
  const { disconnectAsync } = useDisconnect();
  const { switchChainAsync } = useSwitchChain();
  const { sendTransactionAsync } = useSendTransaction();

  const tokens = invoice.tokens || [];
  const valid = (chain: string, symbol: string) => tokens.some((token) => token.chain === chain && token.symbol === symbol);
  const chains = useMemo(() => ordered([...new Set(tokens.map((token) => token.chain))], priorities), [tokens]);
  const symbols = useMemo(() => [...new Set(tokens.map((token) => token.symbol))], [tokens]);
  const active = !["paid", "expired", "cancelled", "failed", "refunded"].includes(status);
  const selected = selection || (() => {
    const origin = invoice.quote?.origin;
    if (origin && valid(origin.chain, origin.symbol)) return { chain: origin.chain, symbol: origin.symbol };
    // A stablecoin on Base first: it is what most people there hold.
    const chain = valid("base", "USDC") || valid("base", "USDT") || valid("base", "ETH") ? "base" : valid("arb", "USDC") ? "arb" : chains[0] || "";
    const symbol = valid(chain, "USDC") ? "USDC" : valid(chain, "USDT") ? "USDT" : valid(chain, "ETH") ? "ETH" : symbols[0] || "";
    return { chain, symbol };
  })();
  // A phone has no browser extension. Only offer "browser wallet" when something is really injected (an in-app browser).
  // matchMedia("(pointer: coarse)") alone misclassifies some mobile browsers, which would
  // show a desktop QR code instead of wallet-app buttons — so also check the user agent.
  const phone = typeof window !== "undefined" && (
    !!window.matchMedia?.("(pointer: coarse)").matches ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(window.navigator?.userAgent || "")
  );
  const hasInjected = typeof window !== "undefined" && !!(window as any).ethereum;
  const availableConnectors = connectors.filter((item) => item.type !== "injected" || item.id !== "injected" || hasInjected || !phone);
  const refundFor = address;
  // Offline fallback when the wallet directory can't be reached: letter marks
  // in each wallet's brand color, same universal links as the pinned entries.
  const fallbackColors: Record<string, [string, string]> = {
    "MetaMask": ["M", "#F6851B"], "Trust Wallet": ["T", "#3375BB"], "Rainbow": ["R", "#001AFF"],
    "Coinbase Wallet": ["C", "#0052FF"], "OKX Wallet": ["O", "#121212"], "Phantom": ["P", "#AB9FF2"],
  };
  const walletApps = (uri: string) => pinnedWallets.map((p) => ({
    name: p.name, href: wcLink(p.universal, uri),
    letter: fallbackColors[p.name]?.[0] || p.name.slice(0, 1), color: fallbackColors[p.name]?.[1] || "#333",
  }));

  const connectWallet = async (item: (typeof connectors)[number]) => {
    setError("");
    try {
      // Mobile browsers without an injected wallet can still expose Wagmi's
      // generic injected connector. Check it before connect() to avoid a
      // low-level undefined-provider error.
      if (item.type === "injected") {
        const provider = await item.getProvider();
        if (!provider) {
          setError("No wallet is available in this browser. Pick a wallet app instead.");
          return;
        }
      }
      if (item.type === "walletConnect") {
        // Own pairing sheet: on a phone the person picks a wallet app they already have; on a computer they scan.
        // A pairing id guards every late event: if the person restarts pairing,
        // the old attempt's approval, timeout and errors are ignored.
        const id = ++pairingRef.current;
        setWcConnector(item); setPairingStale(false);
        const onMessage = ({ type, data }: { type: string; data?: unknown }) => {
          if (type === "display_uri" && typeof data === "string" && pairingRef.current === id) setWcUri(data);
        };
        item.emitter.on("message", onMessage);
        const staleTimer = window.setTimeout(() => { if (pairingRef.current === id) setPairingStale(true); }, 90000);
        try {
          await connectAsync({ connector: item });
        } catch (cause: any) {
          if (pairingRef.current !== id) return;
          console.error("Wagmi wallet connection failed", cause);
          setError(cause?.shortMessage || cause?.message || "Could not connect wallet. Open this link in your wallet app or try WalletConnect.");
          return;
        } finally {
          window.clearTimeout(staleTimer);
          item.emitter.off("message", onMessage);
          if (pairingRef.current === id) { setWcUri(null); setPairingStale(false); }
        }
        if (pairingRef.current !== id) return;
        setWcConnector(null);
        setModal(null);
        return;
      }
      await connectAsync({ connector: item });
      setModal(null);
    } catch (cause: any) {
      console.error("Wagmi wallet connection failed", cause);
      setError(cause?.shortMessage || cause?.message || "Could not connect wallet. Open this link in your wallet app or try WalletConnect.");
    }
  };

  // Abandon a stuck pairing and start a fresh one with a new code.
  const restartPairing = () => {
    const item = wcConnector;
    pairingRef.current++;
    setWcUri(null); setPairingStale(false); setError("");
    void disconnectAsync().catch(() => { /* nothing paired yet */ }).finally(() => { if (item) void connectWallet(item); });
  };

  useEffect(() => {
    if (!wcUri) { setWcQr(null); return; }
    let live = true;
    QRCode.toString(wcUri, { type: "svg", margin: 1, errorCorrectionLevel: "M" }).then((out) => live && setWcQr(out)).catch(() => live && setWcQr(null));
    return () => { live = false; };
  }, [wcUri]);

  // Load the full wallet directory once a pairing code exists, so the sheet
  // lists every wallet (with its real logo) instead of a hardcoded few.
  const projectId = initial.walletConnectProjectId || null;
  useEffect(() => {
    if (!wcUri || !phone || !projectId || walletList) return;
    let live = true;
    fetchWalletList(projectId).then((list) => { if (live && list.length) setWalletList(list); }).catch(() => { /* fallback list below */ });
    return () => { live = false; };
  }, [wcUri, phone, projectId, walletList]);
  const walletMatches = (walletQuery.trim()
    ? (walletList || []).filter((w) => w.name.toLowerCase().includes(walletQuery.trim().toLowerCase()))
    : (walletList || []));

  const refreshQuote = useCallback(async (symbol: string, chain: string, refundTo?: string) => {
    setBusy(true); setError(""); setQuote(null);
    try {
      const response = await fetch(`${api(invoice.reference)}/quote`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol, chain, refundTo }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Could not prepare this payment.");
      setQuote(body.quote);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not prepare this payment."); }
    finally { setBusy(false); }
  }, [invoice.reference]);

  useEffect(() => {
    if (!invoice.enabled || !selected.chain || !selected.symbol || !active) return;
    if (quote && quote.origin?.chain === selected.chain && quote.origin?.symbol === selected.symbol && (quote.refundTo || undefined) === (refundFor || undefined)) return;
    const timer = window.setTimeout(() => {
      void refreshQuote(selected.symbol, selected.chain, refundFor);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [selected.chain, selected.symbol, refundFor, address, invoice.enabled, active, quote, refreshQuote]);

  useEffect(() => {
    if (!invoice.expiresAt || !active) return;
    const update = () => setLeft(Math.max(0, Math.floor((new Date(invoice.expiresAt!).getTime() - Date.now()) / 1000)));
    update(); const id = window.setInterval(update, 1000); return () => window.clearInterval(id);
  }, [invoice.expiresAt, active]);

  const poll = useCallback(async () => {
    try {
      const response = await fetch(`${api(invoice.reference)}/status`);
      const result = await response.json();
      if (result.state === "processing") setStatus("processing");
      if (["paid", "refunded", "failed", "expired"].includes(result.state)) {
        setStatus(result.state);
        if (result.state === "paid") {
          const view = await fetch(api(invoice.reference)).then((r) => r.json());
          setInvoice(view);
        }
      }
    } catch { /* next poll retries */ }
  }, [invoice.reference]);

  useEffect(() => {
    if (!locked) return;
    const id = window.setInterval(() => void poll(), 4000);
    return () => window.clearInterval(id);
  }, [locked, poll]);

  const pay = async () => {
    if (!quote?.origin || !address) return;
    setBusy(true); setError(""); setMessage("Confirm in your wallet…");
    const origin = quote.origin;
    const chainId = Number(origin.chainId || chainIds[origin.chain] || chainIds[selected.chain]);
    try {
      await switchChainAsync({ chainId });
      const amount = BigInt(quote.amountIn);
      const hash = await sendTransactionAsync({
        chainId,
        to: origin.tokenAddress || quote.depositAddress,
        value: origin.tokenAddress ? 0n : amount,
        ...(origin.tokenAddress ? { data: `0xa9059cbb${quote.depositAddress.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}` as `0x${string}` } : {}),
      });
      setLocked(true); setMessage("Payment sent. Waiting for confirmation…");
      void fetch(`${api(invoice.reference)}/submit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ txHash: hash }) });
      void poll();
    } catch (cause: any) {
      setMessage("");
      setError(cause?.code === 4001 || cause?.cause?.code === 4001 ? "You cancelled the payment in your wallet." : cause?.shortMessage || cause?.message || "The wallet could not send the payment.");
    } finally { setBusy(false); }
  };

  const statusStep = status === "paid" ? 3 : status === "processing" ? 2 : 1;
  const displayChain = (chain: string) => chainNames[chain] || chain;
  const amountLabel = quote ? `${quote.amountInFormatted || quote.amountIn} ${quote.origin?.symbol}` : "";
  const merchantInfo = invoice.merchantInfo || {};
  const countryName = merchantInfo.country ? (() => { try { return new Intl.DisplayNames(undefined, { type: "region" }).of(merchantInfo.country.toUpperCase()) || merchantInfo.country; } catch { return merchantInfo.country; } })() : "";

  return <main>
    {status === "refunded" && <div className="banner bad">The swap did not complete and your payment was refunded to the sending address.</div>}
    {status === "expired" && <div className="banner bad">This invoice has expired. Ask the merchant for a new one.</div>}
    {status === "failed" && <div className="banner bad">This payment did not go through.</div>}
    <section className="card hero">
      <div className="merchant-row"><span className="avatar">{invoice.merchant?.trim().charAt(0).toUpperCase() || "·"}</span><div><div className="mname">{invoice.merchant}</div><div className="sub">Invoice{countryName ? ` · ${countryName}` : ""}</div></div>{left > 0 && ["sent", "pending_payment"].includes(status) && <span className={`pill${left <= 300 ? " urgent" : ""}`}>Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</span>}</div>
      <div className="amount">{money(invoice.amount, invoice.currency)}</div>
      <div className="toggles">{!!invoice.items?.length && <button className="items-toggle" aria-expanded={showItems} onClick={() => setShowItems(!showItems)}>{invoice.items.length} {invoice.items.length === 1 ? "item" : "items"} {showItems ? "▴" : "▾"}</button>}{Object.values(merchantInfo).some(Boolean) && <button className="items-toggle" aria-expanded={showMerchant} onClick={() => setShowMerchant(!showMerchant)}>Merchant details {showMerchant ? "▴" : "▾"}</button>}</div>
      {showItems && <ul className="items">{invoice.items?.map((item, i) => <li key={i}><span>{item.qty} × {item.name}</span><span>{money(item.qty * item.unitPrice, invoice.currency)}</span></li>)}</ul>}
      {showMerchant && <dl className="items kv">{merchantInfo.name && <div className="r"><dt>Business</dt><dd>{merchantInfo.name}</dd></div>}{merchantInfo.registrationNumber && <div className="r"><dt>Registration no.</dt><dd>{merchantInfo.registrationNumber}</dd></div>}{merchantInfo.phone && <div className="r"><dt>Phone</dt><dd>{merchantInfo.phone}</dd></div>}{merchantInfo.email && <div className="r"><dt>Email</dt><dd>{merchantInfo.email}</dd></div>}{countryName && <div className="r"><dt>Country</dt><dd>{countryName}</dd></div>}</dl>}
    </section>

    {status === "paid" && <section className="card receipt"><div className="check">✓</div><h2>Payment received</h2><p className="rsub">{money(invoice.amount, invoice.currency)} to {invoice.merchant}</p><dl className="rows">{invoice.receipt?.paidWith && <div className="r"><dt>Paid with</dt><dd>{invoice.receipt.paidWith}</dd></div>}{invoice.receipt?.paidAt && <div className="r"><dt>Date</dt><dd>{new Date(invoice.receipt.paidAt).toLocaleString()}</dd></div>}{invoice.receipt?.txUrl && <div className="r"><dt>Transaction</dt><dd><a href={invoice.receipt.txUrl} target="_blank" rel="noreferrer">View on explorer ↗</a></dd></div>}</dl><p className="note">The merchant has been notified.</p></section>}

    {active && <section className="card">
      {!invoice.enabled ? <div className="hint">Crypto payments are not enabled on this server.</div> : !tokens.length ? <div className="hint">Payment options are unavailable right now. Please try again shortly.</div> : <>
        <div className="field-label">Pay with</div><button className="select" onClick={() => setModal("paywith")}><span className="ico">{selected.symbol?.slice(0, 1)}</span><span className="sel-text"><b>{selected.symbol}</b><small>on {displayChain(selected.chain)}</small></span><span className="chev">▼</span></button>
        <div className="you-pay" aria-live="polite">{busy ? <><div className="lbl">Preparing your payment…</div><div className="skeleton w1" /></> : quote ? <><div className="lbl">You pay</div><div className="big">{amountLabel}</div><div className="lbl">on {displayChain(quote.origin?.chain)} · invoice total {money(invoice.amount, invoice.currency)}</div></> : error ? <div className="lbl">We couldn’t prepare this payment.</div> : <div className="lbl">Preparing your payment…</div>}</div>
        {error && <div id="error" role="alert">{error}</div>}
        {message && <div className="msg" role="status">{message}</div>}
        {quote && !locked && <button className="cta" onClick={() => address ? void pay() : setModal("wallet")} disabled={busy}>{busy ? "Confirm in your wallet…" : address ? `Pay ${amountLabel}` : "Connect wallet"}</button>}
        {address && <div className="wallet-line"><span className="live" />{connector?.name} · {short(address)}<button className="link" onClick={() => void disconnectAsync()}>Disconnect</button></div>}
        {!availableConnectors.length && <div className="hint">No wallet available. Use the deposit details below.</div>}
        {quote && <><ol className="stepper">{["Waiting for payment", "Converting", "Paid"].map((step, i) => <li className={statusStep > i + 1 ? "on" : statusStep === i + 1 ? "now" : ""} key={step}><span className="sdot" />{step}</li>)}</ol><details><summary>Pay from an exchange or another wallet</summary>{quote.qr && <img className="qr" src={quote.qr} alt="Deposit address QR code" />}<span className="lbl2">Send exactly <b>{amountLabel} on {displayChain(quote.origin?.chain)}</b> to</span><div className="addr">{quote.depositAddress}</div><button className="small-btn" onClick={() => navigator.clipboard.writeText(quote.depositAddress).then(() => { setCopyLabel("Copied"); window.setTimeout(() => setCopyLabel("Copy address"), 1500); })}>{copyLabel}</button>{quote.depositMemo && <div><span className="lbl2">Memo (required)</span><div className="addr">{quote.depositMemo}</div></div>}<div className="warn">Only send on the {displayChain(quote.origin?.chain)} network. Sending on another network can lose your funds.</div><div className="muted">{quote.refundTo ? `If the swap fails, your funds return to ${short(quote.refundTo)}.` : "If the swap fails, contact the merchant to arrange a refund."}</div></details></>}
      </>}
    </section>}

    <div id="error" role="alert">{status === "cancelled" ? "This invoice was cancelled." : ""}</div>
    <footer>Payments routed by Relay · 3rike Pay</footer>

    {modal && <div className="backdrop" role="presentation" onClick={() => setModal(null)}><div className="sheet" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}><div className="sheet-head"><h2>{modal === "wallet" ? "Connect a wallet" : "Pay with"}</h2><button className="x" onClick={() => setModal(null)} aria-label="Close">×</button></div>
      {modal === "wallet" && wcUri ? <div className="list">{phone ? <>
        <div className="field-label">Open with</div>
        {/* NOTE: never link the raw wc: URI itself — no mobile browser handles that
            scheme, so tapping it does nothing. Always go through each wallet's
            universal link with the pairing URI embedded as ?uri=. Same-tab
            navigation (no target="_blank") lets the wallet return to this page. */}
        {walletList ? <>
          <input className="wsearch" type="search" placeholder="Search wallets" aria-label="Search wallets" value={walletQuery} onChange={(event) => setWalletQuery(event.target.value)} />
          {walletMatches.map((w) => <a className="item" key={w.id} href={wcLink(w.universal, wcUri)}>{w.image ? <img className="wicon" src={w.image} alt="" loading="lazy" /> : <span className="wicon" aria-hidden="true">{w.name.slice(0, 1).toUpperCase()}</span>}<span className="t"><b>{w.name}</b><small>Opens the {w.name} app</small></span></a>)}
          {!walletMatches.length && <div className="hint">No wallet matches “{walletQuery.trim()}”. Copy the link below and paste it in your wallet app.</div>}
        </> : walletApps(wcUri).map((app) => <a className="item" key={app.name} href={app.href}><span className="wicon" style={{ background: app.color }} aria-hidden="true">{app.letter}</span><span className="t"><b>{app.name}</b><small>Opens the {app.name} app</small></span></a>)}
        <div className="hint">Tapping a wallet opens its app. Approve the connection there, then return here.</div>
        {pairingStale && <><div className="hint">Still waiting? Open your wallet app and approve the request. If nothing is showing there, start over for a fresh code.</div><button className="small-btn" onClick={restartPairing}>Start over</button></>}
        <details><summary>On another device?</summary>{wcQr && <div aria-label="WalletConnect QR code" role="img" dangerouslySetInnerHTML={{ __html: wcQr }} />}</details>
      </> : <>
        <div className="field-label">Scan with your wallet app</div>
        {wcQr ? <div aria-label="WalletConnect QR code" role="img" style={{ background: "#fff", padding: 8, borderRadius: 12 }} dangerouslySetInnerHTML={{ __html: wcQr }} /> : <small>Preparing the code…</small>}
      </>}
        <button className="item" onClick={() => void navigator.clipboard?.writeText(wcUri)}><span className="t"><b>Copy connection link</b></span></button>
        <small>Waiting for your wallet to approve…</small>
        {pairingStale && <><div className="hint">Still waiting? If nothing is showing in your wallet, start over for a fresh code.</div><button className="small-btn" onClick={restartPairing}>Start over</button></>}</div>
      : modal === "wallet" ? <div className="list">{error && <div className="msg bad" role="alert">{error}</div>}{availableConnectors.map((item) => <button className="item" key={item.uid} onClick={() => void connectWallet(item)}><span className="wicon" style={item.type === "walletConnect" ? { background: "#3b99fc" } : { background: "var(--accent)" }} aria-hidden="true">{item.name.slice(0, 1).toUpperCase()}</span><span className="t"><b>{item.name}</b><small>{item.type === "walletConnect" ? (phone ? "Open a wallet app on this phone" : "Scan with a mobile wallet") : "Detected in this browser"}</small></span></button>)}{connectError && <div className="msg bad">{connectError.message}</div>}</div> : <><div className="field-label">Network</div><div className="scroll-row">{chains.map((chain) => <button className="net" aria-checked={chain === selected.chain} key={chain} onClick={() => setSelection({ ...selected, chain })}>{displayChain(chain)}</button>)}</div><div className="field-label">Token on {displayChain(selected.chain)}</div><div className="list">{ordered(symbols, ["USDC", "USDT", "ETH"]).map((symbol) => { const ok = valid(selected.chain, symbol); return <button className="item" disabled={!ok} aria-checked={ok && symbol === selected.symbol} key={symbol} onClick={() => { setSelection({ chain: selected.chain, symbol }); setModal(null); }}><span className="ico">{symbol.slice(0, 1)}</span><span className="t"><b>{symbol}</b><small>{ok ? tokenNames[symbol] || symbol : `Not available on ${displayChain(selected.chain)}`}</small></span></button>; })}</div></>}
    </div></div>}
  </main>;
}
