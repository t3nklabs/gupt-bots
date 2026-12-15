// Shared flat-black SVG card primitives: one background color (#000), no
// gradients. Bots compose these into chat cards; every glyph is drawn with
// shapes/paths so nothing depends on an emoji or symbol font.

export const CARD_BG = "#000000";
export const INK = "#f8fafc";
export const SUB = "#94a3b8";
export const MUT = "#64748b";
export const FAINT = "#475569";
export const UP = "#22c55e";
export const DOWN = "#ef4444";

export function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const f1 = (n) => Number(n).toFixed(1);

/** Small upsell-label text, e.g. CURRENT PRICE / 24H RANGE. */
export function eyebrow(x, y, text, { color = MUT, size = 13, anchor = "start", spacing = 3 } = {}) {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" font-size="${size}" font-weight="700" letter-spacing="${spacing}" fill="${color}">${escapeXml(text)}</text>`;
}

/** Neutral LIVE pill (green dot = connectivity, not price direction). */
export function livePill(x, y, w = 108, h = 34) {
  return (
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="rgba(255,255,255,0.05)" stroke="rgba(255,255,255,0.09)"/>` +
    `<circle cx="${x + 20}" cy="${y + h / 2}" r="9" fill="rgba(34,197,94,0.18)"/>` +
    `<circle cx="${x + 20}" cy="${y + h / 2}" r="4" fill="${UP}"/>` +
    `<text x="${x + w / 2 + 10}" y="${y + h / 2 + 5}" text-anchor="middle" font-size="13" font-weight="700" letter-spacing="2.5" fill="#cbd5e1">LIVE</text>`
  );
}

const COIN_COLORS = {
  BTC: ["#f7931a", "#ffffff"],
  ETH: ["#627eea", "#ffffff"],
  SOL: ["#9945ff", "#ffffff"],
  DOGE: ["#c2a633", "#ffffff"],
  XRP: ["#e2e8f0", "#0f172a"],
  ADA: ["#0033ad", "#ffffff"],
  BNB: ["#f0b90b", "#0f172a"],
};

/** Brand-colored squircle avatar. BTC gets a hand-drawn ₿ (B + two strokes). */
export function coinAvatar(symbol, x, y, size = 64) {
  const sym = String(symbol || "?").toUpperCase();
  const [bg, fg] = COIN_COLORS[sym] || ["#38bdf8", "#0b1220"];
  const cx = x + size / 2;
  const cy = y + size / 2;
  let glyph;
  if (sym === "BTC") {
    const fs = Math.round(size * 0.58);
    const strokes = [-0.13, 0.15]
      .map(
        (dx) =>
          `<line x1="${f1(cx + dx * fs)}" y1="${f1(cy - fs * 0.42)}" x2="${f1(cx + dx * fs)}" y2="${f1(cy + fs * 0.42)}" stroke="${fg}" stroke-width="${f1(fs * 0.1)}"/>`,
      )
      .join("");
    glyph =
      `<text x="${cx}" y="${f1(cy + fs * 0.36)}" text-anchor="middle" font-size="${fs}" font-weight="800" fill="${fg}">B</text>` + strokes;
  } else {
    const fs = Math.round(size * 0.56);
    glyph = `<text x="${cx}" y="${f1(cy + fs * 0.36)}" text-anchor="middle" font-size="${fs}" font-weight="800" fill="${fg}">${escapeXml(sym[0] || "?")}</text>`;
  }
  return (
    `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${Math.round(size * 0.28)}" fill="${bg}"/>` +
    `<rect x="${x + 1}" y="${y + 1}" width="${size - 2}" height="${size - 2}" rx="${Math.round(size * 0.26)}" fill="none" stroke="rgba(255,255,255,0.22)"/>` +
    glyph
  );
}

/**
 * Direction pill with a drawn triangle (no ▲/▼ font dependency).
 * up: true/false, or null for a neutral pill. Returns { svg, width }.
 */
