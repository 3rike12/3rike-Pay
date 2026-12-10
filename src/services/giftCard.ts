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
  const companySize = company.length > 22 ? 46 : 58;
  const from = g.from ? `From ${clip(g.from.trim(), 26)}` : "From someone who thinks of you";
  const shares = `${g.shares} ${g.shares === "1" ? "share" : "shares"}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350" viewBox="0 0 1080 1350">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#14160a"/><stop offset="1" stop-color="${BG}"/></linearGradient>
  </defs>
  <rect width="1080" height="1350" fill="url(#bg)"/>
  <circle cx="1010" cy="140" r="260" fill="${OLIVE}" opacity="0.10"/>
  <circle cx="60" cy="1230" r="300" fill="${OLIVE}" opacity="0.08"/>
  <rect x="48" y="48" width="984" height="1254" rx="44" fill="none" stroke="${OLIVE}" stroke-opacity="0.55" stroke-width="3"/>

  <image href="${logo()}" x="330" y="110" width="420" height="124"/>

  <g transform="translate(540 440)">
    <rect x="-140" y="-40" width="280" height="190" rx="14" fill="${OLIVE}"/>
    <rect x="-160" y="-92" width="320" height="64" rx="14" fill="${OLIVE}"/>
    <rect x="-24" y="-92" width="48" height="242" fill="${GOLD}"/>
    <path d="M0 -92 C -70 -170, -150 -120, -60 -92 Z" fill="${GOLD}"/>
    <path d="M0 -92 C 70 -170, 150 -120, 60 -92 Z" fill="${GOLD}"/>
  </g>

  <text x="540" y="690" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="40" letter-spacing="8" fill="${GOLD}">YOU'VE BEEN GIFTED</text>
  <text x="540" y="810" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="124" fill="${CREAM}">${esc(shares)}</text>
  <text x="540" y="890" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="${companySize}" fill="${CREAM}">${esc(company)}</text>

  <rect x="${540 - 22 - g.ticker.length * 17}" y="925" width="${44 + g.ticker.length * 34}" height="64" rx="32" fill="${PANEL}" stroke="${OLIVE}" stroke-width="3"/>
  <text x="540" y="971" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="38" fill="${OLIVE}">${esc(g.ticker)}</text>

  <text x="540" y="1110" text-anchor="middle" font-family="Liberation Sans" font-size="46" fill="${CREAM}">${esc(from)}</text>
  <text x="540" y="1240" text-anchor="middle" font-family="Liberation Sans" font-size="32" fill="${MUTED}">Send "my stocks" to see it on 3riKE</text>
</svg>`;
}

/** The card as a PNG, ready to upload to WhatsApp. */
export function renderGiftCard(g: GiftCardInput): Buffer {
  const resvg = new Resvg(giftCardSvg(g), {
    font: {
      fontFiles: [path.join(ASSETS, "fonts", "LiberationSans-Bold.ttf"), path.join(ASSETS, "fonts", "LiberationSans-Regular.ttf")],
      loadSystemFonts: false,
      defaultFontFamily: "Liberation Sans",
    },
  });
  return Buffer.from(resvg.render().asPng());
}
