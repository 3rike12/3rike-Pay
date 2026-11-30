import { Band, Eyebrow } from "@/components/primitives/Band";
import { Surface } from "@/components/chat/Surface";
import { Thread } from "@/components/chat/Thread";
import { tbillScript } from "@/data/chats";

/**
 * Putting money to work. Three things, each with an honest status:
 * T-bills against tokens you hold (a working demo), the AI research assistant (explains, never trades),
 * and stocks (coming soon). No chain names in the copy.
 */
function Status({ children, tone }: { children: string; tone: "live" | "soon" }) {
  return (
    <span
      className={
        tone === "live"
          ? "inline-flex rounded-full bg-mint px-3 py-1 text-[0.75rem] font-semibold text-green-deep"
          : "inline-flex rounded-full border border-rule px-3 py-1 text-[0.75rem] font-semibold text-ink-700"
      }
    >
      {children}
    </span>
  );
}

export function Invest() {
  return (
    <Band id="invest" tone="paper">
      <div className="max-w-[40rem]">
        <Eyebrow>Make it earn</Eyebrow>
        <h2 className="display-section mt-5 max-w-[20ch] font-display text-balance">
          Put your money to work, <span className="accent">still in WhatsApp</span>.
        </h2>
        <p className="mt-5 max-w-[46ch] text-[1rem] leading-relaxed text-ink-700">
          Ask in your own words. You always see the exact numbers first, and you approve anything that moves money yourself.
        </p>
      </div>

      <div className="mt-12 grid gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] lg:gap-8">
        <article className="overflow-hidden rounded-[1.75rem] border border-rule bg-mint-soft p-6 shadow-soft sm:p-9">
          <Status tone="live">Demo · live</Status>
          <h3 className="display-small mt-4 max-w-[18ch] font-display text-balance">Borrow against your tokens to buy T-bills.</h3>
          <p className="mt-3 max-w-[44ch] text-[1rem] leading-relaxed text-ink-700">
            Keep your tokens and still earn. Lock them, borrow naira against them, and buy a Nigerian T-bill. When it matures your tokens come back and you keep the profit. Pick 91, 182 or 364 days.
          </p>
          <p className="mt-5 inline-flex max-w-full rounded-full border border-green/25 bg-paper-pure px-4 py-2.5 font-mono text-[0.875rem] text-ink">
            borrow against 5 XLM to buy tbills
          </p>
          <Surface className="mx-auto mt-8 h-[35rem] w-full max-w-[22rem]">
            <Thread script={tbillScript} fadeTop />
          </Surface>
          <p className="mt-4 text-[0.8125rem] leading-relaxed text-ink-700">
            You sign in your own wallet; 3rike never sees your keys. If the price of what you locked falls too far the position can be closed early, and you would lose the interest and a 5% fee, never everything you locked.
          </p>
        </article>

        <div className="flex flex-col gap-6 lg:gap-8">
          <article className="rounded-[1.75rem] border border-rule bg-paper-pure p-6 shadow-soft sm:p-9">
            <Status tone="live">AI assistant</Status>
            <h3 className="display-small mt-4 max-w-[18ch] font-display text-balance">Ask why, before you buy.</h3>
            <p className="mt-3 max-w-[44ch] text-[1rem] leading-relaxed text-ink-700">
              Ask things like <em>why is Nvidia up?</em> and get a plain answer built from current prices and news, with the sources named.
            </p>
            <ul className="mt-5 space-y-2.5 text-[0.9375rem] leading-relaxed text-ink-700">
              <li>It explains and suggests. It never trades; you confirm every order yourself.</li>
              <li>It sees the stocks, never your balance or your details.</li>
              <li>General information, not financial advice.</li>
            </ul>
          </article>

          <article className="rounded-[1.75rem] border border-dashed border-rule bg-paper p-6 sm:p-9">
            <Status tone="soon">Coming soon</Status>
            <h3 className="display-small mt-4 max-w-[18ch] font-display text-balance">Invest in stocks.</h3>
            <p className="mt-3 max-w-[44ch] text-[1rem] leading-relaxed text-ink-700">
              Buy shares of companies you know, once or on a schedule, with the cost shown before you say yes. Coming soon.
            </p>
          </article>
        </div>
      </div>
    </Band>
  );
}