export function changePill(x, y, label, up, { fs = 18, h = 40 } = {}) {
  const text = String(label ?? "");
  const w = Math.round(34 + text.length * fs * 0.62 + 22);
  if (up === null) {
    return {
      width: w,
      svg:
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.14)"/>` +
        `<text x="${x + 22}" y="${y + h / 2 + fs * 0.36}" font-size="${fs}" font-weight="700" fill="${SUB}">${escapeXml(text)}</text>`,
    };
  }
  const col = up ? "#4ade80" : "#f87171";
  const fill = up ? "rgba(34,197,94,0.13)" : "rgba(239,68,68,0.13)";
  const stroke = up ? "rgba(34,197,94,0.45)" : "rgba(239,68,68,0.45)";
  const cy = y + h / 2;
  const tri = up
    ? `<path d="M ${x + 24} ${cy - 8} L ${x + 33} ${cy + 6.4} L ${x + 15} ${cy + 6.4} Z" fill="${col}"/>`
    : `<path d="M ${x + 24} ${cy + 8} L ${x + 33} ${cy - 6.4} L ${x + 15} ${cy - 6.4} Z" fill="${col}"/>`;
  return {
    width: w,
    svg:
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${fill}" stroke="${stroke}"/>` +
      tri +
      `<text x="${x + 38}" y="${y + h / 2 + fs * 0.36}" font-size="${fs}" font-weight="700" fill="${col}">${escapeXml(text)}</text>`,
  };
}

/**
 * 24h range bar: track, accent fill up to the current price, tick marks and a
 * marker dot. pct is 0..1 (0.5 when the range or price is unusable).
 */
export function rangeBar({ x, y, w, price, high, low, up, barH = 10, markerR = 11 }) {
  const accent = up ? UP : DOWN;
  const p = Number(price);
  const hi = Number(high);
  const lo = Number(low);
  const hasRange = Number.isFinite(hi) && Number.isFinite(lo) && hi > lo;
  const hasPrice = Number.isFinite(p);
  let pct = 0.5;
  if (hasRange && hasPrice) pct = Math.min(1, Math.max(0, (p - lo) / (hi - lo)));
  const mx = x + pct * w;
  const cy = y + barH / 2;
  let svg = `<rect x="${x}" y="${y}" width="${w}" height="${barH}" rx="${barH / 2}" fill="rgba(255,255,255,0.09)"/>`;
  if (pct * w > 4) {
    svg += `<rect x="${x}" y="${y}" width="${Math.round(pct * w)}" height="${barH}" rx="${barH / 2}" fill="${accent}"/>`;
    // square off the fill's right cap so it ends at the marker, not beyond
    svg += `<rect x="${f1(Math.max(x, mx - barH / 2))}" y="${y}" width="${barH / 2}" height="${barH}" fill="${accent}"/>`;
  }
  for (const t of [0.25, 0.5, 0.75]) {
    svg += `<line x1="${f1(x + t * w)}" y1="${y + barH + 5}" x2="${f1(x + t * w)}" y2="${y + barH + 11}" stroke="rgba(255,255,255,0.18)" stroke-width="2"/>`;
  }
  svg +=
    `<circle cx="${Math.round(mx)}" cy="${f1(cy)}" r="${markerR + 8}" fill="${accent}" opacity="0.18"/>` +
    `<circle cx="${Math.round(mx)}" cy="${f1(cy)}" r="${markerR}" fill="${accent}" stroke="${CARD_BG}" stroke-width="4"/>` +
    `<circle cx="${Math.round(mx)}" cy="${f1(cy)}" r="3.5" fill="#ffffff"/>`;
  return { svg, pct, hasRange, hasPrice };
}

/** Tiered USD price: 2dp at $1+, 4dp below, trimmed 8dp for tiny coins. */
export function formatPrice(num) {
  if (num === null || num === undefined || Number.isNaN(Number(num))) return "N/A";
  const val = Number(num);
  if (val >= 1) return "$" + val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (val >= 0.01) return "$" + val.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  return "$" + val.toFixed(8).replace(/0+$/, "0");
}

