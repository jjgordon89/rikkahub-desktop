import { isAuthorized, authCookie } from "./_lib";

export const onRequest: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const token = url.searchParams.get("token");
  const secret = context.env.AUTH_TOKEN;

  // On first entry with ?token=: issue an HttpOnly cookie and 302 to the token-free URL
  // so the token leaves the address bar, bookmarks, and access logs immediately;
  // subsequent /api/stats requests authenticate via cookie without secrets in the URL.
  if (secret && token === secret) {
    url.searchParams.delete("token");
    return new Response(null, {
      status: 302,
      headers: {
        Location: url.pathname + url.search,
        "Set-Cookie": authCookie(secret),
      },
    });
  }
  if (!isAuthorized(context, url)) {
    return new Response("Unauthorized", { status: 401, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  // Generate a one-time nonce per response: CSP allows only inline scripts with this nonce
  // plus SRI-verified jsdelivr, blocking tampered CDNs and injected scripts. Styles retain
  // unsafe-inline due to inline style= attributes (much lower risk than scripts).
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const csp = [
    "default-src 'self'",
    "script-src 'nonce-" + nonce + "' https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
  return new Response(dashboardHtml.replace(/__NONCE__/g, nonce), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
};

const dashboardHtml = `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RikkaHub Analytics Dashboard</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&family=Noto+Sans+SC:wght@400;500;600;700&display=swap" rel="stylesheet">
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js" integrity="sha384-vsrfeLOOY6KuIYKDlmVH5UiBmgIdB1oEf7p01YgWHuqmOHfZr374+odEv96n9tNC" crossorigin="anonymous"><\/script>
<style>
  :root {
    --bg: #08080c;
    --bg-grad: radial-gradient(ellipse 80% 50% at 50% -10%, rgba(99,102,241,0.08), transparent 70%);
    --surface: rgba(255,255,255,0.025);
    --surface-hover: rgba(255,255,255,0.045);
    --border: rgba(255,255,255,0.06);
    --border-strong: rgba(255,255,255,0.1);
    --text: #fafafa;
    --text-muted: #a1a1aa;
    --text-dim: #71717a;
    --indigo: #818cf8; --indigo-dim: rgba(129,140,248,0.15);
    --emerald: #34d399; --emerald-dim: rgba(52,211,153,0.15);
    --amber: #fbbf24; --amber-dim: rgba(251,191,36,0.15);
    --rose: #fb7185; --rose-dim: rgba(251,113,133,0.15);
    --sky: #38bdf8; --sky-dim: rgba(56,189,248,0.15);
    --violet: #a78bfa; --violet-dim: rgba(167,139,250,0.15);
    --pink: #f472b6; --pink-dim: rgba(244,114,182,0.15);
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { background: var(--bg); color: var(--text); font-family: 'Inter','Noto Sans SC',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; font-feature-settings: 'cv11','ss01','ss03'; -webkit-font-smoothing: antialiased; min-height: 100vh; }
  body::before { content:''; position:fixed; inset:0; background: var(--bg-grad); pointer-events:none; z-index:0; }
  .container { max-width: 1360px; margin: 0 auto; padding: 32px 32px 64px; position: relative; z-index: 1; }

  /* Header */
  .header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 18px; gap: 16px; flex-wrap: wrap; }
  .brand { display: flex; align-items: center; gap: 12px; }
  .brand-mark { width: 36px; height: 36px; border-radius: 10px; overflow: hidden; box-shadow: 0 8px 24px -8px rgba(129,140,248,0.4), 0 0 0 1px rgba(255,255,255,0.06); background: #1a1a28; display: flex; align-items: center; justify-content: center; }
  .brand-mark img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .brand-text { display: flex; flex-direction: column; line-height: 1.15; }
  .brand-name { font-size: 17px; font-weight: 700; letter-spacing: -0.02em; }
  .brand-sub { font-size: 12px; color: var(--text-dim); font-weight: 500; }
  .toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .updated { font-size: 12px; color: var(--text-dim); display: flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; font-family: 'JetBrains Mono',monospace; }
  .live-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--emerald); box-shadow: 0 0 8px var(--emerald); animation: pulse 2s ease-in-out infinite; }
  @keyframes pulse { 0%,100%{opacity:0.6;} 50%{opacity:1;} }
  .icon-btn { background: var(--surface); border: 1px solid var(--border); color: var(--text-muted); width: 34px; height: 34px; border-radius: 8px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; transition: all 0.15s ease; }
  .icon-btn:hover { color: var(--text); border-color: var(--border-strong); }
  .icon-btn svg { width: 15px; height: 15px; stroke-width: 2.2; }
  .icon-btn.spinning svg { animation: spin 0.7s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Range + custom */
  .range { display: inline-flex; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 3px; }
  .range button { background: transparent; border: 0; color: var(--text-muted); font-family: inherit; font-size: 12px; font-weight: 500; padding: 6px 12px; border-radius: 6px; cursor: pointer; transition: all 0.15s ease; }
  .range button:hover { color: var(--text); }
  .range button.active { background: var(--surface-hover); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.2); }
  .custom-range { display: none; align-items: center; gap: 6px; }
  .custom-range.on { display: inline-flex; }
  .custom-range input[type=date] { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 6px 10px; font-family: inherit; font-size: 12px; color-scheme: dark; }

  /* Filter bar */
  .filterbar { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; padding: 12px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; margin-bottom: 16px; }
  .filter-group { display: flex; align-items: center; gap: 8px; }
  .filter-label { font-size: 11px; font-weight: 600; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.04em; }
  .seg { display: inline-flex; background: rgba(255,255,255,0.03); border: 1px solid var(--border); border-radius: 7px; padding: 2px; gap: 1px; }
  .seg button { background: transparent; border: 0; color: var(--text-muted); font-family: inherit; font-size: 12px; font-weight: 500; padding: 5px 11px; border-radius: 5px; cursor: pointer; transition: all 0.15s ease; white-space: nowrap; }
  .seg button:hover { color: var(--text); }
  .seg button.active { background: var(--indigo-dim); color: var(--indigo); }
  .filterbar select { background: rgba(255,255,255,0.03); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 6px 28px 6px 11px; font-family: inherit; font-size: 12px; cursor: pointer; appearance: none; -webkit-appearance: none; color-scheme: dark; background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2371717a' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>"); background-repeat: no-repeat; background-position: right 9px center; }
  .filterbar select option { background: #1a1a28; color: var(--text); }
  .filter-summary { margin-left: auto; font-size: 11.5px; color: var(--text-dim); font-family: 'JetBrains Mono',monospace; max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* Section nav */
  .section-nav { display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 22px; }
  .section-nav button { background: transparent; border: 0; color: var(--text-dim); font-family: inherit; font-size: 13.5px; font-weight: 600; padding: 10px 16px; cursor: pointer; position: relative; transition: color 0.15s ease; }
  .section-nav button:hover { color: var(--text-muted); }
  .section-nav button.active { color: var(--text); }
  .section-nav button.active::after { content: ''; position: absolute; left: 12px; right: 12px; bottom: -1px; height: 2px; background: var(--indigo); border-radius: 2px; }
  .section { display: none; }
  .section.on { display: block; }

  /* KPI cards */
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 14px; }
  .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; position: relative; overflow: hidden; transition: all 0.2s ease; }
  .kpi:hover { background: var(--surface-hover); border-color: var(--border-strong); }
  .kpi-top { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 10px; }
  .kpi-label { font-size: 11.5px; font-weight: 600; color: var(--text-dim); letter-spacing: 0.03em; text-transform: uppercase; display: flex; align-items: center; gap: 5px; }
  .info { display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; border-radius: 50%; border: 1px solid var(--border-strong); color: var(--text-dim); font-size: 9px; cursor: help; font-weight: 700; font-family: serif; }
  .kpi-value { font-size: 30px; font-weight: 700; letter-spacing: -0.025em; line-height: 1.05; font-variant-numeric: tabular-nums; }
  .kpi-spark { position: absolute; right: 16px; bottom: 14px; opacity: 0.85; }
  .kpi-foot { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 12px; color: var(--text-dim); }
  .delta { display: inline-flex; align-items: center; gap: 2px; padding: 2px 6px; border-radius: 4px; font-weight: 600; font-variant-numeric: tabular-nums; font-family: 'JetBrains Mono',monospace; font-size: 11px; }
  .delta.up { background: var(--emerald-dim); color: var(--emerald); }
  .delta.down { background: var(--rose-dim); color: var(--rose); }
  .delta.flat { background: rgba(255,255,255,0.05); color: var(--text-dim); }

  /* Mini cards */
  .minis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 14px; }
  .mini { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 13px 15px; }
  .mini-label { font-size: 11px; color: var(--text-dim); font-weight: 500; margin-bottom: 5px; display: flex; align-items: center; gap: 5px; }
  .mini-value { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; line-height: 1.1; }
  .mini-sub { font-size: 11px; color: var(--text-dim); margin-top: 3px; font-family: 'JetBrains Mono',monospace; }
  .badge-tag { font-size: 9px; padding: 1px 5px; border-radius: 3px; background: rgba(255,255,255,0.06); color: var(--text-dim); font-weight: 600; }

  /* Chart cards */
  .grid { display: grid; gap: 12px; margin-bottom: 12px; }
  .grid.two { grid-template-columns: 1fr 1fr; }
  .grid.three { grid-template-columns: repeat(3, 1fr); }
  .grid.full { grid-template-columns: 1fr; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 20px 22px; transition: all 0.2s ease; }
  .card:hover { border-color: var(--border-strong); }
  .card-head { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 14px; gap: 12px; flex-wrap: wrap; }
  .card-title { display: flex; flex-direction: column; gap: 2px; }
  .card-title h3 { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
  .card-title .desc { font-size: 12px; color: var(--text-dim); font-weight: 400; }
  .card-legend { display: flex; gap: 14px; font-size: 12px; flex-wrap: wrap; }
  .card-legend .item { display: flex; align-items: center; gap: 6px; color: var(--text-muted); cursor: pointer; user-select: none; transition: opacity 0.15s ease; }
  .card-legend .item:hover { color: var(--text); }
  .card-legend .item.off { opacity: 0.35; filter: grayscale(1); text-decoration: line-through; }
  .card-legend .dot { width: 8px; height: 8px; border-radius: 50%; }
  .card-actions { display: flex; gap: 6px; align-items: center; }
  .toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--text-muted); cursor: pointer; user-select: none; }
  .toggle input { accent-color: var(--indigo); }
  .csv-btn { background: rgba(255,255,255,0.04); border: 1px solid var(--border); color: var(--text-muted); font-family: inherit; font-size: 11px; font-weight: 500; padding: 5px 10px; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; transition: all 0.15s ease; }
  .csv-btn:hover { color: var(--text); border-color: var(--border-strong); }
  .csv-btn svg { width: 12px; height: 12px; stroke-width: 2.2; }
  .chart-wrap { position: relative; height: 280px; }
  .chart-wrap.tall { height: 320px; }
  .chart-wrap.short { height: 220px; }
  .chart-wrap canvas { width: 100% !important; height: 100% !important; }

  /* Tabs */
  .tabs { display: inline-flex; background: rgba(255,255,255,0.03); border: 1px solid var(--border); border-radius: 8px; padding: 3px; gap: 2px; }
  .tabs button { background: transparent; border: 0; color: var(--text-muted); font-family: inherit; font-size: 12px; font-weight: 500; padding: 6px 14px; border-radius: 6px; cursor: pointer; transition: all 0.15s ease; }
  .tabs button:hover { color: var(--text); }
  .tabs button.active { background: var(--surface-hover); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.2); }

  /* Tables */
  .rtable { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12px; font-variant-numeric: tabular-nums; }
  .rtable thead th { padding: 9px 10px; text-align: center; color: var(--text-dim); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; border-bottom: 1px solid var(--border); }
  .rtable thead th:first-child { text-align: left; }
  .rtable tbody td { padding: 9px 10px; text-align: center; color: var(--text-muted); border-bottom: 1px solid var(--border); }
  .rtable tbody tr:last-child td { border-bottom: 0; }
  .rtable tbody td:first-child { text-align: left; color: var(--text); font-family: 'JetBrains Mono',monospace; font-size: 11.5px; font-weight: 500; }
  .rtable tbody td:nth-child(2) { color: var(--text); font-weight: 600; font-family: 'JetBrains Mono',monospace; }
  .ret-cell { display: inline-flex; align-items: center; justify-content: center; min-width: 48px; padding: 3px 7px; border-radius: 5px; font-family: 'JetBrains Mono',monospace; font-weight: 600; font-size: 11px; }

  .users-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12.5px; }
  .users-table thead th { padding: 10px 14px; text-align: left; color: var(--text-dim); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; border-bottom: 1px solid var(--border); }
  .users-table thead th.num { text-align: right; }
  .users-table thead th.sortable { cursor: pointer; user-select: none; white-space: nowrap; }
  .users-table thead th.sortable:hover { color: var(--text); }
  .users-table thead th.sorted { color: var(--indigo); }
  .users-table tbody td { padding: 10px 14px; color: var(--text-muted); border-bottom: 1px solid var(--border); font-variant-numeric: tabular-nums; }
  .users-table tbody td.num { text-align: right; font-family: 'JetBrains Mono',monospace; color: var(--text); }
  .users-table tbody tr:last-child td { border-bottom: 0; }
  .users-table tbody tr { transition: background 0.15s ease; }
  .users-table tbody tr:hover { background: rgba(255,255,255,0.02); }
  .device-id { font-family: 'JetBrains Mono',monospace; font-size: 11.5px; color: var(--text); cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
  .device-id .copy-icon { width: 12px; height: 12px; color: var(--text-dim); opacity: 0; transition: opacity 0.15s ease; }
  .device-id:hover .copy-icon { opacity: 1; }
  .device-id.copied .copy-icon { opacity: 1; color: var(--emerald); }
  .os-tag { display: inline-block; font-size: 10.5px; padding: 2px 7px; border-radius: 4px; font-weight: 600; }
  .os-tag.win { background: var(--sky-dim); color: var(--sky); }
  .os-tag.mac { background: var(--violet-dim); color: var(--violet); }
  .os-tag.linux { background: var(--amber-dim); color: var(--amber); }
  .ver-tag { display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 4px; background: rgba(255,255,255,0.05); color: var(--text-muted); font-family: 'JetBrains Mono',monospace; }
  .search-input { background: rgba(255,255,255,0.03); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 6px 11px; font-family: 'JetBrains Mono',monospace; font-size: 12px; width: 200px; }

  .loading { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 120px 0; color: var(--text-dim); }
  .spinner { width: 28px; height: 28px; border: 2.5px solid var(--border); border-top-color: var(--indigo); border-radius: 50%; animation: spin 0.7s linear infinite; }
  .empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 50px 0; color: var(--text-dim); }
  .empty-icon { width: 36px; height: 36px; color: var(--text-dim); opacity: 0.5; }
  .empty-text { font-size: 13px; }
  .error { text-align: center; padding: 80px 0; color: var(--rose); font-size: 14px; }
  .fade-in { animation: fadeIn 0.4s ease-out backwards; }
  @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }

  @media (max-width: 1100px) { .kpis { grid-template-columns: repeat(2,1fr); } .minis { grid-template-columns: repeat(3,1fr); } .grid.three { grid-template-columns: 1fr; } }
  @media (max-width: 768px) { .container { padding: 24px 16px 48px; } .grid.two { grid-template-columns: 1fr; } .header { flex-direction: column; align-items: flex-start; } .kpi-value { font-size: 26px; } .minis { grid-template-columns: repeat(2,1fr); } }
  @media (max-width: 480px) { .kpis { grid-template-columns: 1fr; } .range button { padding: 5px 9px; font-size: 11px; } .section-nav button { padding: 10px 11px; font-size: 12.5px; } }
</style>
</head>
<body>
<div class="container">
  <div class="header fade-in">
    <div class="brand">
      <div class="brand-mark"><img src="/icon.png" alt="RikkaHub" onerror="this.style.display='none';this.parentElement.style.background='linear-gradient(135deg,#818cf8,#a78bfa)'"></div>
      <div class="brand-text">
        <div class="brand-name">RikkaHub Dashboard</div>
        <div class="brand-sub">Growth · Retention · Engagement Analytics</div>
      </div>
    </div>
    <div class="toolbar">
      <div class="updated"><span class="live-dot"></span><span id="updated">--:--</span></div>
      <button class="icon-btn" id="refresh-btn" title="Refresh"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg></button>
      <div class="range" id="range">
        <button data-d="7">7d</button>
        <button data-d="14">14d</button>
        <button data-d="30" class="active">30d</button>
        <button data-d="90">90d</button>
        <button data-d="180">180d</button>
        <button data-d="all">All</button>
        <button data-d="custom">Custom</button>
      </div>
      <div class="custom-range" id="custom-range">
        <input type="date" id="start-date"><span style="color:var(--text-dim)">→</span><input type="date" id="end-date">
        <button class="csv-btn" id="apply-custom">Apply</button>
      </div>
    </div>
  </div>

  <div class="filterbar fade-in">
    <div class="filter-group">
      <span class="filter-label">Segment</span>
      <div class="seg" id="seg-seg">
        <button data-seg="all" class="active">All</button>
        <button data-seg="new">New</button>
        <button data-seg="returning">Returning</button>
      </div>
    </div>
    <div class="filter-group">
      <span class="filter-label">OS</span>
      <div class="seg" id="os-seg">
        <button data-os="all" class="active">All</button>
        <button data-os="win">Windows</button>
        <button data-os="linux">Linux</button>
        <button data-os="mac">macOS</button>
      </div>
    </div>
    <div class="filter-group">
      <span class="filter-label">Version</span>
      <select id="ver-select"><option value="all">All versions</option></select>
    </div>
    <div class="filter-summary" id="filter-summary"></div>
  </div>

  <div class="section-nav">
    <button data-sec="overview" class="active">Overview</button>
    <button data-sec="retention">Retention</button>
    <button data-sec="users">Users</button>
    <button data-sec="platforms">Platforms</button>
    <button data-sec="quality">Features & Quality</button>
  </div>

  <div id="content">
    <div class="loading"><div class="spinner"></div><div>Loading data...</div></div>
  </div>
</div>

<script nonce="__NONCE__">
// Normally the token is stripped by the backend 302 and replaced with an HttpOnly cookie;
// kept here only as a fallback for direct links.
const TOKEN = new URL(location.href).searchParams.get('token');
const BASE  = location.origin;
const CSV_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

// ── State (persisted in URL hash) ──
let currentDays = 30, currentOs = 'all', currentVer = 'all', currentSegment = 'all';
let currentStart = null, currentEnd = null;
let activeSection = 'overview', activeRetTab = 'new';
let showMA = false;          // Overlay 7-day moving average on Overview DAU trend
let showCmp = false;         // Overlay previous equal-length period on Overview DAU trend
let allVersions = null;      // Cached version dropdown options
let lastData = null;         // Reused for CSV export
let retPages = { new: 0, week: 0, rolling: 0 };  // Pagination state per retention table
const RET_PS = 30;           // Rows per page in retention tables
let userSort = { key: 'last_date', dir: -1 };    // User table sort state
let userPage = 0;            // User table current page
let userQuery = '';          // User table search query
const USER_PS = 15;          // Rows per page in user table

const fmt = n => (n ?? 0).toLocaleString('en-US');
const fmtPct = n => (n != null ? n + '%' : '—');
// HTML escape: all dynamic values read from DB and interpolated into innerHTML
// (version/os/device_id) pass through this, providing defense-in-depth with ping-side
// allowlist validation against stored XSS.
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));

function readHash() {
  const h = new URLSearchParams(location.hash.replace(/^#/, ''));
  const d = h.get('d');
  currentStart = h.get('start') || null;
  currentEnd = h.get('end') || null;
  if (currentStart && currentEnd) currentDays = 'custom';
  else if (d === 'all') currentDays = 'all';
  else currentDays = parseInt(d || '30', 10);
  currentOs = h.get('os') || 'all';
  currentVer = h.get('v') || 'all';
  currentSegment = h.get('seg') || 'all';
  activeSection = h.get('s') || 'overview';
}
function writeHash() {
  const p = new URLSearchParams();
  if (currentDays === 'custom') { p.set('start', currentStart); p.set('end', currentEnd); }
  else p.set('d', String(currentDays));
  p.set('os', currentOs); p.set('v', currentVer); p.set('seg', currentSegment); p.set('s', activeSection);
  location.hash = p.toString();
}

async function fetchData() {
  const p = new URLSearchParams({ os: currentOs, version: currentVer, segment: currentSegment });
  if (TOKEN) p.set('token', TOKEN);   // Without token, same-origin fetch automatically sends auth cookie
  if (currentDays === 'custom' && currentStart && currentEnd) { p.set('start', currentStart); p.set('end', currentEnd); }
  else p.set('days', String(currentDays));
  const r = await fetch(BASE + '/api/stats?' + p.toString());
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// ── Shared utilities ──
function pctDelta(cur, prev) {
  if (prev == null || prev === 0) return '<span class="delta flat">—</span>';
  const v = (cur - prev) / prev * 100;
  const cls = v > 0.5 ? 'up' : (v < -0.5 ? 'down' : 'flat');
  const ar = v > 0.5 ? '↑' : (v < -0.5 ? '↓' : '·');
  return '<span class="delta ' + cls + '">' + ar + ' ' + Math.abs(v).toFixed(1) + '%</span>';
}
function sparkline(values, color) {
  if (!values || values.length < 2) return '';
  const w = 88, h = 26, max = Math.max.apply(null, values), min = Math.min.apply(null, values);
  const range = (max - min) || 1;
  const pts = values.map((v, i) => { const x = (i/(values.length-1))*w; const y = h - ((v-min)/range)*(h-2) - 1; return x.toFixed(1)+','+y.toFixed(1); }).join(' ');
  const last = pts.split(' '); const lp = last[last.length-1].split(',');
  return '<svg width="'+w+'" height="'+h+'" class="kpi-spark"><polyline points="'+pts+'" fill="none" stroke="'+(color||'#818cf8')+'" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/><circle cx="'+lp[0]+'" cy="'+lp[1]+'" r="2" fill="'+(color||'#818cf8')+'"/></svg>';
}
function movingAvg(arr, win) {
  const out = []; for (let i = 0; i < arr.length; i++) { const s = Math.max(0, i-win+1); const slice = arr.slice(s, i+1); out.push(slice.reduce((a,b)=>a+b,0)/slice.length); } return out;
}
function hexA(hex, a) { const h = (hex||'').replace('#',''); const r=parseInt(h.slice(0,2),16),g=parseInt(h.slice(2,4),16),b=parseInt(h.slice(4,6),16); return 'rgba('+r+','+g+','+b+','+a+')'; }
function mondayOf(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z'); const day = (d.getUTCDay()+6)%7; d.setUTCDate(d.getUTCDate()-day); return d.toISOString().slice(0,10);
}
function weeklyCohorts(daily) {
  // Immature (null) daily cohorts must be skipped and the denominator must only sum
  // non-null samples; otherwise null*size=0 mixed into the weighted sum divided by the full
  // week size would show immature D+14/D+30 as 0%, dragging down the entire week.
  const by = {};
  for (const c of daily) {
    const wk = mondayOf(c.date);
    if (!by[wk]) by[wk] = { week: wk, size: 0, sum: {}, wgt: {} };
    by[wk].size += (c.size||0);
    for (const o in c.retention) {
      const v = c.retention[o];
      if (v == null) continue;
      by[wk].sum[o] = (by[wk].sum[o]||0) + v*(c.size||0);
      by[wk].wgt[o] = (by[wk].wgt[o]||0) + (c.size||0);
    }
  }
  const out = [];
  for (const wk in by) {
    const w = by[wk]; const r = {};
    for (const o of [1,3,7,14,30]) r[o] = (w.wgt[o]||0) > 0 ? Math.round(w.sum[o]/w.wgt[o]) : null;
    out.push({ week: w.week, size: w.size, retention: r });
  }
  return out.sort((a,b) => a.week < b.week ? -1 : 1);
}
function retentionStyle(pct) {
  if (pct >= 60) return { bg: 'rgba(52,211,153,0.18)', color: '#6ee7b7' };
  if (pct >= 40) return { bg: 'rgba(52,211,153,0.12)', color: '#34d399' };
  if (pct >= 20) return { bg: 'rgba(251,191,36,0.14)', color: '#fbbf24' };
  if (pct > 0) return { bg: 'rgba(251,113,133,0.12)', color: '#fb7185' };
  return { bg: 'rgba(255,255,255,0.03)', color: '#71717a' };
}
function info(tip) { return ' <span class="info" title="' + tip + '">i</span>'; }
function emptyState(msg) { return '<div class="empty"><svg class="empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg><div class="empty-text">' + msg + '</div></div>'; }

function card(title, desc, legend, body, actions) {
  // Clickable legend: data-idx maps 1:1 to chart datasets indices (all cards with legends
  // keep legend order aligned with datasets order); clicking toggles visibility and rescales.
  const lh = legend ? '<div class="card-legend">' + legend.map((l,i) => '<div class="item legend-item" data-idx="'+i+'" title="Click to toggle series"><div class="dot" style="background:'+l.color+'"></div>'+l.label+'</div>').join('') + '</div>' : '';
  const ah = actions ? '<div class="card-actions">' + actions + '</div>' : '';
  let s = '<div class="card fade-in"><div class="card-head"><div class="card-title"><h3>'+title+'</h3>'+(desc?'<div class="desc">'+desc+'</div>':'')+'</div>'+ah+lh+'</div>';
  s += body + '</div>';
  return s;
}

// ── Render: Overview ──
function renderOverview(d) {
  const t = d.trends || [];
  const today = t[t.length-1] || {};
  const ar = d.avgRetention || {};
  const churn = d.churn || {};

  // Period net new = sum of new devices in range (old logic aligned growth array indices
  // with trends, which drifted on zero-new days; trends is now zero-filled by date).
  const netAdd = t.reduce((s,x)=>s+(x.new_users||0),0);

  let html = '<div class="section' + (activeSection==='overview'?' on':'') + '" id="sec-overview">';

  // KPI cards: today snapshot + sparkline + 7-day avg WoW.
  // Avoid "vs yesterday": today is incomplete and DAU has natural weekday cycles, so
  // day-over-day is too noisy; last 7d avg vs prior 7d avg reflects real momentum.
  const dauArr = t.map(x=>x.dau);
  const newArr = t.map(x=>x.new_users);
  const avgOf = a => a.length ? a.reduce((x,y)=>x+(y||0),0)/a.length : null;
  const dauCur7 = avgOf(dauArr.slice(-7)), dauPrev7 = t.length>=14 ? avgOf(dauArr.slice(-14,-7)) : null;
  const newCur7 = avgOf(newArr.slice(-7)), newPrev7 = t.length>=14 ? avgOf(newArr.slice(-14,-7)) : null;
  // Anomaly alert: flag red when yesterday (last complete day) drops significantly below its
  // prior 7d avg. Uses yesterday instead of today to avoid false alarms from an incomplete day;
  // skips small bases (<5) to avoid noise.
  let dauWarn = '';
  if (t.length >= 9) {
    const yd = t[t.length-2].dau || 0;
    const baseArr = t.slice(-9, -2).map(x=>x.dau||0);
    const baseAvg = avgOf(baseArr);
    if (baseAvg != null && baseAvg >= 5 && yd < baseAvg * 0.6) {
      dauWarn = ' <span class="delta down" title="Yesterday DAU '+fmt(yd)+' vs prior 7d avg '+Math.round(baseAvg)+' (>40% drop). Check update rollout, service outage, or telemetry disruption.">⚠ Yesterday -'+Math.round((1-yd/baseAvg)*100)+'%</span>';
    }
  }
  html += '<div class="kpis">';
  html += kpi('Today DAU', fmt(today.dau), '7d avg WoW' + info('Big number is unique active devices on the latest day. Delta compares last 7d avg vs prior 7d avg to smooth daily and weekday variance.'), sparkline(dauArr,'#818cf8'), pctDelta(dauCur7, dauPrev7) + dauWarn);
  html += kpi('Today New', fmt(today.new_users), '7d avg WoW' + info('Big number is devices seen for the first time on the latest day. Same WoW definition as DAU.'), sparkline(newArr,'#f472b6'), pctDelta(newCur7, newPrev7));
  html += kpi('WAU / MAU', fmt(d.wau) + ' <span style="font-weight:400;color:var(--text-dim);font-size:18px"> / </span>' + fmt(d.mau), 'DAU/WAU ' + fmtPct(d.stickinessWau) + ' · DAU/MAU ' + fmtPct(d.stickinessMau) + info('WAU = unique devices in last 7d, MAU = last 30d; DAU/MAU is stickiness — higher means more frequent monthly return.'), '', '');
  const osVerFiltered = currentOs !== 'all' || currentVer !== 'all';
  const cumulativeSub = currentSegment !== 'all' ? 'Devices in selected segment'
    : osVerFiltered ? 'Filtered group · Period net +' + fmt(netAdd)
    : 'Period net +' + fmt(netAdd);
  html += kpi('Total Users', fmt(d.totalUsers), cumulativeSub + info('Total unique devices ever seen. Reflects the filtered subset when OS/version/segment filters are active.'), '', '');
  html += '</div>';

  // Secondary health metrics
  const depthTotal = (d.depth&&(d.depth.b0||0)+(d.depth.b1_5||0)+(d.depth.b6_20||0)+(d.depth.b20p||0)) || 0;
  const powerPct = depthTotal ? Math.round((d.depth.b20p||0)/depthTotal*100) : null;
  // Usage duration / failure rate (last 7d from qualityTrend; shows — if old clients do not report)
  const qt = (d.qualityTrend||[]).slice(-7);
  const durVals = qt.map(x=>x.avg_minutes).filter(v=>v!=null && v>0);
  const avgDur = durVals.length ? Math.round(durVals.reduce((a,b)=>a+b,0)/durVals.length) : null;
  const errSum = qt.reduce((s,x)=>s+(x.errs||0),0), msgSum = qt.reduce((s,x)=>s+(x.msgs||0),0);
  const errRate = (errSum+msgSum) > 0 && qt.some(x=>(x.errs||0)>0 || (x.msgs||0)>0) ? Math.round(errSum/(errSum+msgSum)*1000)/10 : null;
  html += '<div class="minis fade-in">';
  html += mini('D+1 Retention', ar.d1!=null?ar.d1+'%':'—', '<span class="badge-tag">D+1</span> Weighted new');
  html += mini('D+7 Retention', ar.d7!=null?ar.d7+'%':'—', '<span class="badge-tag">D+7</span> Weighted new');
  html += mini('D+30 Retention', ar.d30!=null?ar.d30+'%':'—', '<span class="badge-tag">D+30</span> Weighted new');
  html += mini('Churn Rate', churn.churnRate!=null?churn.churnRate+'%':'—', churn.churned!=null?('Churned 7d: '+churn.churned):'—');
  html += mini('Resurrected', fmt(churn.resurrected||0), 'Returned in last 7d');
  html += mini('Heavy Active Days', powerPct!=null?powerPct+'%':'—', '<span class="badge-tag">>20 msgs/day</span>');
  html += mini('Avg Daily Duration', avgDur!=null?(avgDur+' min'):'—', avgDur!=null?'Last 7d · active window':'Awaiting newer client');
  html += mini('Request Error Rate', errRate!=null?(errRate+'%'):'—', errRate!=null?('Last 7d errors: '+fmt(errSum)):'Awaiting newer client');
  html += '</div>';

  // DAU trend (optional 7d MA / previous period comparison)
  const hasPrev = (d.prevTrends||[]).length > 0;
  const maToggle = '<label class="toggle"><input type="checkbox" id="ma-toggle" '+(showMA?'checked':'')+'><span>7d MA</span></label>'
    + (hasPrev ? '<label class="toggle" style="margin-left:10px"><input type="checkbox" id="cmp-toggle" '+(showCmp?'checked':'')+'><span>Compare prior</span></label>' : '');
  html += '<div class="grid full">';
  html += card('DAU Trend', 'DAU and Effective DAU (sent >=1 message)'+info('Effective DAU = devices that sent at least 1 message that day, excluding launch-only sessions. Missing days plot as 0 so outages stand out. Compare prior overlays the previous equal-length window (dashed gray, day-aligned).'),
    [{label:'DAU',color:'#818cf8'},{label:'Effective DAU',color:'#34d399'}].concat(showMA?[{label:'7d MA',color:'#fbbf24'}]:[]).concat(showCmp&&hasPrev?[{label:'Prior DAU',color:'#71717a'}]:[]),
    '<div class="chart-wrap tall"><canvas id="dau-chart"></canvas></div>', maToggle);
  html += '</div>';

  // New vs Returning + Cumulative Growth
  html += '<div class="grid two">';
  html += card('New vs Returning', 'Daily active users split into new and returning'+info('Returning = active today and seen earlier; DAU = New + Returning.'),
    [{label:'New',color:'#f472b6'},{label:'Returning',color:'#38bdf8'}],
    '<div class="chart-wrap"><canvas id="split-chart"></canvas></div>');
  html += card('Cumulative User Growth', 'Cumulative devices by first-seen date' + info('Monotonically increasing curve; slope reflects acquisition pace.'),
    null, (d.growth&&d.growth.length)?'<div class="chart-wrap"><canvas id="growth-chart"></canvas></div>':emptyState('No data'));
  html += '</div>';

  // Growth Accounting: core growth health view
  const ga = d.growthAccounting || [];
  html += '<div class="grid full">';
  html += card('Growth Accounting (Weekly)', 'Weekly active = New + Resurrected + Retained, minus Churned' + info('Amplitude-style Growth Accounting: positive bars are users gained this week (New + Resurrected), negative bars are users active last week who did not return (Churned); yellow line is net change. Quick Ratio = (New + Resurrected) / Churned; >1 means net growth. Weeks with * are still in progress.'),
    [{label:'New',color:'#f472b6'},{label:'Resurrected',color:'#38bdf8'},{label:'Churned',color:'#fb7185'},{label:'Net Change',color:'#fbbf24'}],
    ga.length ? '<div class="chart-wrap"><canvas id="ga-chart"></canvas></div>' : emptyState('Insufficient data'));
  html += '</div>';

  // Stickiness trend + Day-of-week activity pattern
  const st = d.stickinessTrend || [];
  html += '<div class="grid two">';
  html += card('Stickiness Trend', 'DAU/MAU ratio (left axis) + DAU & MAU volume (right axis)' + info('Stickiness = daily DAU / rolling 30d MAU, showing whether return frequency is improving or declining. Paired with DAU and MAU on the right axis to distinguish numerator vs denominator drivers. Capped at 90d.'),
    [{label:'DAU/MAU',color:'#818cf8'},{label:'DAU',color:'#34d399'},{label:'MAU',color:'#fbbf24'}],
    st.length>=2 ? '<div class="chart-wrap"><canvas id="stick-chart"></canvas></div>' : emptyState('Insufficient data'));
  html += card('Day-of-Week Pattern', 'Average DAU by weekday in selected range' + info('Weekday vs weekend usage differences to guide release and ops cadence. Excludes today (incomplete); y-axis does not start at 0 to highlight weekday variance.'),
    null, t.length>=8 ? '<div class="chart-wrap"><canvas id="dow-chart"></canvas></div>' : emptyState('Need at least 7 complete days'));
  html += '</div>';

  // Avg messages per active user + Total daily messages
  html += '<div class="grid two">';
  html += card('Avg Messages / Active User', 'Daily total messages / Effective DAU' + info('Average messages sent per messaging user each day; measures engagement intensity more accurately than an all-user average.'),
    null, '<div class="chart-wrap"><canvas id="avg-chart"></canvas></div>');
  html += card('Daily Total Messages', 'Total messages across all active users',
    null, '<div class="chart-wrap"><canvas id="msg-chart"></canvas></div>');
  html += '</div>';

  html += '</div>';
  return html;
}

function kpi(label, value, sub, spark, delta) {
  let s = '<div class="kpi"><div class="kpi-top"><div class="kpi-label">'+label+'</div></div>';
  s += '<div class="kpi-value">'+value+'</div>';
  s += spark;
  s += '<div class="kpi-foot">'+(delta||'')+'<span>'+sub+'</span></div></div>';
  return s;
}
function mini(label, value, sub) { return '<div class="mini"><div class="mini-label">'+label+'</div><div class="mini-value">'+value+'</div><div class="mini-sub">'+(sub||'')+'</div></div>'; }

// ── Render: Retention ──
function renderRetention(d) {
  const ar = d.avgRetention || {};
  const newC = (d.retention && d.retention.cohorts) || [];
  const rollC = (d.rollingRetention && d.rollingRetention.cohorts) || [];
  let html = '<div class="section' + (activeSection==='retention'?' on':'') + '" id="sec-retention">';

  // Retention decay curve (weighted avg D1/D3/D7/D14/D30)
  const segNote = currentSegment !== 'all' ? ' · Segment filter does not affect retention (cohorts are inherently segmented)' : '';
  const curvePts = [[1,ar.d1],[3,ar.d3],[7,ar.d7],[14,ar.d14],[30,ar.d30]].filter(p=>p[1]!=null);
  // Retention curve only has 5 points; pair side-by-side with Avg Daily Duration so both
  // answer whether users stay and how deeply they engage.
  const qt = d.qualityTrend || [];
  const hasDur = qt.some(x=>x.avg_minutes!=null);
  html += '<div class="grid two">';
  html += card('Retention Decay Curve', 'Weighted average return rate of new-user cohorts at D+N' + segNote + info('Size-weighted average across all mature new-user cohorts; core metric for long-term stickiness.'),
    null, curvePts.length>=2 ? '<div class="chart-wrap short"><canvas id="ret-curve"></canvas></div>' : emptyState('Not enough mature cohorts'));
  html += card('Avg Daily Duration', 'Average daily online minutes for devices reporting heartbeats (heartbeats x 10 min)' + info('Client sends a heartbeat every 10 min; duration = heartbeats x 10. Coarse granularity but reliable trend; newer clients only. Rising duration alongside retention confirms deeper engagement.'),
    null, hasDur ? '<div class="chart-wrap short"><canvas id="dur-chart"></canvas></div>' : emptyState('Awaiting newer client telemetry'));
  html += '</div>';

  // Cohort tables (weekly + dual-view tabs)
  const weekly = weeklyCohorts(newC);
  const tabs = '<div class="tabs" id="ret-tabs">' +
    '<button data-tab="new" class="'+(activeRetTab==='new'?'active':'')+'">New Cohorts (Daily)</button>' +
    '<button data-tab="week" class="'+(activeRetTab==='week'?'active':'')+'">New Cohorts (Weekly)</button>' +
    '<button data-tab="rolling" class="'+(activeRetTab==='rolling'?'active':'')+'">All-User Rolling</button></div>';
  const body =
    '<div id="rt-new" style="margin-top:10px;display:'+(activeRetTab==='new'?'block':'none')+'"><div id="ret-table-new">'+cohortTablePage(newC,[1,3,7,14,30],'Date','new')+'</div></div>' +
    '<div id="rt-week" style="margin-top:10px;display:'+(activeRetTab==='week'?'block':'none')+'"><div id="ret-table-week">'+(weekly.length?cohortTablePage(weekly.map(w=>({date:w.week,size:w.size,retention:w.retention})),[1,3,7,14,30],'Week Start','week'):'<div class="empty"><div class="empty-text">Insufficient data</div></div>')+'</div></div>' +
    '<div id="rt-rolling" style="margin-top:10px;display:'+(activeRetTab==='rolling'?'block':'none')+'"><div id="ret-table-rolling">'+(rollC.length?cohortTablePage(rollC,[1,3,7,14,30],'Date','rolling'):'<div class="empty"><div class="empty-text">Insufficient recent data</div></div>')+'</div></div>' +
    '<div style="font-size:11px;color:var(--text-dim);margin-top:10px">All-User Rolling: cohort = all active devices on that day (not just new users), measuring existing-user stickiness. Because the base already consists of retained active users, rates are naturally higher than new-user cohorts.</div>';
  html += '<div class="grid full">';
  html += card('Retention Matrix', 'Return rate of each cohort at D+N', null, body, tabs);
  html += '</div>';

  // New-user first-week engagement quality: retention asks if they return, this asks how engaged they are
  const cq = d.cohortQuality || [];
  html += '<div class="grid full">';
  html += card('New-User First-Week Engagement', 'Avg messages per user in first 7 days by weekly new cohort' + info('Tracks whether newly acquired user quality is rising or falling: lower averages indicate weaker activation, higher averages indicate better acquisition or onboarding. Only includes mature weeks; unfiltered.'),
    null, cq.length ? '<div class="chart-wrap short"><canvas id="cq-chart"></canvas></div>' : emptyState('Not enough mature weekly cohorts'));
  html += '</div>';

  html += '</div>';
  return html;
}
function cohortTablePage(cohorts, offsets, firstHead, tabKey) {
  if (!cohorts.length) return '<div class="empty"><div class="empty-text">No data</div></div>';
  const totalPages = Math.max(1, Math.ceil(cohorts.length / RET_PS));
  const page = retPages[tabKey] || 0;
  const slice = cohorts.slice(page * RET_PS, page * RET_PS + RET_PS);
  const head = offsets.map(o => '<th>D+'+o+'</th>').join('');
  let t = '<table class="rtable"><thead><tr><th>'+firstHead+'</th><th>Size</th>'+head+'</tr></thead><tbody>';
  for (const c of slice) {
    t += '<tr><td>'+c.date+'</td><td>'+(c.size??0)+'</td>';
    for (const o of offsets) { const v = c.retention[o]; if (v==null) t += '<td><span class="ret-cell" style="background:rgba(255,255,255,0.02);color:var(--text-dim)">—</span></td>'; else { const s = retentionStyle(v); t += '<td><span class="ret-cell" style="background:'+s.bg+';color:'+s.color+'">'+v+'%</span></td>'; } }
    t += '</tr>';
  }
  t += '</tbody></table>';
  if (totalPages > 1) {
    t += '<div style="display:flex;align-items:center;justify-content:center;gap:12px;margin-top:10px;font-size:12px;color:var(--text-dim)">' +
      '<button class="csv-btn ret-pager" data-tab="'+tabKey+'" data-dir="-1"'+(page<=0?' disabled style="opacity:0.4"':'')+'>‹ Prev</button>' +
      '<span>Page '+(page+1)+' / '+totalPages+' · '+cohorts.length+' cohorts</span>' +
      '<button class="csv-btn ret-pager" data-tab="'+tabKey+'" data-dir="1"'+(page>=totalPages-1?' disabled style="opacity:0.4"':'')+'>Next ›</button>' +
    '</div>';
  }
  return t;
}
// Pagination: slice current tab cohorts from lastData and re-render target page (no refetch).
function retPager(tabKey, dir) {
  if (!lastData) return;
  let cohorts;
  if (tabKey === 'week') cohorts = weeklyCohorts(lastData.retention?.cohorts || []).map(w=>({date:w.week,size:w.size,retention:w.retention}));
  else if (tabKey === 'rolling') cohorts = lastData.rollingRetention?.cohorts || [];
  else cohorts = lastData.retention?.cohorts || [];
  const totalPages = Math.max(1, Math.ceil(cohorts.length / RET_PS));
  retPages[tabKey] = Math.max(0, Math.min(totalPages-1, (retPages[tabKey]||0) + dir));
  const wrap = document.getElementById('ret-table-' + tabKey);
  if (wrap) wrap.innerHTML = cohortTablePage(cohorts, [1,3,7,14,30], tabKey==='week'?'Week Start':'Date', tabKey);
}
// Delegate pagination clicks on document so re-renders stay wired; avoid inline onclick
// because quote escaping inside dashboardHtml template string would break the script.
document.addEventListener('click', e => { const b = e.target.closest('.ret-pager'); if (b && !b.disabled) retPager(b.dataset.tab, parseInt(b.dataset.dir)); });

// User table interactions also use event delegation (sort/page/copy re-render locally).
document.addEventListener('click', e => {
  // Legend click: find the Chart instance for the card's canvas and toggle dataset visibility
  const li = e.target.closest('.legend-item');
  if (li) {
    const cardEl = li.closest('.card');
    const canvas = cardEl ? cardEl.querySelector('canvas') : null;
    const chart = canvas ? Chart.getChart(canvas) : null;
    const idx = parseInt(li.dataset.idx);
    if (chart && idx < chart.data.datasets.length) {
      const vis = chart.isDatasetVisible(idx);
      chart.setDatasetVisibility(idx, !vis);
      li.classList.toggle('off', vis);
      chart.update();
    }
    return;
  }
  const th = e.target.closest('#users-table th.sortable');
  if (th) {
    const k = th.dataset.key;
    if (userSort.key === k) userSort.dir = -userSort.dir;
    else userSort = { key: k, dir: (k==='device_id'||k==='os'||k==='version') ? 1 : -1 };
    userPage = 0; refreshUserTable(); return;
  }
  const pg = e.target.closest('.user-pager');
  if (pg && !pg.disabled) { userPage += parseInt(pg.dataset.dir); refreshUserTable(); return; }
  const dev = e.target.closest('.device-id');
  if (dev) {
    const f = dev.dataset.full; if (!f) return;
    navigator.clipboard?.writeText(f).then(() => { dev.classList.add('copied'); setTimeout(()=>dev.classList.remove('copied'),1200); }).catch(()=>{});
  }
});

// ── Render: Users ──
function renderUsers(d) {
  const depth = d.depth || {};
  const pct = d.percentiles || {};
  const churn = d.churn || {};
  const users = d.recentUsers || [];
  const total = (depth.b0||0)+(depth.b1_5||0)+(depth.b6_20||0)+(depth.b20p||0);
  let html = '<div class="section' + (activeSection==='users'?' on':'') + '" id="sec-users">';

  // Churn / Resurrection panel
  html += '<div class="grid three">';
  const churnRate = churn.churnRate;
  html += card('Churn Analysis', 'Last 7d vs prior 7d' + info('Retained = active in both windows; Churned = active in prior window but not recent; Resurrected = active recently, absent in prior window, seen earlier.'),
    null,
    '<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:14px;padding:6px 0">'+
      stat('Prior 7d Active', fmt(churn.prior||0))+
      stat('Retained', fmt(churn.retained||0),'var(--emerald)')+
      stat('Churned', fmt(churn.churned||0),'var(--rose)')+
      stat('Churn Rate', churnRate!=null?churnRate+'%':'—','var(--rose)')+
      stat('Last 7d Active', fmt(churn.recent||0))+
      stat('Resurrected', fmt(churn.resurrected||0),'var(--sky)')+
    '</div>');
  // Engagement percentiles
  html += card('Engagement Intensity', 'Active users in last '+(d.trends||[]).length+' days' + info('Median = P50 (typical user); P90 = top 10% heavy users; Mean can be skewed by heavy users.'),
    null, pct.count ?
    '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:14px;padding:6px 0;text-align:center">'+
      big('Median', fmt(pct.median),'var(--indigo)')+big('Mean', fmt(pct.mean),'var(--violet)')+big('P90', fmt(pct.p90),'var(--amber)')+
    '</div><div style="font-size:11px;color:var(--text-dim);margin-top:8px">Sample size: '+fmt(pct.count)+' daily records</div>' :
    emptyState('No active samples'));
  // Session depth
  html += card('Session Depth', 'Message count buckets per device-day (last 7d)' + info('Unit is device x day (same user on different days counted separately), not unique devices; measures overall engagement depth.'),
    null, total>0 ? '<div class="chart-wrap short"><canvas id="depth-chart"></canvas></div>' : emptyState('No data in last 7d'),
    '<button class="csv-btn" id="csv-depth">'+CSV_ICON+'Export</button>');
  html += '</div>';

  // Power User Curve: active-day frequency distribution. The "1 day only" bar is often an
  // order of magnitude larger than others and squashes the rest, so it is shown as a badge.
  const pc = d.powerCurve || [];
  const mau30 = pc.reduce((s,x)=>s+(x.devices||0),0);
  const day1Only = pc.filter(x=>x.days===1).reduce((s,x)=>s+(x.devices||0),0);
  html += '<div class="grid full">';
  html += card('Activity Frequency (Power User Curve)', 'Devices active N days (N>=2) in the last 30 days' + info('X-axis = active days in last 30d, Y-axis = devices. 1-day-only devices are shown in the top-right badge so they do not squash other bars. A right-side rise (smile curve) indicates a core group of high-frequency users.'),
    null, pc.length ? '<div class="chart-wrap"><canvas id="power-chart"></canvas></div>' : emptyState('No data in last 30d'),
    pc.length ? '<span class="badge-tag">30d active: '+fmt(mau30)+' · 1-day only: '+fmt(day1Only)+'</span>' : null);
  html += '</div>';

  // User list (client-side sort + pagination over top 500 recently active devices)
  const search = '<input class="search-input" id="user-search" placeholder="Filter by device ID / version..." value="'+esc(userQuery)+'">';
  const csv = '<button class="csv-btn" id="csv-users">'+CSV_ICON+'Export CSV</button>';
  html += '<div class="grid full">';
  html += card('User List', 'Top '+users.length+' recently active devices · Click headers to sort' + info('Dataset covers the top 500 most recently active devices; search and sort operate on this set. CSV export outputs the full filtered and sorted set.'),
    null, '<div id="users-wrap">'+userTableHtml()+'</div>', search+csv);
  html += '</div>';

  html += '</div>';
  return html;
}

// User table: full view filtered by search query and sorted by current key (shared by table & CSV export).
function userView() {
  const users = (lastData && lastData.recentUsers) || [];
  const q = userQuery.trim().toLowerCase();
  const v = !q ? users.slice() : users.filter(u => ((u.device_id||'')+' '+(u.version||'')+' '+(u.os||'')).toLowerCase().indexOf(q) >= 0);
  const k = userSort.key, dir = userSort.dir;
  const num = (k === 'active_days' || k === 'total_msgs');
  v.sort((a,b) => { const x = a[k] ?? (num?0:''); const y = b[k] ?? (num?0:''); return x < y ? -dir : (x > y ? dir : 0); });
  return v;
}
function userTableHtml() {
  const v = userView();
  const totalPages = Math.max(1, Math.ceil(v.length / USER_PS));
  if (userPage > totalPages - 1) userPage = totalPages - 1;
  const slice = v.slice(userPage * USER_PS, userPage * USER_PS + USER_PS);
  const arrow = k => userSort.key === k ? (userSort.dir === 1 ? ' ↑' : ' ↓') : '';
  const th = (k, label, num) => '<th class="sortable'+(num?' num':'')+(userSort.key===k?' sorted':'')+'" data-key="'+k+'">'+label+arrow(k)+'</th>';
  let ut = '<table class="users-table" id="users-table"><thead><tr>'
    + th('device_id','Device ID') + th('os','OS') + th('version','Version')
    + th('first_date','First Seen') + th('last_date','Last Active')
    + th('active_days','Active Days',true) + th('total_msgs','Total Msgs',true)
    + '</tr></thead><tbody>';
  for (const u of slice) {
    const short = (u.device_id||'').slice(0,8);
    const osL = u.os==='win'?'Windows':u.os==='mac'?'macOS':u.os==='linux'?'Linux':'—';
    const osC = u.os==='win'?'win':u.os==='mac'?'mac':u.os==='linux'?'linux':'';
    ut += '<tr>';
    ut += '<td><span class="device-id" data-full="'+esc(u.device_id)+'" title="Click to copy full ID">'+esc(short)+'… <svg class="copy-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg></span></td>';
    ut += '<td>'+(osL==='—'?'<span style="color:var(--text-dim)">—</span>':'<span class="os-tag '+osC+'">'+osL+'</span>')+'</td>';
    ut += '<td>'+(u.version?'<span class="ver-tag">'+esc(u.version)+'</span>':'<span style="color:var(--text-dim)">—</span>')+'</td>';
    ut += '<td>'+(u.first_date||'—')+'</td><td>'+(u.last_date||'—')+'</td>';
    ut += '<td class="num">'+(u.active_days||0)+'</td><td class="num">'+fmt(u.total_msgs||0)+'</td></tr>';
  }
  ut += '</tbody></table>';
  if (!slice.length) ut += '<div class="empty"><div class="empty-text">No matching devices</div></div>';
  if (totalPages > 1) {
    ut += '<div style="display:flex;align-items:center;justify-content:center;gap:12px;margin-top:10px;font-size:12px;color:var(--text-dim)">'
      + '<button class="csv-btn user-pager" data-dir="-1"'+(userPage<=0?' disabled style="opacity:0.4"':'')+'>‹ Prev</button>'
      + '<span>Page '+(userPage+1)+' / '+totalPages+' · '+v.length+' devices</span>'
      + '<button class="csv-btn user-pager" data-dir="1"'+(userPage>=totalPages-1?' disabled style="opacity:0.4"':'')+'>Next ›</button>'
    + '</div>';
  }
  return ut;
}
function refreshUserTable() { const w = document.getElementById('users-wrap'); if (w) w.innerHTML = userTableHtml(); }
function stat(label, value, color) { return '<div><div style="font-size:11px;color:var(--text-dim);margin-bottom:4px">'+label+'</div><div style="font-size:22px;font-weight:700;font-variant-numeric:tabular-nums;color:'+(color||'var(--text)')+'">'+value+'</div></div>'; }

// Semantic numeric comparison for versions (1.10.0 > 1.9.9); compute share of the highest version on the latest day.
function latestVerShare(vt) {
  if (!vt || !vt.length) return null;
  const lastDate = vt[vt.length-1].date;
  const rows = vt.filter(r => r.date === lastDate && r.version);
  const total = rows.reduce((s,r)=>s+(r.c||0),0);
  if (!total) return null;
  const segs = v => String(v||'').split(/[.+\\- ]/).map(x => parseInt(x,10)||0);
  const cmp = (a,b) => { const A=segs(a),B=segs(b); for (let i=0;i<Math.max(A.length,B.length);i++){ const d=(A[i]||0)-(B[i]||0); if (d) return d; } return 0; };
  let top = rows[0].version;
  for (const r of rows) if (cmp(r.version, top) > 0) top = r.version;
  const c = rows.filter(r=>r.version===top).reduce((s,r)=>s+(r.c||0),0);
  return { version: top, pct: Math.round(c/total*100) };
}
function big(label, value, color) { return '<div><div style="font-size:11px;color:var(--text-dim);margin-bottom:4px">'+label+'</div><div style="font-size:24px;font-weight:700;font-variant-numeric:tabular-nums;color:'+(color||'var(--text)')+'">'+value+'</div></div>'; }

// ── Render: Platforms ──
function renderPlatforms(d) {
  const t = d.trends || [];
  const today = t[t.length-1] || {};
  const versions = d.versions || [];
  const vt = d.versionTrend || [];
  let html = '<div class="section' + (activeSection==='platforms'?' on':'') + '" id="sec-platforms">';

  const od = d.osDist || {};
  const hasOs = (od.win||0)+(od.mac||0)+(od.linux||0)+(od.other||0) > 0;
  html += '<div class="grid two">';
  html += card('OS DAU Trend', 'Daily active comparison by OS' + info('Plots Windows/Linux/macOS daily active users on the same axes to compare volume and trend.'),
    [{label:'Windows',color:'#38bdf8'},{label:'Linux',color:'#fbbf24'},{label:'macOS',color:'#a78bfa'}],
    hasOs ? '<div class="chart-wrap"><canvas id="os-trend-chart"></canvas></div>' : emptyState('No OS data'));
  html += card('OS Distribution', 'All users (by latest report)',
    null, hasOs ? '<div class="chart-wrap"><canvas id="os-pie"></canvas></div>' : emptyState('No OS data'));
  html += '</div>';

  // Latest version (highest by semantic comparison) share of latest day's DAU — one-line rollout summary
  const lvs = latestVerShare(vt);
  const lvsTxt = lvs ? ' · Latest ' + esc(lvs.version) + ' = ' + lvs.pct + '% of DAU' : '';
  html += '<div class="grid two">';
  html += card('Version Adoption Curve', 'Daily DAU per version (last 30d)' + lvsTxt + info('Stacked area chart showing rollout velocity after releases; unaffected by filters.'),
    null, vt.length ? '<div class="chart-wrap tall"><canvas id="ver-trend-chart"></canvas></div>' : emptyState('No data'));
  html += card('Version Distribution', 'Latest version across all users',
    null, versions.length ? '<div class="chart-wrap"><canvas id="ver-pie"></canvas></div>' : emptyState('No version data'));
  html += '</div>';

  // Region distribution (Cloudflare edge country code, no IP stored)
  const cd = (d.countryDist||[]).filter(x=>x.count>0);
  const hasGeo = cd.some(x=>x.country);
  html += '<div class="grid two">';
  html += card('Region Distribution', 'All users (by country of latest report)' + info('Country code is determined by Cloudflare edge without collecting or storing IPs; legacy records without country code are grouped as Unknown.'),
    null, hasGeo ? '<div class="chart-wrap"><canvas id="geo-pie"></canvas></div>' : emptyState('No region data yet (awaiting reports)'));
  html += card('Top 10 Regions', 'Sorted by user count',
    null, hasGeo ? '<div class="chart-wrap"><canvas id="geo-bar"></canvas></div>' : emptyState('No region data'));
  html += '</div>';

  html += '</div>';
  return html;
}

// ── Render: Features & Quality ──
function renderQuality(d) {
  const fu = d.featureUse || {};
  const qt = d.qualityTrend || [];
  const featTotal = (fu.search||0)+(fu.tts||0)+(fu.mcp||0)+(fu.img||0);
  const hasQuality = qt.some(x=>(x.errs||0)>0 || x.avg_minutes!=null);
  const waitNote = 'Awaiting newer client telemetry (feature/duration/error metrics ship in the next release)';
  let html = '<div class="section' + (activeSection==='quality'?' on':'') + '" id="sec-quality">';

  // Avg Daily Duration moved to Retention section (paired with retention decay curve); this section shows feature usage + error rate
  html += '<div class="grid two">';
  html += card('Feature Usage (Last 7d)', 'Unique devices using each feature at least once' + info('Denominator base = active devices in last 7d; Chat = sent a message. Older clients do not report feature counts, so numbers are underestimated until adoption rises.'),
    null, (fu.base>0 && (featTotal>0 || fu.chat>0)) ? '<div class="chart-wrap"><canvas id="feat-chart"></canvas></div>' : emptyState(fu.base>0?waitNote:'No data in last 7d'));
  html += card('Request Error Rate Trend', 'Daily provider errors / (errors + messages)' + info('Errors = non-user-aborted request failures (network/auth/rate-limit, etc.). Rising error rates often precede churn. Older clients do not report errors, so early values may be low.'),
    null, hasQuality ? '<div class="chart-wrap"><canvas id="err-chart"></canvas></div>' : emptyState(waitNote));
  html += '</div>';

  html += '</div>';
  return html;
}

// Convert ISO country code to English name via Intl.DisplayNames (fallback to raw code).
function countryName(cc) {
  if (!cc) return 'Unknown';
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(cc) || cc; } catch (e) { return cc; }
}

// ── Main Render ──
function render(d) {
  lastData = d;
  retPages = { new: 0, week: 0, rolling: 0 };  // Reset pagination on fresh data
  userPage = 0;
  const overview = renderOverview(d);
  const retention = renderRetention(d);
  const users = renderUsers(d);
  const platforms = renderPlatforms(d);
  const quality = renderQuality(d);
  document.getElementById('content').innerHTML = overview + retention + users + platforms + quality;
  drawCharts(d);
  bindDynamic();
  syncSummary(d);
}

function syncSummary(d) {
  const f = d.filter || {};
  const segTxt = f.segment === 'new' ? 'New' : f.segment === 'returning' ? 'Returning' : 'All Users';
  const osTxt = f.os && f.os!=='all' ? ({win:'Windows',linux:'Linux',mac:'macOS'}[f.os]) : 'All OS';
  const verTxt = f.version && f.version!=='all' ? f.version : 'All Versions';
  const rangeTxt = (f.range === 'all') ? 'All Time' : (f.range === 'custom' ? 'Custom' : ('Last ' + (d.trends||[]).length + 'd'));
  document.getElementById('filter-summary').textContent = segTxt + ' · ' + osTxt + ' · ' + verTxt + ' · ' + rangeTxt + ' · As of ' + (f.asOf || '—');
  document.getElementById('updated').textContent = new Date().toTimeString().slice(0,8) + ' updated';
  // Version dropdown: backend versions is now an unfiltered snapshot of latest versions across
  // all users; cache the longest list so refreshing with v= does not leave the dropdown stuck.
  if (d.versions && d.versions.length && (!allVersions || d.versions.length > allVersions.length)) allVersions = d.versions;
  populateVersionSelect();
}

// ── Charts ──
function destroyAllCharts() {
  // Destroy existing Chart instances on canvases before re-rendering or switching sections
  // to prevent "Canvas is already in use" errors.
  document.querySelectorAll('canvas').forEach(c => { const ch = Chart.getChart(c); if (ch) ch.destroy(); });
}
function drawCharts(d) {
  destroyAllCharts();
  const t = d.trends || [];
  const labels = t.map(x => x.date.slice(5).replace('-','/'));
  const fam = "'Inter','JetBrains Mono','Noto Sans SC',sans-serif";
  const base = {
    responsive: true, maintainAspectRatio: false,
    // axis:'x' is key: default 2D distance can hit an adjacent tall bar when hovering above
    // a short bar; restricting to x-axis ensures the hovered column is always selected.
    interaction: { intersect: false, mode: 'index', axis: 'x' },
    plugins: { legend: { display: false }, tooltip: { backgroundColor: 'rgba(20,20,30,0.95)', borderColor: 'rgba(255,255,255,0.1)', borderWidth: 1, padding: 12, boxPadding: 6, titleColor: '#fafafa', bodyColor: '#a1a1aa', titleFont: { family: fam, weight: 600, size: 12 }, bodyFont: { family: fam, size: 12 }, cornerRadius: 8 } },
    scales: {
      x: { ticks: { color: '#71717a', font: { family: fam, size: 10.5 }, maxRotation: 0, padding: 8 }, grid: { display: false }, border: { display: false } },
      y: { ticks: { color: '#71717a', font: { family: fam, size: 10.5 }, padding: 8 }, grid: { color: 'rgba(255,255,255,0.04)', drawTicks: false }, border: { display: false }, beginAtZero: true },
    },
  };
  const donutOpts = (extra) => ({ responsive: true, maintainAspectRatio: false, cutout: '62%', plugins: { legend: { position: 'right', labels: { color: '#a1a1aa', font: { family: fam, size: 12 }, usePointStyle: true, pointStyle: 'circle', padding: 12, boxWidth: 8 } }, tooltip: base.plugins.tooltip }, ...(extra||{}) });

  // Overview
  if (activeSection === 'overview') {
    const dauC = document.getElementById('dau-chart');
    if (dauC) {
      const ctx = dauC.getContext('2d');
      const g1 = ctx.createLinearGradient(0,0,0,320); g1.addColorStop(0,'rgba(129,140,248,0.25)'); g1.addColorStop(1,'rgba(129,140,248,0)');
      const g2 = ctx.createLinearGradient(0,0,0,320); g2.addColorStop(0,'rgba(52,211,153,0.20)'); g2.addColorStop(1,'rgba(52,211,153,0)');
      const sets = [
        { label:'DAU', data: t.map(x=>x.dau), borderColor:'#818cf8', backgroundColor:g1, fill:true, tension:0.35, pointRadius:0, pointHoverRadius:5, borderWidth:2 },
        { label:'Effective DAU', data: t.map(x=>x.eff_dau), borderColor:'#34d399', backgroundColor:g2, fill:true, tension:0.35, pointRadius:0, pointHoverRadius:5, borderWidth:2 },
      ];
      if (showMA) sets.push({ label:'7d MA', data: movingAvg(t.map(x=>x.dau),7), borderColor:'#fbbf24', borderDash:[5,4], fill:false, tension:0.3, pointRadius:0, borderWidth:1.5 });
      if (showCmp && d.prevTrends && d.prevTrends.length) {
        // Index-aligned: day i of prior period aligns with day i of current period (equal-length window)
        sets.push({ label:'Prior DAU', data: d.prevTrends.map(x=>x.dau||0), borderColor:'#71717a', borderDash:[4,4], fill:false, tension:0.3, pointRadius:0, borderWidth:1.5 });
      }
      new Chart(dauC, { type:'line', data:{ labels, datasets: sets }, options: base });
    }
    const splitC = document.getElementById('split-chart');
    if (splitC) new Chart(splitC, { type:'bar', data:{ labels, datasets:[
      { label:'New', data:t.map(x=>x.new_users), backgroundColor:'rgba(244,114,182,0.75)', stack:'a', borderRadius:3, barPercentage:0.7, categoryPercentage:0.75 },
      { label:'Returning', data:t.map(x=>x.returning_users), backgroundColor:'rgba(56,189,248,0.75)', stack:'a', borderRadius:3, barPercentage:0.7, categoryPercentage:0.75 },
    ]}, options: { ...base, scales: { ...base.scales, x:{...base.scales.x, stacked:true}, y:{...base.scales.y, stacked:true} } } });
    const growC = document.getElementById('growth-chart');
    if (growC && d.growth && d.growth.length) {
      const g = d.growth; const ctx = growC.getContext('2d'); const grad = ctx.createLinearGradient(0,0,0,280); grad.addColorStop(0,'rgba(167,139,250,0.28)'); grad.addColorStop(1,'rgba(167,139,250,0)');
      const step = Math.max(1, Math.ceil(g.length/12));
      new Chart(growC, { type:'line', data:{ labels:g.map(p=>p.date.slice(5).replace('-','/')), datasets:[{ label:'Cumulative', data:g.map(p=>p.total), borderColor:'#a78bfa', backgroundColor:grad, fill:true, tension:0.3, pointRadius:0, pointHoverRadius:4, borderWidth:2 }] }, options:{ ...base, scales:{ ...base.scales, x:{ ...base.scales.x, ticks:{ ...base.scales.x.ticks, callback:function(v,i){ return i%step===0?this.getLabelForValue(v):''; } } } } } });
    }
    const gaC = document.getElementById('ga-chart');
    if (gaC && d.growthAccounting && d.growthAccounting.length) {
      const ga = d.growthAccounting;
      const gaLabels = ga.map(w => w.week.slice(5).replace('-','/') + (w.partial ? '*' : ''));
      new Chart(gaC, { type:'bar', data:{ labels: gaLabels, datasets:[
        { type:'bar', label:'New', data: ga.map(w=>w.newUsers||0), backgroundColor:'rgba(244,114,182,0.75)', stack:'g', borderRadius:3 },
        { type:'bar', label:'Resurrected', data: ga.map(w=>w.resurrected||0), backgroundColor:'rgba(56,189,248,0.75)', stack:'g', borderRadius:3 },
        { type:'bar', label:'Churned', data: ga.map(w=>-(w.churned||0)), backgroundColor:'rgba(251,113,133,0.65)', stack:'g', borderRadius:3 },
        { type:'line', label:'Net Change', data: ga.map(w=>(w.newUsers||0)+(w.resurrected||0)-(w.churned||0)), borderColor:'#fbbf24', backgroundColor:'transparent', tension:0.3, pointRadius:2.5, borderWidth:2 },
      ]}, options:{ ...base,
        scales:{ ...base.scales, x:{...base.scales.x, stacked:true}, y:{...base.scales.y, stacked:true, beginAtZero:false} },
        plugins:{ ...base.plugins, tooltip:{ ...base.plugins.tooltip, callbacks:{
          label: ctx => ctx.dataset.label + ': ' + Math.abs(ctx.parsed.y),
          footer: items => { const w = ga[items[0].dataIndex]; return 'Quick Ratio: ' + (w.quickRatio!=null?w.quickRatio:'—') + (w.partial?' (in progress)':''); },
        } } } } });
    }
    const stickC = document.getElementById('stick-chart');
    if (stickC && d.stickinessTrend && d.stickinessTrend.length >= 2) {
      const st = d.stickinessTrend;
      // Dual axis: left axis is ratio (%), right axis is device count. Different scales would flatten one on a single axis.
      new Chart(stickC, { type:'line', data:{ labels: st.map(x=>x.date.slice(5).replace('-','/')), datasets:[
        { label:'DAU/MAU', yAxisID:'y', data: st.map(x=>x.dauMau), borderColor:'#818cf8', backgroundColor:'transparent', tension:0.35, pointRadius:0, pointHoverRadius:4, borderWidth:2.5 },
        { label:'DAU', yAxisID:'y1', data: st.map(x=>x.dau||0), borderColor:'#34d399', backgroundColor:'transparent', tension:0.35, pointRadius:0, pointHoverRadius:4, borderWidth:1.5, borderDash:[5,4] },
        { label:'MAU', yAxisID:'y1', data: st.map(x=>x.mau||0), borderColor:'#fbbf24', backgroundColor:'transparent', tension:0.35, pointRadius:0, pointHoverRadius:4, borderWidth:1.5, borderDash:[5,4] },
      ]}, options:{ ...base, scales:{ x: base.scales.x,
        y:{ ...base.scales.y, position:'left', beginAtZero:false, grace:'15%', title:{ display:true, text:'Stickiness', color:'#71717a', font:{ family:fam, size:10.5 } }, ticks:{ ...base.scales.y.ticks, callback:v=>v+'%' } },
        y1:{ position:'right', beginAtZero:true, grace:'10%', title:{ display:true, text:'Devices', color:'#71717a', font:{ family:fam, size:10.5 } }, ticks:{ color:'#71717a', font:{ family:fam, size:10.5 }, padding:8 }, grid:{ display:false }, border:{ display:false } } },
        plugins:{ ...base.plugins, tooltip:{ ...base.plugins.tooltip, callbacks:{ label: ctx => ctx.dataset.label + ': ' + fmt(ctx.parsed.y) + (ctx.dataset.yAxisID==='y' ? '%' : ' devices') } } } } });
    }
    const dowC = document.getElementById('dow-chart');
    if (dowC && t.length >= 8) {
      // Exclude the last day ("today", incomplete) so it does not drag down its weekday average
      const full = t.slice(0, -1);
      const sums=[0,0,0,0,0,0,0], cnts=[0,0,0,0,0,0,0];
      for (const x of full) { const wd=(new Date(x.date+'T00:00:00Z').getUTCDay()+6)%7; sums[wd]+=(x.dau||0); cnts[wd]++; }
      const avgs = sums.map((s,i)=>cnts[i]>0?Math.round(s/cnts[i]*10)/10:0);
      const dowColors = ['#818cf8','#818cf8','#818cf8','#818cf8','#818cf8','#a78bfa','#a78bfa'];
      // Do not start y-axis at 0 (use grace padding) so small weekday differences remain visible
      new Chart(dowC, { type:'bar', data:{ labels:['Mon','Tue','Wed','Thu','Fri','Sat','Sun'], datasets:[{ label:'Avg DAU', data:avgs, backgroundColor:dowColors.map(c=>hexA(c,0.7)), borderRadius:4, barPercentage:0.7 }] },
        options:{ ...base, scales:{ ...base.scales, y:{ ...base.scales.y, beginAtZero:false, grace:'30%' } } } });
    }
    const avgC = document.getElementById('avg-chart');
    if (avgC) {
      const ctx = avgC.getContext('2d'); const grad = ctx.createLinearGradient(0,0,0,280); grad.addColorStop(0,'rgba(167,139,250,0.25)'); grad.addColorStop(1,'rgba(167,139,250,0)');
      const avgPerDay = t.map(x => { const eff = x.eff_dau||0; return eff>0 ? Math.round((x.total_msgs||0)/eff*10)/10 : 0; });
      new Chart(avgC, { type:'line', data:{ labels, datasets:[{ label:'Avg Msgs', data: avgPerDay, borderColor:'#a78bfa', backgroundColor:grad, fill:true, tension:0.35, pointRadius:0, pointHoverRadius:5, borderWidth:2 }] }, options: base });
    }
    const msgC = document.getElementById('msg-chart');
    if (msgC) new Chart(msgC, { type:'bar', data:{ labels, datasets:[{ label:'Messages', data:t.map(x=>x.total_msgs), backgroundColor:'rgba(56,189,248,0.7)', borderRadius:4, barPercentage:0.7, categoryPercentage:0.75 }] }, options: base });
  }

  // Retention
  if (activeSection === 'retention') {
    const rc = document.getElementById('ret-curve');
    if (rc) {
      const ar = d.avgRetention || {};
      const pts = [[1,ar.d1],[3,ar.d3],[7,ar.d7],[14,ar.d14],[30,ar.d30]].filter(p=>p[1]!=null);
      const ctx = rc.getContext('2d'); const grad = ctx.createLinearGradient(0,0,0,220); grad.addColorStop(0,'rgba(167,139,250,0.25)'); grad.addColorStop(1,'rgba(167,139,250,0)');
      // Use linear x-axis (actual day offsets) so D+1/3/7/14/30 are not equally spaced.
      // Do not lock y-axis to 0-100 since retention typically clusters in 0-40%.
      new Chart(rc, { type:'line', data:{ datasets:[{ label:'Retention', data: pts.map(p=>({x:p[0], y:p[1]})), borderColor:'#a78bfa', backgroundColor:grad, fill:true, tension:0.35, pointRadius:4, pointHoverRadius:6, borderWidth:2.5 }] }, options:{ ...base, scales:{ x:{ type:'linear', title:{ display:true, text:'Days since first seen', color:'#71717a', font:{ family:fam, size:10.5 } }, ticks:{ color:'#71717a', font:{ family:fam, size:10.5 }, stepSize:1, callback:v=>'D+'+v } }, y:{ ...base.scales.y, grace:'15%', ticks:{ ...base.scales.y.ticks, callback:v=>v+'%' } } }, plugins:{ ...base.plugins, tooltip:{ ...base.plugins.tooltip, callbacks:{ label: ctx => 'D+'+ctx.parsed.x+' retention '+ctx.parsed.y+'%' } } } } });
    }
    const durC = document.getElementById('dur-chart');
    const qtr = d.qualityTrend || [];
    if (durC && qtr.some(x=>x.avg_minutes!=null)) {
      const ctx2 = durC.getContext('2d'); const grad2 = ctx2.createLinearGradient(0,0,0,220); grad2.addColorStop(0,'rgba(52,211,153,0.22)'); grad2.addColorStop(1,'rgba(52,211,153,0)');
      new Chart(durC, { type:'line', data:{ labels: qtr.map(x=>x.date.slice(5).replace('-','/')), datasets:[{ label:'Avg Minutes', data: qtr.map(x=>x.avg_minutes), borderColor:'#34d399', backgroundColor:grad2, fill:true, tension:0.35, pointRadius:0, pointHoverRadius:4, borderWidth:2, spanGaps:true }] }, options: base });
    }
    const cqC = document.getElementById('cq-chart');
    if (cqC && d.cohortQuality && d.cohortQuality.length) {
      const cq = d.cohortQuality;
      new Chart(cqC, { type:'bar', data:{ labels: cq.map(x=>x.week.slice(5).replace('-','/')), datasets:[
        { label:'First-Week Avg Msgs', data: cq.map(x=>x.msgs_per_user||0), backgroundColor:'rgba(167,139,250,0.7)', borderRadius:4, barPercentage:0.6 },
      ]}, options:{ ...base, plugins:{ ...base.plugins, tooltip:{ ...base.plugins.tooltip, callbacks:{
        footer: items => 'Cohort size: ' + (cq[items[0].dataIndex].size||0) + ' devices',
      } } } } });
    }
  }

  // Users
  if (activeSection === 'users') {
    const depthC = document.getElementById('depth-chart');
    if (depthC && d.depth) { const dd = d.depth; new Chart(depthC, { type:'bar', data:{ labels:['0 msgs','1–5','6–20','20+'], datasets:[{ data:[dd.b0||0,dd.b1_5||0,dd.b6_20||0,dd.b20p||0], backgroundColor:['rgba(113,113,122,0.6)','rgba(251,191,36,0.7)','rgba(52,211,153,0.7)','rgba(129,140,248,0.85)'], borderRadius:4, barPercentage:0.7 }] }, options:{ ...base, indexAxis:'y', interaction:{ intersect:false, mode:'index', axis:'y' }, scales:{ x: base.scales.y, y:{ ticks:{ color:'#a1a1aa', font:{ family:fam, size:11 }, padding:8 }, grid:{ display:false }, border:{ display:false } } } } }); }
    const powerC = document.getElementById('power-chart');
    if (powerC && d.powerCurve && d.powerCurve.length) {
      // Fill 2..30 on x-axis (query only returns non-empty buckets); 1-day-only is excluded
      // from the chart (shown in card badge) so it does not squash the rest. Highlight >=15d in green.
      const byDays = {};
      for (const r of d.powerCurve) byDays[r.days] = r.devices || 0;
      const labels = []; const vals = []; const colors = [];
      for (let i = 2; i <= 30; i++) { labels.push(i + 'd'); vals.push(byDays[i]||0); colors.push(i >= 15 ? 'rgba(52,211,153,0.75)' : 'rgba(129,140,248,0.7)'); }
      // Inline plugin to draw bar value labels; skip 0s to avoid clutter
      const barValues = { id:'barValues', afterDatasetsDraw(chart) {
        const c2 = chart.ctx; const meta = chart.getDatasetMeta(0);
        c2.save(); c2.fillStyle = '#a1a1aa'; c2.font = '600 10px ' + fam; c2.textAlign = 'center'; c2.textBaseline = 'bottom';
        meta.data.forEach((el, i) => { const v = chart.data.datasets[0].data[i]; if (v > 0) c2.fillText(String(v), el.x, el.y - 3); });
        c2.restore();
      } };
      new Chart(powerC, { type:'bar', data:{ labels, datasets:[{ label:'Devices', data: vals, backgroundColor: colors, borderRadius:3, barPercentage:0.8, categoryPercentage:0.85 }] },
        options:{ ...base, scales:{ ...base.scales, y:{ ...base.scales.y, grace:'12%' } } }, plugins:[barValues] });
    }
  }

  // Platforms
  if (activeSection === 'platforms') {
    const osTrend = document.getElementById('os-trend-chart');
    if (osTrend && t.length) new Chart(osTrend, { type:'line', data:{ labels, datasets:[
      { label:'Windows', data:t.map(x=>x.win_users||0), borderColor:'#38bdf8', backgroundColor:'transparent', tension:0.3, pointRadius:0, pointHoverRadius:4, borderWidth:2 },
      { label:'Linux', data:t.map(x=>x.linux_users||0), borderColor:'#fbbf24', backgroundColor:'transparent', tension:0.3, pointRadius:0, pointHoverRadius:4, borderWidth:2 },
      { label:'macOS', data:t.map(x=>x.mac_users||0), borderColor:'#a78bfa', backgroundColor:'transparent', tension:0.3, pointRadius:0, pointHoverRadius:4, borderWidth:2 },
    ]}, options: base });
    const osPie = document.getElementById('os-pie');
    const od = d.osDist || {};
    const osData = [{label:'Windows',value:od.win||0,color:'#38bdf8'},{label:'macOS',value:od.mac||0,color:'#a78bfa'},{label:'Linux',value:od.linux||0,color:'#fbbf24'},{label:'Other',value:od.other||0,color:'#71717a'}].filter(x=>x.value>0);
    if (osPie && osData.length) new Chart(osPie, { type:'doughnut', data:{ labels:osData.map(x=>x.label), datasets:[{ data:osData.map(x=>x.value), backgroundColor:osData.map(x=>x.color), borderWidth:0, hoverOffset:8 }] }, options: donutOpts() });
    const verTrend = document.getElementById('ver-trend-chart');
    if (verTrend && d.versionTrend && d.versionTrend.length) {
      // Pivot date x version, take top 6 versions by volume.
      // Stacked area requires dataset stack + scales.y.stacked. Prebuild {date|ver: c} lookup
      // to avoid O(n^2) dates x top x find scans.
      const byVer = {};
      const lookup = {};
      for (const r of d.versionTrend) {
        const v = r.version || '(unknown)';
        byVer[v] = (byVer[v]||0) + (r.c||0);
        lookup[r.date + '|' + v] = r.c || 0;
      }
      const top = Object.keys(byVer).sort((a,b)=>byVer[b]-byVer[a]).slice(0,6);
      const dates = []; const seen = {};
      for (const r of d.versionTrend) { if (!seen[r.date]) { seen[r.date]=1; dates.push(r.date); } }
      const palette = ['#818cf8','#34d399','#fbbf24','#fb7185','#38bdf8','#a78bfa','#71717a'];
      const datasets = top.map((v,i) => ({ label:v, stack:'ver', data: dates.map(dt => lookup[dt + '|' + v] || 0), backgroundColor: hexA(palette[i],0.55), borderColor: palette[i], fill:true, tension:0.3, pointRadius:0, borderWidth:1.2 }));
      new Chart(verTrend, { type:'line', data:{ labels: dates.map(x=>x.slice(5).replace('-','/')), datasets }, options: { ...base, scales: { ...base.scales, x:{...base.scales.x, stacked:true}, y:{...base.scales.y, stacked:true} } } });
    }
    const verPie = document.getElementById('ver-pie');
    if (verPie && d.versions && d.versions.length) { const pal = ['#818cf8','#34d399','#fbbf24','#fb7185','#38bdf8','#a78bfa','#f472b6','#fb923c']; new Chart(verPie, { type:'doughnut', data:{ labels: d.versions.map(v=>esc(v.version)||'Unknown'), datasets:[{ data:d.versions.map(v=>v.count), backgroundColor:pal.slice(0,d.versions.length), borderWidth:0, hoverOffset:8 }] }, options: donutOpts() }); }
    const cd = (d.countryDist||[]).filter(x=>x.count>0);
    if (cd.some(x=>x.country)) {
      const pal = ['#818cf8','#34d399','#fbbf24','#fb7185','#38bdf8','#a78bfa','#f472b6','#fb923c','#71717a'];
      const top = cd.slice(0, 8);
      const rest = cd.slice(8).reduce((s,x)=>s+x.count,0);
      const geoData = top.map(x=>({ label: countryName(x.country), value: x.count })).concat(rest>0?[{label:'Other',value:rest}]:[]);
      const geoPie = document.getElementById('geo-pie');
      if (geoPie) new Chart(geoPie, { type:'doughnut', data:{ labels: geoData.map(x=>x.label), datasets:[{ data: geoData.map(x=>x.value), backgroundColor: pal.slice(0, geoData.length), borderWidth:0, hoverOffset:8 }] }, options: donutOpts() });
      const geoBar = document.getElementById('geo-bar');
      const top10 = cd.filter(x=>x.country).slice(0, 10);
      if (geoBar && top10.length) new Chart(geoBar, { type:'bar', data:{ labels: top10.map(x=>countryName(x.country)), datasets:[{ label:'Users', data: top10.map(x=>x.count), backgroundColor:'rgba(129,140,248,0.7)', borderRadius:4, barPercentage:0.7 }] }, options:{ ...base, indexAxis:'y', interaction:{ intersect:false, mode:'index', axis:'y' }, scales:{ x: base.scales.y, y:{ ticks:{ color:'#a1a1aa', font:{ family:fam, size:11 }, padding:8 }, grid:{ display:false }, border:{ display:false } } } } });
    }
  }

  // Features & Quality
  if (activeSection === 'quality') {
    const fu = d.featureUse || {};
    const featC = document.getElementById('feat-chart');
    if (featC && fu.base > 0) {
      const items = [
        { label:'Chat', v: fu.chat||0, color:'rgba(129,140,248,0.8)' },
        { label:'Web Search', v: fu.search||0, color:'rgba(52,211,153,0.75)' },
        { label:'MCP Tools', v: fu.mcp||0, color:'rgba(251,191,36,0.75)' },
        { label:'Image Gen', v: fu.img||0, color:'rgba(244,114,182,0.75)' },
        { label:'TTS', v: fu.tts||0, color:'rgba(56,189,248,0.75)' },
      ];
      new Chart(featC, { type:'bar', data:{ labels: items.map(x=>x.label), datasets:[{ label:'Devices', data: items.map(x=>x.v), backgroundColor: items.map(x=>x.color), borderRadius:4, barPercentage:0.7 }] },
        options:{ ...base, indexAxis:'y', interaction:{ intersect:false, mode:'index', axis:'y' },
          scales:{ x: base.scales.y, y:{ ticks:{ color:'#a1a1aa', font:{ family:fam, size:11 }, padding:8 }, grid:{ display:false }, border:{ display:false } } },
          plugins:{ ...base.plugins, tooltip:{ ...base.plugins.tooltip, callbacks:{ label: ctx => ctx.parsed.x + ' devices · ' + (fu.base>0?Math.round(ctx.parsed.x/fu.base*100):0) + '% of active' } } } } });
    }
    const qt = d.qualityTrend || [];
    const qLabels = qt.map(x=>x.date.slice(5).replace('-','/'));
    const errC = document.getElementById('err-chart');
    if (errC && qt.length) {
      const rate = qt.map(x=>{ const e=x.errs||0, m=x.msgs||0; return (e+m)>0 ? Math.round(e/(e+m)*1000)/10 : 0; });
      new Chart(errC, { type:'line', data:{ labels: qLabels, datasets:[{ label:'Error Rate', data: rate, borderColor:'#fb7185', backgroundColor:'rgba(251,113,133,0.12)', fill:true, tension:0.3, pointRadius:0, pointHoverRadius:4, borderWidth:2 }] },
        options:{ ...base,
          scales:{ ...base.scales, y:{ ...base.scales.y, ticks:{ ...base.scales.y.ticks, callback:v=>v+'%' } } },
          plugins:{ ...base.plugins, tooltip:{ ...base.plugins.tooltip, callbacks:{ label: ctx => 'Error rate ' + ctx.parsed.y + '% · ' + (qt[ctx.dataIndex].errs||0) + ' errors / ' + fmt(qt[ctx.dataIndex].msgs||0) + ' msgs' } } } } });
    }
  }
}

// ── Dynamic Event Binding ──
function bindDynamic() {
  const tabs = document.getElementById('ret-tabs');
  if (tabs) tabs.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { activeRetTab = b.dataset.tab; tabs.querySelectorAll('button').forEach(x=>x.classList.toggle('active',x===b)); ['new','week','rolling'].forEach(k => { const el = document.getElementById('rt-'+k); if (el) el.style.display = (k===activeRetTab)?'block':'none'; }); }));
  const ma = document.getElementById('ma-toggle');
  if (ma) ma.addEventListener('change', e => { showMA = e.target.checked; writeHash(); if (lastData) render(lastData); });
  const cmp = document.getElementById('cmp-toggle');
  if (cmp) cmp.addEventListener('change', e => { showCmp = e.target.checked; if (lastData) render(lastData); });
  const search = document.getElementById('user-search');
  if (search) search.addEventListener('input', e => { userQuery = e.target.value; userPage = 0; refreshUserTable(); });
  const cp = document.getElementById('csv-depth');
  if (cp) cp.addEventListener('click', () => { const dd = lastData.depth||{}; exportCSV('message-distribution.csv', [['Bucket','Count'],['0 msgs (launch only)',dd.b0||0],['1-5 msgs (light)',dd.b1_5||0],['6-20 msgs (regular)',dd.b6_20||0],['20+ msgs (heavy)',dd.b20p||0]]); });
  const cu = document.getElementById('csv-users');
  if (cu) cu.addEventListener('click', () => { const rows = [['Device ID','OS','Version','First Seen','Last Active','Active Days','Total Msgs']]; userView().forEach(u => rows.push([u.device_id,u.os,u.version,u.first_date,u.last_date,u.active_days,u.total_msgs])); exportCSV('users.csv', rows); });
}

function exportCSV(filename, rows) {
  const csv = rows.map(r => r.map(c => { const s = String(c==null?'':c); return /[",\\n]/.test(s) ? '"'+s.replace(/"/g,'""')+'"' : s; }).join(',')).join('\\n');
  const blob = new Blob(['\\ufeff'+csv], { type:'text/csv;charset=utf-8;' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; a.click();
}

function populateVersionSelect() {
  const sel = document.getElementById('ver-select'); if (!sel || !allVersions) return;
  let opts = '<option value="all">All versions</option>';
  for (const v of allVersions) {
    const ver = v.version || '';
    // Note the closing '>' (not '">'): an extra quote would parse selected as an invalid
    // attribute name "selected\"", breaking the boolean attribute when refreshing with v=.
    opts += '<option value="'+esc(ver)+'"'+(ver===currentVer?' selected':'')+'>'+esc(ver || '(unknown)')+' · '+v.count+'</option>';
  }
  sel.innerHTML = opts;
}

// ── Loading & Control Sync ──
// Monotonic sequence for latest-wins: rapid refreshes or filter changes may overlap;
// only the latest response renders. load() returns a promise so reload() can clear spinning.
let loadSeq = 0;
async function load() {
  const seq = ++loadSeq;
  try { const d = await fetchData(); if (seq === loadSeq) render(d); }
  catch (e) { if (seq === loadSeq) document.getElementById('content').innerHTML = '<div class="error">Failed to load data: '+e.message+'</div>'; }
}
function reload(fromBtn) {
  // Keep existing content dimmed while refetching (visual stale-while-revalidate) to avoid
  // flashing a full-screen spinner on every filter change; initial load still shows spinner.
  const content = document.getElementById('content');
  if (lastData) { content.style.opacity = '0.4'; content.style.pointerEvents = 'none'; }
  else content.innerHTML = '<div class="loading"><div class="spinner"></div><div>Loading data...</div></div>';
  const btn = fromBtn ? document.getElementById('refresh-btn') : null;
  if (btn) btn.classList.add('spinning');
  load().finally(() => {
    if (btn) btn.classList.remove('spinning');
    content.style.opacity = ''; content.style.pointerEvents = '';
  });
}
function syncControls() {
  document.querySelectorAll('#range button').forEach(b => b.classList.toggle('active', String(b.dataset.d)===String(currentDays)));
  document.getElementById('custom-range').classList.toggle('on', currentDays==='custom');
  if (currentDays === 'custom') {
    document.getElementById('start-date').value = currentStart || '';
    document.getElementById('end-date').value = currentEnd || '';
  }
  document.querySelectorAll('#os-seg button').forEach(b => b.classList.toggle('active', b.dataset.os===currentOs));
  document.querySelectorAll('#seg-seg button').forEach(b => b.classList.toggle('active', b.dataset.seg===currentSegment));
  document.querySelectorAll('.section-nav button').forEach(b => b.classList.toggle('active', b.dataset.sec===activeSection));
  populateVersionSelect();
}

// Static events (bound once)
document.getElementById('range').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const d = b.dataset.d;
  if (d === 'custom') { document.getElementById('custom-range').classList.add('on'); return; }
  currentDays = (d === 'all') ? 'all' : parseInt(d, 10);
  currentStart = null; currentEnd = null; writeHash(); syncControls(); reload();
});
document.getElementById('apply-custom').addEventListener('click', () => {
  const sEl = document.getElementById('start-date'), eEl = document.getElementById('end-date');
  if (!sEl.value || !eEl.value || sEl.value > eEl.value) {
    // Show visible red-border feedback for 1.5s on invalid date range instead of ignoring click.
    [sEl, eEl].forEach(el => { el.style.borderColor = 'var(--rose)'; setTimeout(()=>el.style.borderColor='', 1500); });
    return;
  }
  currentStart = sEl.value; currentEnd = eEl.value; currentDays = 'custom'; writeHash(); syncControls(); reload();
});
document.getElementById('os-seg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; currentOs = b.dataset.os; writeHash(); syncControls(); reload(); });
document.getElementById('seg-seg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; currentSegment = b.dataset.seg; writeHash(); syncControls(); reload(); });
document.getElementById('ver-select').addEventListener('change', e => { currentVer = e.target.value; writeHash(); reload(); });
document.getElementById('refresh-btn').addEventListener('click', () => reload(true));
document.querySelector('.section-nav').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  activeSection = b.dataset.sec; writeHash(); document.querySelectorAll('.section-nav button').forEach(x=>x.classList.toggle('active',x===b));
  document.querySelectorAll('.section').forEach(s => s.classList.toggle('on', s.id === 'sec-'+activeSection));
  if (lastData) drawCharts(lastData);   // Render charts for the newly selected section
});

readHash(); syncControls(); load();
// No auto-refresh: this is a low-frequency personal admin dashboard and polling would waste
// D1 free quota. Click the top refresh button or change any filter to fetch fresh data.
<\/script>
</body>
</html>`;
