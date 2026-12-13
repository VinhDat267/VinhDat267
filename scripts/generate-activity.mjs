#!/usr/bin/env node
/**
 * Generates dark (soot-pale-lime) and light (white-link-blue) GitHub activity
 * data-picture SVGs directly from live GitHub GraphQL data.
 * Zero external dependencies — Node.js 20+.
 */
import fs from "node:fs";
import path from "node:path";

const USERNAME = process.env.GITHUB_USERNAME || "VinhDat267";
const TOKEN = process.env.GITHUB_TOKEN;

if (!TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const QUERY = `
query($login: String!) {
  user(login: $login) {
    contributionsCollection {
      contributionCalendar {
        totalContributions
        weeks {
          firstDay
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
    repositories(first: 100, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
      nodes {
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges {
            size
            node { name }
          }
        }
      }
    }
  }
}
`;

const CODE_LANGS = new Set([
  "TypeScript",
  "Python",
  "JavaScript",
  "Java",
  "Go",
  "Rust",
  "C#",
  "C++",
  "C",
  "Kotlin",
  "Swift",
  "SQL",
  "PLpgSQL",
  "PowerShell",
  "Shell",
]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtShortDate(iso) {
  const [, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}

function fmtFullDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

function fmtNum(n) {
  return n.toLocaleString("en-US");
}

function escapeXml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function computeStreaks(days) {
  let longest = 0;
  let run = 0;
  let longestEnd = "";
  for (const d of days) {
    if (d.contributionCount > 0) {
      run += 1;
      if (run > longest) {
        longest = run;
        longestEnd = d.date;
      }
    } else {
      run = 0;
    }
  }
  // Current streak (allowing today to still have 0 if day isn't over)
  let current = 0;
  let idx = days.length - 1;
  if (idx >= 0 && days[idx].contributionCount === 0) idx -= 1;
  while (idx >= 0 && days[idx].contributionCount > 0) {
    current += 1;
    idx -= 1;
  }
  return { longest, current, longestEnd };
}

/**
 * Monotone cubic Hermite interpolation (Fritsch-Carlson) so peaks never overshoot
 * and zero baselines stay flat.
 */
function buildMonotonePath(pts) {
  const n = pts.length;
  if (n < 2) return "";
  const dx = [];
  const dy = [];
  const slopes = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1].x - pts[i].x;
    dy[i] = pts[i + 1].y - pts[i].y;
    slopes[i] = dy[i] / dx[i];
  }
  const m = new Array(n).fill(0);
  m[0] = slopes[0];
  m[n - 1] = slopes[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      m[i] = 0;
    } else {
      m[i] = (slopes[i - 1] + slopes[i]) / 2;
    }
  }
  for (let i = 0; i < n - 1; i++) {
    if (slopes[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / slopes[i];
      const b = m[i + 1] / slopes[i];
      const h = Math.hypot(a, b);
      if (h > 3) {
        const t = 3 / h;
        m[i] = t * a * slopes[i];
        m[i + 1] = t * b * slopes[i];
      }
    }
  }
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const seg = dx[i] / 3;
    const cp1x = pts[i].x + seg;
    const cp1y = pts[i].y + m[i] * seg;
    const cp2x = pts[i + 1].x - seg;
    const cp2y = pts[i + 1].y - m[i + 1] * seg;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${pts[i + 1].x.toFixed(1)} ${pts[i + 1].y.toFixed(1)}`;
  }
  return d;
}

function renderSvg(theme, data) {
  const isDark = theme === "dark";
  const pal = isDark
    ? {
        bg: "#0f0f0f",
        surface: "#181a18",
        cardBg: "#1e211c",
        ink: "#ffffff",
        muted: "#9a9e98",
        faint: "#6c706a",
        accent: "#dafa9c",
        barQuiet: "#ffffff",
        barQuietOp: "0.18",
        bandOp: "0.025",
        gridOp: "0.08",
        axisOp: "0.24",
        borderOp: "0.11",
        shadow: "#000000",
        shadowOp: "0.52",
        gradTopOp: "0.24",
      }
    : {
        bg: "#ffffff",
        surface: "#f5f5f3",
        cardBg: "#ffffff",
        ink: "#111111",
        muted: "#585d66",
        faint: "#868b94",
        accent: "#0a3bd1",
        barQuiet: "#111111",
        barQuietOp: "0.16",
        bandOp: "0.025",
        gridOp: "0.08",
        axisOp: "0.26",
        borderOp: "0.12",
        shadow: "#141c28",
        shadowOp: "0.16",
        gradTopOp: "0.18",
      };

  const { total, weeks, peak, streaks, langs, startDate, endDate } = data;
  // Use last 52 complete/recent weeks
  const series = weeks.slice(-52);
  const maxVal = Math.max(40, Math.ceil((peak.count * 1.15) / 50) * 50);

  // Plot geometry (left 70% of 1200px canvas)
  const plotLeft = 82;
  const plotRight = 834;
  const plotTop = 166;
  const plotBottom = 314;
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  const pts = series.map((w, i) => {
    const x = plotLeft + (i / (series.length - 1)) * plotW;
    const y = plotBottom - (w.count / maxVal) * plotH;
    return { x, y, ...w, i };
  });

  const linePath = buildMonotonePath(pts);
  const areaPath = `${linePath} L ${plotRight.toFixed(1)} ${plotBottom} L ${plotLeft.toFixed(1)} ${plotBottom} Z`;

  // Peak point in series
  const peakPt = pts.reduce((best, p) => (p.count > best.count ? p : best), pts[0]);
  const endPt = pts[pts.length - 1];

  // Position peak callout cleanly away from rising stroke with a crisp 1-bend leader
  const calloutW = 158;
  const calloutH = 42;
  const preferLeft = peakPt.x > plotLeft + plotW * 0.45;
  const calloutX = preferLeft
    ? Math.max(plotLeft + 6, peakPt.x - calloutW - 54)
    : Math.min(plotRight - calloutW - 6, peakPt.x + 54);
  const calloutY = Math.max(plotTop - 10, Math.min(plotBottom - calloutH - 36, peakPt.y - 20));
  const leaderStartX = preferLeft ? calloutX + calloutW : calloutX;
  const leaderY = calloutY + 21;
  const elbowX = preferLeft ? peakPt.x - 16 : peakPt.x + 16;

  // Alternating month bands & axis labels
  const monthLabels = [];
  let lastMonth = -1;
  pts.forEach((p) => {
    const m = Number(p.firstDay.split("-")[1]) - 1;
    if (m !== lastMonth) {
      monthLabels.push({ x: p.x, label: MONTHS[m] });
      lastMonth = m;
    }
  });
  // Thin labels if too close on first/last edge
  const visibleMonths = monthLabels.filter((m, idx) => {
    if (idx === 0 && monthLabels[1] && monthLabels[1].x - m.x < 38) return false;
    return m.x <= plotRight - 14;
  });

  // Grid ticks (3 clean steps)
  const midVal = Math.round(maxVal / 2);
  const gridTicks = [
    { val: maxVal, y: plotTop },
    { val: midVal, y: plotTop + plotH / 2 },
    { val: 0, y: plotBottom },
  ];

  // Right-hand language bars (direct-labelled, truthful 0..100% scale, no legend)
  const langX = 906;
  const langRight = 1144;
  const langBarW = langRight - langX;
  const langRows = langs
    .map((l, idx) => {
      const y = 190 + idx * 30;
      const barW = Math.max(4, (l.pct / 100) * langBarW);
      const isTop = idx === 0;
      return `
      <g>
        <text x="${langX}" y="${y}" fill="${isTop ? pal.ink : pal.muted}" font-size="12" font-weight="${isTop ? "600" : "400"}" class="sans">${escapeXml(l.name)}</text>
        <text x="${langRight}" y="${y}" text-anchor="end" fill="${isTop ? pal.accent : pal.faint}" font-size="11.5" font-weight="${isTop ? "650" : "400"}" class="mono num">${l.pct.toFixed(1)}%</text>
        <rect x="${langX}" y="${y + 7}" width="${langBarW}" height="5" rx="2.5" fill="${pal.ink}" fill-opacity="0.06" />
        <rect x="${langX}" y="${y + 7}" width="${barW.toFixed(1)}" height="5" rx="2.5" fill="${isTop ? pal.accent : pal.barQuiet}" fill-opacity="${isTop ? "1" : pal.barQuietOp}" />
      </g>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 370" width="1200" height="370" role="img" aria-label="${fmtNum(total)} GitHub contributions from ${fmtShortDate(startDate)} to ${fmtShortDate(endDate)}, peak week ${peak.count} contributions">
  <defs>
    <linearGradient id="dp-area-${theme}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.accent}" stop-opacity="${pal.gradTopOp}" />
      <stop offset="100%" stop-color="${pal.accent}" stop-opacity="0" />
    </linearGradient>
    <filter id="dp-callout-${theme}" x="-15%" y="-20%" width="130%" height="160%">
      <feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="${pal.shadow}" flood-opacity="${pal.shadowOp}" />
    </filter>
    <style>
      .sans { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
      .mono { font-family: 'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
      .num { font-variant-numeric: tabular-nums; }
    </style>
  </defs>

  <!-- Ground -->
  <rect x="1" y="1" width="1198" height="368" rx="14" fill="${pal.bg}" stroke="${pal.ink}" stroke-opacity="${pal.borderOp}" stroke-width="1.2" />

  <!-- 1. Headline finding (54px vs 11px axis = ~5:1 scale contrast) -->
  <text x="56" y="42" fill="${pal.faint}" font-size="12.5" class="sans">GitHub activity · ${escapeXml(fmtFullDate(startDate))} to ${escapeXml(fmtFullDate(endDate))}</text>
  <text x="54" y="102" fill="${pal.ink}" font-size="54" font-weight="650" letter-spacing="-2.2" class="sans num">${escapeXml(fmtNum(total))}<tspan fill="${pal.muted}" font-size="20" font-weight="400" letter-spacing="-0.2" dx="14">contributions across the last 52 weeks</tspan></text>
  <text x="56" y="130" fill="${pal.muted}" font-size="13.5" class="sans num">Peak week: ${peak.count} (${escapeXml(fmtShortDate(peak.firstDay))})  ·  Longest run: ${streaks.longest} days  ·  Current run: ${streaks.current} days</text>

  <!-- Subtle column divider between trace and language scale -->
  <line x1="874" y1="158" x2="874" y2="338" stroke="${pal.ink}" stroke-opacity="${pal.gridOp}" stroke-width="1" />

  <!-- 2. Quiet gridlines at 8% + axis ticks -->
  ${gridTicks
    .map(
      (g) => `
  <line x1="${plotLeft}" y1="${g.y}" x2="${plotRight}" y2="${g.y}" stroke="${pal.ink}" stroke-opacity="${g.val === 0 ? pal.axisOp : pal.gridOp}" stroke-width="1" />
  <text x="${plotLeft - 12}" y="${g.y + 4}" text-anchor="end" fill="${pal.faint}" font-size="11" class="mono num">${g.val}</text>`
    )
    .join("")}

  <!-- Month labels -->
  ${visibleMonths
    .map((m) => `<text x="${m.x.toFixed(1)}" y="${plotBottom + 22}" fill="${pal.faint}" font-size="11" class="mono">${m.label}</text>`)
    .join("\n  ")}

  <!-- 3. Emphasised weekly trace (3px accent line + fading area fill) -->
  <path d="${areaPath}" fill="url(#dp-area-${theme})" />
  <path d="${linePath}" fill="none" stroke="${pal.accent}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" />

  <!-- Peak week marker & annotated callout with 1-bend leader -->
  <line x1="${peakPt.x.toFixed(1)}" y1="${peakPt.y.toFixed(1)}" x2="${peakPt.x.toFixed(1)}" y2="${plotBottom}" stroke="${pal.ink}" stroke-opacity="0.22" stroke-width="1" stroke-dasharray="2 3" />
  <path d="M ${leaderStartX.toFixed(1)} ${leaderY.toFixed(1)} L ${elbowX.toFixed(1)} ${leaderY.toFixed(1)} L ${peakPt.x.toFixed(1)} ${peakPt.y.toFixed(1)}" fill="none" stroke="${pal.accent}" stroke-opacity="0.72" stroke-width="1" />
  <circle cx="${peakPt.x.toFixed(1)}" cy="${peakPt.y.toFixed(1)}" r="4.5" fill="${pal.accent}" stroke="${pal.bg}" stroke-width="2" />

  <g filter="url(#dp-callout-${theme})">
    <rect x="${calloutX.toFixed(1)}" y="${calloutY.toFixed(1)}" width="${calloutW}" height="${calloutH}" rx="7" fill="${pal.cardBg}" stroke="${pal.ink}" stroke-opacity="0.14" stroke-width="1" />
    <text x="${(calloutX + 12).toFixed(1)}" y="${(calloutY + 18).toFixed(1)}" fill="${pal.ink}" font-size="11.5" font-weight="600" class="sans num">Peak: ${peak.count} commits</text>
    <text x="${(calloutX + 12).toFixed(1)}" y="${(calloutY + 33).toFixed(1)}" fill="${pal.muted}" font-size="11" class="sans">Week of ${escapeXml(fmtShortDate(peak.firstDay))}</text>
  </g>

  <!-- Latest week emphasised endpoint (largest mark) -->
  <circle cx="${endPt.x.toFixed(1)}" cy="${endPt.y.toFixed(1)}" r="10" fill="${pal.accent}" fill-opacity="0.18" />
  <circle cx="${endPt.x.toFixed(1)}" cy="${endPt.y.toFixed(1)}" r="4.5" fill="${pal.accent}" stroke="${pal.bg}" stroke-width="2" />
  <text x="${(endPt.x + 11).toFixed(1)}" y="${(endPt.y + 4).toFixed(1)}" fill="${pal.accent}" font-size="11.5" font-weight="650" class="mono num">${endPt.count}</text>

  <!-- 4. Right panel: Direct-labelled programming languages from zero -->
  <text x="${langX}" y="164" fill="${pal.faint}" font-size="11.5" class="sans">Code by public repo size</text>
  ${langRows}
</svg>
`;
}

async function main() {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "VinhDat267-profile-generator",
    },
    body: JSON.stringify({ query: QUERY, variables: { login: USERNAME } }),
  });

  if (!res.ok) {
    throw new Error(`GitHub GraphQL error: ${res.status} ${await res.text()}`);
  }
  const json = await res.json();
  if (json.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
  }

  const cal = json.data.user.contributionsCollection.contributionCalendar;
  const allDays = cal.weeks.flatMap((w) => w.contributionDays);
  const weeks = cal.weeks.map((w) => ({
    firstDay: w.firstDay,
    count: w.contributionDays.reduce((s, d) => s + d.contributionCount, 0),
  }));
  const peak = weeks.reduce((best, w) => (w.count > best.count ? w : best), weeks[0]);
  const streaks = computeStreaks(allDays);

  const langTotals = new Map();
  for (const repo of json.data.user.repositories.nodes) {
    for (const edge of repo.languages.edges) {
      const name = edge.node.name;
      if (!CODE_LANGS.has(name)) continue;
      langTotals.set(name, (langTotals.get(name) || 0) + edge.size);
    }
  }
  const sortedLangs = [...langTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const totalBytes = sortedLangs.reduce((s, [, v]) => s + v, 0) || 1;
  const langs = sortedLangs.map(([name, bytes]) => ({
    name,
    bytes,
    pct: (bytes / totalBytes) * 100,
  }));

  const payload = {
    total: cal.totalContributions,
    weeks,
    peak,
    streaks,
    langs,
    startDate: allDays[0]?.date || "",
    endDate: allDays[allDays.length - 1]?.date || "",
  };

  const outDir = path.resolve("assets");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "activity-dark.svg"), renderSvg("dark", payload), "utf8");
  fs.writeFileSync(path.join(outDir, "activity-light.svg"), renderSvg("light", payload), "utf8");
  console.log(`Generated assets/activity-dark.svg and assets/activity-light.svg (${payload.total} contributions, peak ${peak.count})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