/** USD price always at 2dp (Bitcoin Buddy cards and captions). */
export function formatPriceFixed(num) {
  if (num === null || num === undefined || Number.isNaN(Number(num))) return "N/A";
  return "$" + Number(num).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Font size for a hero price so long labels stay on the card. */
export function heroPriceSize(label, base = 70) {
  const n = String(label ?? "").length;
  if (n <= 10) return base;
  if (n <= 13) return Math.round(base * 0.86);
  return Math.round(base * 0.68);
}

// ─── Weather glyphs (absolute coordinates, single-fill shapes) ─────────────

function cloudShape(cx, cy, s, fill = "#dce6f2") {
  return (
    `<circle cx="${f1(cx - 26 * s)}" cy="${f1(cy + 4 * s)}" r="${f1(17 * s)}" fill="${fill}"/>` +
    `<circle cx="${f1(cx + 2 * s)}" cy="${f1(cy - 14 * s)}" r="${f1(25 * s)}" fill="${fill}"/>` +
    `<circle cx="${f1(cx + 30 * s)}" cy="${f1(cy + 5 * s)}" r="${f1(15 * s)}" fill="${fill}"/>` +
    `<rect x="${f1(cx - 43 * s)}" y="${f1(cy + 4 * s)}" width="${f1(86 * s)}" height="${f1(18 * s)}" rx="${f1(9 * s)}" fill="${fill}"/>`
  );
}

function sunShape(cx, cy, r) {
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    const a = (i * Math.PI) / 4;
    out +=
      `<line x1="${f1(cx + Math.cos(a) * (r + 6))}" y1="${f1(cy + Math.sin(a) * (r + 6))}" ` +
      `x2="${f1(cx + Math.cos(a) * (r + 16))}" y2="${f1(cy + Math.sin(a) * (r + 16))}" ` +
      `stroke="#fbbf24" stroke-width="5" stroke-linecap="round"/>`;
  }
  out +=
    `<circle cx="${cx}" cy="${cy}" r="${f1(r)}" fill="#fbbf24"/>` +
    `<circle cx="${f1(cx - r * 0.3)}" cy="${f1(cy - r * 0.3)}" r="${f1(r * 0.35)}" fill="rgba(255,255,255,0.35)"/>`;
  return out;
}

function moonShape(cx, cy, r) {
  const x = cx + r * 0.62;
  return (
    `<path d="M ${f1(x)} ${f1(cy - r * 0.85)} A ${f1(r)} ${f1(r)} 0 1 0 ${f1(x)} ${f1(cy + r * 0.85)} ` +
    `A ${f1(r * 0.78)} ${f1(r * 0.78)} 0 1 1 ${f1(x)} ${f1(cy - r * 0.85)} Z" fill="#e2e8f0"/>`
  );
}

function sparkle(cx, cy, s, opacity = 0.9) {
  return (
    `<path d="M ${f1(cx)} ${f1(cy - 8 * s)} L ${f1(cx + 2.2 * s)} ${f1(cy - 2.2 * s)} L ${f1(cx + 8 * s)} ${f1(cy)} ` +
    `L ${f1(cx + 2.2 * s)} ${f1(cy + 2.2 * s)} L ${f1(cx)} ${f1(cy + 8 * s)} L ${f1(cx - 2.2 * s)} ${f1(cy + 2.2 * s)} ` +
    `L ${f1(cx - 8 * s)} ${f1(cy)} L ${f1(cx - 2.2 * s)} ${f1(cy - 2.2 * s)} Z" fill="#e2e8f0" opacity="${opacity}"/>`
  );
}

/** Teardrop droplet, drawn in a local box so path data stays small. */
export function droplet(cx, cy, s = 1, color = "#38bdf8") {
  return (
    `<g transform="translate(${f1(cx)},${f1(cy)}) scale(${f1(s)}) rotate(12)">` +
    `<path d="M 0 -11 C 5.5 -3 8 2 8 6.5 A 8 8 0 1 1 -8 6.5 C -8 2 -5.5 -3 0 -11 Z" fill="${color}"/></g>`
  );
}

export function windIcon(x, y) {
  return (
    `<g stroke="#7dd3fc" stroke-width="3" stroke-linecap="round" fill="none">` +
    `<path d="M ${x - 13} ${y - 6} H ${x + 6} a 6.5 6.5 0 1 0 -6.5 -6.5"/>` +
    `<path d="M ${x - 16} ${y + 2} H ${x + 11} a 7.5 7.5 0 1 1 -7.5 -7.5"/>` +
    `<path d="M ${x - 10} ${y + 10} H ${x + 4}"/></g>`
  );
}

export function clockIcon(x, y) {
  return (
    `<circle cx="${x}" cy="${y}" r="11" fill="none" stroke="#7dd3fc" stroke-width="3"/>` +
    `<path d="M ${x} ${y - 6} V ${y} L ${x + 5} ${y + 3}" stroke="#7dd3fc" stroke-width="3" stroke-linecap="round" fill="none"/>`
  );
}

