import { readFileSync } from "node:fs";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";

// ============================================
// The picture sent with a stock gift: 3riKE's colours and logo, who it is from (or "someone", when they chose to stay
// anonymous), what it is and how much. Drawn here from a template, so nothing about anyone leaves the server.
// ============================================

export interface GiftCardInput {
  /** Who it is from. Null when the sender chose to stay anonymous. */
  from: string | null;
  /** "2" or "0.5": the shares, already formatted. */
  shares: string;
  ticker: string;
  company: string;
  /** The company's or token's logo as a data: URI (see loadLogo). Absent: the ticker is drawn in its place. */
  logo?: string | null;
}

const MAX_LOGO_BYTES = 1_000_000;
const LOGO_TYPES = ["image/png", "image/jpeg", "image/svg+xml", "image/webp"];

/** Fetch a logo for the card. https only, small, an image: anything else is null and the card shows the ticker. */
export async function loadLogo(url: string | null | undefined, fetcher: typeof fetch = fetch): Promise<string | null> {
  if (!url || !/^https:\/\//i.test(url)) return null;
  try {
    const res = await fetcher(url, { signal: AbortSignal.timeout(5000), redirect: "follow" });
    const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!res.ok || !LOGO_TYPES.includes(type)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_LOGO_BYTES) return null;
    return `data:${type};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

const ASSETS = path.join(process.cwd(), "assets");
const BG = "#0b0b0a";
const PANEL = "#161614";
const CREAM = "#edebe4";
const MUTED = "#a5a39b";
const OLIVE = "#829e04"; // the logo's own green
const GOLD = "#ffd65c";

let logoUri: string | null = null;
const logo = () => (logoUri ??= `data:image/png;base64,${readFileSync(path.join(ASSETS, "3rike-logo.png")).toString("base64")}`);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function giftCardSvg(g: GiftCardInput): string {
  const company = clip(g.company.trim() || g.ticker, 30);
  const companySize = company.length > 24 ? 44 : company.length > 18 ? 52 : 60;
  const name = g.from ? clip(g.from.trim(), 24) : "Someone who thinks of you";
  const nameSize = name.length > 20 ? 46 : 58;
  const word = g.shares === "1" ? "share" : "shares";
  const bigSize = g.shares.length > 6 ? 110 : g.shares.length > 4 ? 140 : 168;
  const pillW = 52 + g.ticker.length * 30;
  // Fixed confetti: the same card every time for the same gift.
  const confetti = [
    [140, 330, 14, GOLD, 25], [940, 300, 12, OLIVE, -20], [210, 560, 10, OLIVE, 40], [900, 590, 16, GOLD, 15],
    [110, 760, 12, GOLD, -35], [970, 800, 10, OLIVE, 30], [300, 250, 9, OLIVE, 10], [790, 240, 11, GOLD, -15],
    [170, 1000, 11, OLIVE, 20], [930, 1020, 13, GOLD, -30], [70, 520, 8, OLIVE, 0], [1010, 470, 9, GOLD, 0],
  ]
    .map(([x, y, r, c, rot]) => `<rect x="${x}" y="${y}" width="${r}" height="${Number(r) * 2.2}" rx="3" fill="${c}" opacity="0.85" transform="rotate(${rot} ${x} ${y})"/>`)
    .join("\n  ");
  const medal = g.logo
    ? `<clipPath id="medal"><circle cx="540" cy="545" r="168"/></clipPath>
  <image href="${esc(g.logo)}" x="392" y="397" width="296" height="296" preserveAspectRatio="xMidYMid meet" clip-path="url(#medal)"/>`
    : // The same look for every stock: its ticker, and a rising line (what a stock is), so no company logo is needed.
      `<text x="540" y="${g.ticker.length > 4 ? 548 : 556}" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="${g.ticker.length > 4 ? 78 : g.ticker.length > 3 ? 94 : 112}" letter-spacing="3" fill="${CREAM}">${esc(g.ticker)}</text>
  <path d="M446 650 L486 628 L512 640 L556 600 L584 614 L638 568" fill="none" stroke="url(#gold)" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="638" cy="568" r="11" fill="${GOLD}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350" viewBox="0 0 1080 1350">
  <defs>
    <radialGradient id="core" cx="0.5" cy="0.35" r="0.8"><stop offset="0" stop-color="#26300a"/><stop offset="1" stop-color="#0b0b0a"/></radialGradient>
    <radialGradient id="glow" cx="0.5" cy="0.4" r="0.7"><stop offset="0" stop-color="#3a4708"/><stop offset="0.55" stop-color="#14160a"/><stop offset="1" stop-color="${BG}"/></radialGradient>
    <linearGradient id="gold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffe58a"/><stop offset="1" stop-color="#d9a21f"/></linearGradient>
    <linearGradient id="ribbon" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${OLIVE}"/><stop offset="1" stop-color="#5f7503"/></linearGradient>
  </defs>
  <rect width="1080" height="1350" fill="url(#glow)"/>
  <circle cx="540" cy="545" r="330" fill="none" stroke="${GOLD}" stroke-opacity="0.10" stroke-width="2"/>
  <circle cx="540" cy="545" r="270" fill="none" stroke="${GOLD}" stroke-opacity="0.16" stroke-width="2"/>
  ${confetti}
  <rect x="42" y="42" width="996" height="1266" rx="52" fill="none" stroke="url(#gold)" stroke-width="3" stroke-opacity="0.7"/>

  <image href="${logo()}" x="370" y="78" width="340" height="100"/>

  <!-- ribbon banner -->
  <g transform="translate(540 236)">
    <path d="M-250 -34 H250 L222 0 L250 34 H-250 L-222 0 Z" fill="url(#ribbon)"/>
    <text x="0" y="14" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="38" letter-spacing="7" fill="${CREAM}">A GIFT FOR YOU</text>
  </g>

  <!-- the company's logo (or its ticker) in a medallion, with a gift bow on top -->
  <circle cx="540" cy="545" r="196" fill="url(#gold)"/>
  <circle cx="540" cy="545" r="180" fill="${BG}"/>
  <circle cx="540" cy="545" r="168" fill="${g.logo ? "#ffffff" : "url(#core)"}"/>
  ${medal}
  <g transform="translate(540 362)">
    <path d="M0 0 C -64 -96, -164 -70, -100 -6 C -66 22, -22 14, 0 0 Z" fill="url(#gold)"/>
    <path d="M0 0 C 64 -96, 164 -70, 100 -6 C 66 22, 22 14, 0 0 Z" fill="url(#gold)"/>
    <path d="M-8 8 L-52 78 L-18 62 Z" fill="#d9a21f"/>
    <path d="M8 8 L52 78 L18 62 Z" fill="#d9a21f"/>
    <circle cx="0" cy="-2" r="24" fill="#e6b93a"/>
  </g>

  <text x="540" y="905" text-anchor="middle" font-family="Liberation Sans" font-weight="700" fill="${CREAM}"><tspan font-size="${bigSize}">${esc(g.shares)}</tspan><tspan font-size="64" fill="${GOLD}" dx="18">${word}</tspan></text>
  <text x="540" y="982" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="${companySize}" fill="${CREAM}">${esc(company)}</text>
  <rect x="${540 - pillW / 2}" y="1010" width="${pillW}" height="62" rx="31" fill="${PANEL}" stroke="${OLIVE}" stroke-width="3"/>
  <text x="540" y="1053" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="36" fill="${OLIVE}">${esc(g.ticker)}</text>

  <line x1="200" y1="1130" x2="440" y2="1130" stroke="${OLIVE}" stroke-opacity="0.5" stroke-width="2"/>
  <circle cx="540" cy="1130" r="7" fill="${GOLD}"/>
  <line x1="640" y1="1130" x2="880" y2="1130" stroke="${OLIVE}" stroke-opacity="0.5" stroke-width="2"/>

  <text x="540" y="1184" text-anchor="middle" font-family="Liberation Sans" font-size="30" letter-spacing="6" fill="${MUTED}">FROM</text>
  <text x="540" y="1244" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="${nameSize}" fill="${CREAM}">${esc(name)}</text>
  <text x="540" y="1280" text-anchor="middle" font-family="Liberation Sans" font-size="26" fill="${MUTED}">Send "my gift" on WhatsApp to claim it</text>
</svg>`;
}

/** The card as a PNG, ready to upload to WhatsApp. */
export function renderGiftCard(g: GiftCardInput): Buffer {
  try {
    return draw(g);
  } catch (error) {
    // A logo the renderer cannot read must not stop the gift card: draw it with the ticker instead.
    if (g.logo) return draw({ ...g, logo: null });
    throw error;
  }
}

function draw(g: GiftCardInput): Buffer {
  const resvg = new Resvg(giftCardSvg(g), {
    font: {
      fontFiles: [path.join(ASSETS, "fonts", "LiberationSans-Bold.ttf"), path.join(ASSETS, "fonts", "LiberationSans-Regular.ttf")],
      loadSystemFonts: false,
      defaultFontFamily: "Liberation Sans",
    },
  });
  return Buffer.from(resvg.render().asPng());
}
