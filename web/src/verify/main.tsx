import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConcordiumVerificationWebUI, resetSDK } from "@concordium/verification-web-ui";
import "@concordium/verification-web-ui/styles";
import "@/styles/pay.css";

// Opened from the link the bot sends ("verify me"). The person scans a QR code with the
// Concordium ID app, which makes a zero-knowledge proof on their phone that they are an adult.
// Only the proof reaches us: no document and no date of birth.

type Session = { network: "testnet" | "mainnet"; walletConnectProjectId: string; requiredAge: number; verified: boolean };
type Step = "loading" | "ready" | "waiting" | "working" | "done" | "failed" | "expired";

// How long to wait for the phone to answer before giving up (the person has to open the app and approve).
const APPROVAL_TIMEOUT_MS = 3 * 60 * 1000;
const log = (...a: unknown[]) => console.info("[verify]", ...a);

const apiBase = (window as any).PAY_CONFIG?.apiBase || "";
const token = decodeURIComponent(location.pathname.split("/").filter(Boolean).pop() || "");
const url = (path: string) => `${apiBase}/api/concordium/session/${encodeURIComponent(token)}${path}`;

async function post(path: string, body: unknown) {
  const res = await fetch(url(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => ({})) };
}

function VerifyPage() {
  const [session, setSession] = useState<Session | null>(null);
  const [step, setStep] = useState<Step>("loading");
  const [message, setMessage] = useState("");
  const sdkRef = useRef<ConcordiumVerificationWebUI | null>(null);
  const requestRef = useRef<{ id: string; request: unknown } | null>(null);
  const handledTopicRef = useRef<string | null>(null); // the connection event can arrive twice; one request per connection
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopTimer = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  useEffect(() => {
    fetch(url(""))
      .then(async (res) => {
        if (res.status === 410) return setStep("expired");
        if (!res.ok) throw new Error();
        const s: Session = await res.json();
        setSession(s);
        setStep(s.verified ? "done" : "ready");
      })
      .catch(() => {
        setMessage("We couldn't load this page. Please try the link again.");
        setStep("failed");
      });
  }, []);

  // The wallet connected: ask our server for the request (it decides what is asked), send it to the phone.
  // The phone answered: our server checks the proof against the request it stored.
  useEffect(() => {
    if (!session) return;
    const onEvent = async (e: Event) => {
      const { type, data } = (e as CustomEvent).detail || {};
      try {
        if (type === "session_approved") {
          if (handledTopicRef.current === data?.topic) {
            log("ignoring a repeated connection event");
            return;
          }
          handledTopicRef.current = data?.topic ?? null;
          log("wallet connected; methods the app approved:", JSON.stringify(data?.namespaces?.ccd?.methods ?? data?.namespaces), "chains:", JSON.stringify(data?.namespaces?.ccd?.chains));
          const out = await post("/request", { connectionId: data.topic });
          if (!out.ok) throw new Error(out.json?.error || "request");
          requestRef.current = out.json;
          log("request created, waiting for approval in the app");
          setStep("waiting");
          stopTimer();
          timerRef.current = setTimeout(async () => {
            log("no answer from the app");
            await sdkRef.current?.showErrorState().catch(() => undefined);
            setMessage("Nothing came back from the app. Open the Concordium ID app, check for a request to approve, and try again.");
            setStep("failed");
          }, APPROVAL_TIMEOUT_MS);
          await sdkRef.current?.sendPresentationRequest(out.json.request, data.topic);
        } else if (type === "presentation_received") {
          stopTimer();
          log("proof received from the app, checking it");
          setStep("working");
          const out = await post("/verify", { id: requestRef.current?.id, presentation: data });
          log("check finished", out.status, out.json);
          if (out.ok && out.json.verified) {
            await sdkRef.current?.showSuccessState();
            setStep("done");
          } else {
            await sdkRef.current?.showErrorState();
            setMessage("We couldn't confirm that. Check that your Concordium ID is verified and try again.");
            setStep("failed");
          }
        } else if (type === "error") {
          stopTimer();
          log("error from the wallet connection", data?.message, data?.error?.message ?? data?.error);
          setMessage("The wallet connection failed. Please try again.");
          setStep("failed");
        }
      } catch (err: any) {
        stopTimer();
        log("failed", err);
        setMessage(String(err?.message || "").length < 120 && err?.message !== "request" ? err.message : "Something went wrong. Please try again.");
        setStep("failed");
      }
    };
    window.addEventListener("verification-web-ui-event", onEvent);
    return () => window.removeEventListener("verification-web-ui-event", onEvent);
  }, [session]);

  const start = useCallback(async () => {
    if (!session) return;
    setMessage("");
    setStep("ready");
    handledTopicRef.current = null;
    requestRef.current = null;
    resetSDK();
    sdkRef.current = new ConcordiumVerificationWebUI({
      network: session.network,
      projectId: session.walletConnectProjectId,
      metadata: { name: "3rike Pay", description: "Confirm you're an adult", url: location.origin, icons: [`${location.origin}/mark.png`] },
    });
    await sdkRef.current.renderUIModals(() => undefined);
  }, [session]);

  return (
    <main style={{ maxWidth: 440, margin: "0 auto", padding: "48px 20px", fontFamily: "Poppins, system-ui, sans-serif" }}>
      <h1 style={{ fontFamily: "Hepta Slab, serif", fontSize: 26, margin: "0 0 12px" }}>Confirm you're an adult</h1>
      {step === "loading" && <p>One moment…</p>}
      {step === "expired" && <p>This link has expired. Send <b>verify me</b> to the bot on WhatsApp for a new one.</p>}
      {(step === "ready" || step === "failed") && session && (
        <>
          <p style={{ lineHeight: 1.5 }}>
            Use the Concordium ID app to prove you're {session.requiredAge} or older. Your documents and birth date stay on your phone; we only learn that you passed.
          </p>
          {message && <p role="alert" style={{ color: "#b3261e" }}>{message}</p>}
          <button onClick={start} style={{ padding: "12px 20px", borderRadius: 10, border: 0, background: "#0f5132", color: "#fff", fontSize: 16 }}>
            {step === "failed" ? "Try again" : "Verify with Concordium ID"}
          </button>
        </>
      )}
      {step === "waiting" && <p>Approve the request in your Concordium ID app. It can take a few seconds to show up.</p>}
      {step === "working" && <p>Checking your proof…</p>}
      {step === "done" && <p>✅ You're verified. You can go back to WhatsApp.</p>}
    </main>
  );
}

createRoot(document.getElementById("verify-root")!).render(
  <StrictMode>
    <VerifyPage />
  </StrictMode>,
);