export function pinIcon(x, y) {
  return (
    `<path d="M ${x} ${y + 10} C ${x - 8} ${y + 1} ${x - 9} ${y - 3} ${x - 9} ${y - 6} A 9 9 0 1 1 ${x + 9} ${y - 6} C ${x + 9} ${y - 3} ${x + 8} ${y + 1} ${x} ${y + 10} Z" fill="#38bdf8"/>` +
    `<circle cx="${x}" cy="${y - 6}" r="3.2" fill="${CARD_BG}"/>`
  );
}

/**
 * Condition glyph at (cx, cy). kind: sun | moon | partly | cloud | fog |
 * drizzle | rain | snow | storm. `night` swaps the partly-sun for a crescent.
 */
export function weatherIcon(kind, cx, cy, s = 1, { night = false } = {}) {
  switch (kind) {
    case "sun":
      return sunShape(cx, cy, 26 * s);
    case "moon":
      return moonShape(cx, cy, 28 * s) + sparkle(cx + 34 * s, cy - 30 * s, 0.8 * s) + sparkle(cx + 40 * s, cy + 14 * s, 0.55 * s, 0.6);
    case "partly":
      return night
        ? moonShape(cx - 20 * s, cy - 20 * s, 17 * s) + cloudShape(cx + 8 * s, cy + 10 * s, 1.05 * s)
        : sunShape(cx - 24 * s, cy - 24 * s, 16 * s) + cloudShape(cx + 10 * s, cy + 12 * s, 1.05 * s);
    case "fog": {
      let bars = "";
      [[86, 1], [68, 0.82], [50, 0.64]].forEach(([w, op], i) => {
        bars += `<rect x="${f1(cx - (w * s) / 2)}" y="${f1(cy + 26 * s + i * 13 * s)}" width="${f1(w * s)}" height="${f1(5 * s)}" rx="${f1(2.5 * s)}" fill="#94a3b8" opacity="${op}"/>`;
      });
      return cloudShape(cx, cy - 8 * s, 1.2 * s) + bars;
    }
    case "drizzle": {
      let drops = "";
      for (const dx of [-26, 0, 26]) {
        drops += `<line x1="${f1(cx + dx * s)}" y1="${f1(cy + 24 * s)}" x2="${f1(cx + (dx - 4) * s)}" y2="${f1(cy + 38 * s)}" stroke="#7dd3fc" stroke-width="${f1(4.5 * s)}" stroke-linecap="round"/>`;
      }
      return cloudShape(cx, cy - 4 * s, 1.2 * s) + drops;
    }
    case "rain": {
      let drops = "";
      for (const dx of [-30, -10, 10, 30]) drops += droplet(cx + dx * s, cy + 34 * s, 0.95 * s);
      return cloudShape(cx, cy - 6 * s, 1.2 * s) + drops;
    }
    case "snow": {
      let flakes = "";
      for (const dx of [-28, 0, 28]) {
        const x = cx + dx * s;
        const y = cy + 34 * s;
        const r = 7 * s;
        for (const deg of [90, 30, 150]) {
          const a = (deg * Math.PI) / 180;
          flakes += `<line x1="${f1(x - Math.cos(a) * r)}" y1="${f1(y - Math.sin(a) * r)}" x2="${f1(x + Math.cos(a) * r)}" y2="${f1(y + Math.sin(a) * r)}" stroke="#e2e8f0" stroke-width="${f1(3 * s)}" stroke-linecap="round"/>`;
        }
      }
      return cloudShape(cx, cy - 6 * s, 1.2 * s) + flakes;
    }
    case "storm": {
      const bolt =
        `<path d="M ${f1(cx + 6 * s)} ${f1(cy + 14 * s)} L ${f1(cx - 14 * s)} ${f1(cy + 38 * s)} L ${f1(cx - 1 * s)} ${f1(cy + 38 * s)} ` +
        `L ${f1(cx - 7 * s)} ${f1(cy + 60 * s)} L ${f1(cx + 19 * s)} ${f1(cy + 34 * s)} L ${f1(cx + 6 * s)} ${f1(cy + 34 * s)} Z" fill="#fbbf24"/>`;
      return cloudShape(cx, cy - 8 * s, 1.2 * s) + bolt;
    }
    default:
      return cloudShape(cx, cy, 1.25 * s);
  }
}
