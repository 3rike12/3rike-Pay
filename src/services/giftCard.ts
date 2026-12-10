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

  <!-- the company's logo (or its ticker) in a medallion, with a gift bow on top -->
  <circle cx="540" cy="440" r="168" fill="${GOLD}"/>
  <circle cx="540" cy="440" r="154" fill="#ffffff"/>
  ${
    g.logo
      ? `<clipPath id="medal"><circle cx="540" cy="440" r="154"/></clipPath>
  <image href="${esc(g.logo)}" x="400" y="300" width="280" height="280" preserveAspectRatio="xMidYMid meet" clip-path="url(#medal)"/>`
      : `<text x="540" y="${g.ticker.length > 4 ? 462 : 478}" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="${g.ticker.length > 4 ? 66 : 92}" fill="${BG}">${esc(g.ticker)}</text>`
  }
  <g transform="translate(540 272)">
    <path d="M0 0 C -60 -88, -150 -64, -92 -6 C -60 20, -20 12, 0 0 Z" fill="${GOLD}"/>
    <path d="M0 0 C 60 -88, 150 -64, 92 -6 C 60 20, 20 12, 0 0 Z" fill="${GOLD}"/>
    <circle cx="0" cy="-2" r="22" fill="#e6b93a"/>
  </g>

  <text x="540" y="720" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="40" letter-spacing="8" fill="${GOLD}">YOU'VE BEEN GIFTED</text>
  <text x="540" y="838" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="124" fill="${CREAM}">${esc(shares)}</text>
  <text x="540" y="914" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="${companySize}" fill="${CREAM}">${esc(company)}</text>

  <rect x="${540 - 22 - g.ticker.length * 17}" y="946" width="${44 + g.ticker.length * 34}" height="64" rx="32" fill="${PANEL}" stroke="${OLIVE}" stroke-width="3"/>
  <text x="540" y="992" text-anchor="middle" font-family="Liberation Sans" font-weight="700" font-size="38" fill="${OLIVE}">${esc(g.ticker)}</text>

  <text x="540" y="1110" text-anchor="middle" font-family="Liberation Sans" font-size="46" fill="${CREAM}">${esc(from)}</text>
  <text x="540" y="1240" text-anchor="middle" font-family="Liberation Sans" font-size="32" fill="${MUTED}">Send "my stocks" to see it on 3riKE</text>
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
