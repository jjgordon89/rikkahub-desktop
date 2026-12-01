// Telemetry dashboard smoke test: emulates D1 with bun:sqlite and calls the three functions/ endpoints.
//   bun run scripts/smoke-dashboard.ts   (from pc-server/)
//
// Covers:
//   - ping: param validation, +/-1 day date clamp, unchanged ping costs 1 read, conditional version_dist rebuild
//   - rebuild: 405 on GET, full first_seen fix, cache table rebuild
//   - stats: auth (token/cookie), zero-filled trends, growth accounting/PowerCurve/stickiness/cohort quality,
//            filter bind alignment, days clamp
//   - dashboard: 302 sets cookie, CSP/nonce, inline JS syntax check
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const { onRequest: pingHandler } = await import(join(root, "functions", "ping.ts"));
const { onRequest: statsHandler } = await import(join(root, "functions", "api", "stats", "index.ts"));
const { onRequest: rebuildHandler } = await import(join(root, "functions", "api", "admin", "rebuild.ts"));
const { onRequest: purgeHandler } = await import(join(root, "functions", "api", "admin", "purge.ts"));
const { onRequest: dashHandler } = await import(join(root, "functions", "dashboard.ts"));

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) { console.log("  ok  " + name); }
  else { failures++; console.error("FAIL  " + name + (detail !== undefined ? "  →  " + JSON.stringify(detail) : "")); }
}

// ── D1 shim over bun:sqlite ──
const db = new Database(":memory:");
const sqlLog: string[] = [];
function d1() {
  const make = (sql: string, args: unknown[]) => ({
    async all() { sqlLog.push(sql); return { results: db.query(sql).all(...(args as never[])) }; },
    async first() { sqlLog.push(sql); return db.query(sql).get(...(args as never[])) ?? null; },
    async run() { sqlLog.push(sql); db.query(sql).run(...(args as never[])); return { success: true }; },
  });
  return {
    prepare(sql: string) {
      return { bind: (...args: unknown[]) => make(sql, args), ...make(sql, []) };
    },
  };
}

const schema = readFileSync(join(root, "functions", "_sql", "schema.sql"), "utf-8");
for (const stmt of schema.split(";")) {
  const meaningful = stmt.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").trim();
  if (meaningful) db.run(stmt);
}

const TOKEN = "test-secret-token";
const DB = d1();
const waitTasks: Promise<unknown>[] = [];
function ctx(url: string, init?: RequestInit & { cookie?: string; country?: string }) {
  const headers = new Headers(init?.headers);
  if (init?.cookie) headers.set("Cookie", init.cookie);
  const request = new Request(url, { ...init, headers });
  // workerd Request has a cf object; attach an equivalent for testing
  if (init?.country) (request as unknown as { cf: { country: string } }).cf = { country: init.country };
  return {
    env: { DB, AUTH_TOKEN: TOKEN },
    request,
    waitUntil: (p: Promise<unknown>) => waitTasks.push(p),
  };
}
async function flushWaits() { await Promise.all(waitTasks.splice(0)); }

const BASE = "https://dash.example";
const utcToday = new Date().toISOString().slice(0, 10);
function addDays(s: string, n: number) {
  const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ── Seed data: 60 days, varied lifecycles (written directly; rebuild fixes first_seen) ──
// Non-zero hb/err/feat/country on core devices for quality/feature/geo assertions.
const ins = db.query(
  "INSERT OR REPLACE INTO pings (device_id, date, version, os, msg_count, first_seen, country, hb_count, err_count, feat_search, feat_tts, feat_mcp, feat_img) " +
  "VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, 0)"
);
const seed = (id: string, date: string, ver: string, os: string, mc: number, extras?: { cc?: string; hb?: number; er?: number; fs?: number; fm?: number }) =>
  ins.run(id, date, ver, os, mc, extras?.cc ?? "", extras?.hb ?? 0, extras?.er ?? 0, extras?.fs ?? 0, extras?.fm ?? 0);
const oses = ["win", "linux", "mac"];
for (let i = 59; i >= 0; i--) {
  const date = addDays(utcToday, -i);
  const ver = i > 20 ? "1.4.0" : "1.4.1";
  // Heavy daily user with full telemetry: country, 30 heartbeats (~300 min), errors, search/MCP
  for (let c = 0; c < 6; c++) seed("core-device-" + c + "-aaaaaaaaaaaa", date, ver, oses[c % 3], 25, { cc: c % 2 ? "US" : "CN", hb: 30, er: c === 0 ? 1 : 0, fs: 2, fm: c % 3 === 0 ? 1 : 0 });
  if (i > 30) for (let c = 0; c < 8; c++) seed("churned-device-" + c + "-bbbbbbbb", date, "1.4.0", oses[c % 3], 4); // churned 30 days ago (legacy client, no new telemetry)
  for (let n = 0; n < 2; n++) {
    const id = "newdev-" + date + "-" + n + "-cccccccc";
    seed(id, date, ver, oses[n % 3], n === 0 ? 3 : 0);                       // 2 new devices per day
    if (n === 0) for (const off of [1, 3, 7]) { const back = addDays(date, off); if (back <= utcToday) seed(id, back, ver, oses[0], 2); } // one returns on D+1/3/7
  }
}
// Resurrected devices: active 45 days ago, returned in last 3 days
for (let c = 0; c < 3; c++) {
  seed("resur-device-" + c + "-dddddddddddd", addDays(utcToday, -45), "1.4.0", "win", 2);
  seed("resur-device-" + c + "-dddddddddddd", addDays(utcToday, -1), "1.4.1", "win", 5);
}

// ── rebuild ──
console.log("[rebuild]");
{
  const resGet = await rebuildHandler(ctx(BASE + "/api/admin/rebuild?token=" + TOKEN, { method: "GET" }));
  check("GET rejected 405", resGet.status === 405);
  const res401 = await rebuildHandler(ctx(BASE + "/api/admin/rebuild?token=wrong", { method: "POST" }));
  check("bad token 401", res401.status === 401);
  const res = await rebuildHandler(ctx(BASE + "/api/admin/rebuild?token=" + TOKEN, { method: "POST" }));
  const body = await res.json();
  check("POST rebuild ok", res.status === 200 && body.ok === true, body);
  const bad = db.query("SELECT device_id FROM pings GROUP BY device_id HAVING SUM(first_seen) != 1").all();
  check("exactly one first_seen=1 row per device", bad.length === 0, bad.slice(0, 3));
  const days = db.query("SELECT COUNT(*) AS c FROM daily_summary").get() as { c: number };
  check("daily_summary rebuilt", days.c >= 59, days);
}

// ── ping ──
console.log("[ping]");
{
  let res = await pingHandler(ctx(BASE + "/ping?id=zz&d=" + utcToday));
  check("bad id 400", res.status === 400);
  res = await pingHandler(ctx(BASE + "/ping?id=abcdef0123456789abcdef01&d=2020-01-01"));
  check("past date clamped 400", res.status === 400);
  res = await pingHandler(ctx(BASE + "/ping?id=abcdef0123456789abcdef01&d=" + addDays(utcToday, 5)));
  check("future date clamped 400", res.status === 400);
  res = await pingHandler(ctx(BASE + "/ping?id=abcdef0123456789abcdef01&d=2026-13-45"));
  check("invalid calendar date 400", res.status === 400);

  const pingUrl = BASE + "/ping?id=abcdef0123456789abcdef01&d=" + utcToday + "&v=9.9.9&os=win&mc=5";
  res = await pingHandler(ctx(pingUrl));
  await flushWaits();
  check("new device ping persisted", res.status === 200 && (await res.json()).ok === true);
  const row = db.query("SELECT * FROM pings WHERE device_id = 'abcdef0123456789abcdef01'").get() as Record<string, unknown>;
  check("first_seen=1 / mc=5", row?.first_seen === 1 && row?.msg_count === 5, row);
  check("version_dist includes new version", (db.query("SELECT count FROM version_dist WHERE date = ? AND version = '9.9.9'").get(utcToday) as { count: number })?.count === 1);

  sqlLog.length = 0;
  res = await pingHandler(ctx(pingUrl)); // identical heartbeat
  await flushWaits();
  check("unchanged ping costs only 1 read", res.status === 200 && sqlLog.length === 1, sqlLog);

  sqlLog.length = 0;
  res = await pingHandler(ctx(pingUrl.replace("mc=5", "mc=9"))); // only mc changed
  await flushWaits();
  const hasVdRebuild = sqlLog.some((s) => s.includes("DELETE FROM version_dist"));
  check("mc increase updates summary but skips version_dist", res.status === 200 && !hasVdRebuild && sqlLog.length >= 3, sqlLog);
  res = await pingHandler(ctx(pingUrl.replace("mc=5", "mc=2"))); // mc decrease: MAX semantics, no-op
  await flushWaits();
  const mcRow = db.query("SELECT msg_count FROM pings WHERE device_id = 'abcdef0123456789abcdef01'").get() as { msg_count: number };
  check("mc decrease does not overwrite (stays 9)", mcRow.msg_count === 9, mcRow);

  // Extended telemetry: hb/er/feature counts + CF country
  const extUrl = pingUrl.replace("mc=5", "mc=9") + "&hb=3&er=1&fs=2&ft=1&fm=4&fi=1";
  sqlLog.length = 0;
  res = await pingHandler(ctx(extUrl, { country: "JP" }));
  await flushWaits();
  const extRow = db.query("SELECT country, hb_count, err_count, feat_search, feat_tts, feat_mcp, feat_img FROM pings WHERE device_id = 'abcdef0123456789abcdef01'").get() as Record<string, unknown>;
  check("extended telemetry persisted", extRow.country === "JP" && extRow.hb_count === 3 && extRow.err_count === 1 && extRow.feat_search === 2 && extRow.feat_tts === 1 && extRow.feat_mcp === 4 && extRow.feat_img === 1, extRow);
  check("hb/feat changes do not trigger summary rebuild", !sqlLog.some((s) => s.includes("daily_summary")) && !sqlLog.some((s) => s.includes("version_dist")), sqlLog);

  sqlLog.length = 0;
  res = await pingHandler(ctx(extUrl.replace("hb=3", "hb=4"), { country: "JP" })); // heartbeat-only +1
  await flushWaits();
  check("heartbeat-only costs 1 read + 1 write", sqlLog.length === 2, sqlLog);

  // Active minutes (am): persist, MAX monotonic, 1440 cap, priority over hb*10
  const amDev = "SELECT active_minutes, hb_count FROM pings WHERE device_id = 'abcdef0123456789abcdef01'";
  res = await pingHandler(ctx(extUrl.replace("hb=3", "hb=4") + "&am=25", { country: "JP" }));
  await flushWaits();
  let amRow = db.query(amDev).get() as Record<string, number>;
  check("am persisted", amRow.active_minutes === 25, amRow);
  res = await pingHandler(ctx(extUrl.replace("hb=3", "hb=4") + "&am=20", { country: "JP" }));
  await flushWaits();
  amRow = db.query(amDev).get() as Record<string, number>;
  check("am decrease does not overwrite (stays 25)", amRow.active_minutes === 25, amRow);
  res = await pingHandler(ctx(extUrl.replace("hb=3", "hb=4") + "&am=99999", { country: "JP" }));
  await flushWaits();
  amRow = db.query(amDev).get() as Record<string, number>;
  check("am clamped to 1440", amRow.active_minutes === 1440, amRow);
  // Duration CASE in stats: am=1440 & hb=4 must resolve to 1440 (not 40).
  const prio = db.query(
    "SELECT ROUND(AVG(CASE WHEN active_minutes > 0 THEN active_minutes * 1.0 WHEN hb_count > 0 THEN hb_count * 10.0 END), 0) AS m " +
    "FROM pings WHERE device_id = 'abcdef0123456789abcdef01'"
  ).get() as { m: number };
  check("duration prefers am over hb*10", prio.m === 1440, prio);
}

// ── stats ──
console.log("[stats]");
{
  let res = await statsHandler(ctx(BASE + "/api/stats?days=30"));
  check("unauthenticated 401", res.status === 401);
  res = await statsHandler(ctx(BASE + "/api/stats?days=30", { cookie: "dash_auth=" + TOKEN }));
  check("cookie auth succeeds", res.status === 200);
  const d = await res.json();

  const t = d.trends ?? [];
  check("trends 30-day contiguous zero-filled", t.length === 30 && t.every((r: { date: string }, i: number) => i === 0 || r.date === addDays(t[i - 1].date, 1)), t.length);
  check("KPI sanity", d.wau > 0 && d.mau >= d.wau && d.totalUsers > 0, { wau: d.wau, mau: d.mau, total: d.totalUsers });
  const osSum = d.osDist.win + d.osDist.mac + d.osDist.linux + d.osDist.other;
  const verSum = d.versions.reduce((s: number, v: { count: number }) => s + v.count, 0);
  check("osDist/versions sum matches totalUsers", osSum === d.totalUsers && verSum === d.totalUsers, { osSum, verSum, total: d.totalUsers });
  check("retention cohorts non-empty with D+1", d.retention.cohorts.length > 0 && d.retention.cohorts.some((c: { retention: Record<string, number> }) => c.retention[1] != null));
  check("weighted retention curve populated", d.avgRetention.d1 != null && d.avgRetention.d7 != null, d.avgRetention);

  const ga = d.growthAccounting ?? [];
  check("growth accounting non-empty with valid fields", ga.length >= 4 && ga.every((w: Record<string, number>) => w.newUsers >= 0 && w.churned >= 0 && w.retained >= 0), ga.length);
  check("growth accounting detects resurrected users", ga.some((w: { resurrected: number }) => w.resurrected > 0), ga.map((w: { resurrected: number }) => w.resurrected));
  const pc = d.powerCurve ?? [];
  const pcSum = pc.reduce((s: number, r: { devices: number }) => s + r.devices, 0);
  const distinct30 = (db.query("SELECT COUNT(DISTINCT device_id) AS c FROM pings WHERE date BETWEEN ? AND ?").get(addDays(utcToday, -29), utcToday) as { c: number }).c;
  check("PowerCurve device count reconciles", pcSum === distinct30, { pcSum, distinct30 });
  const st = d.stickinessTrend ?? [];
  check("stickiness trend populated and <=100", st.length > 0 && st.every((r: { dauMau: number; dauWau: number }) => r.dauMau <= 100 && r.dauWau <= 100), st.length);
  check("stickiness includes DAU/MAU counts", st.every((r: { dau: number; mau: number }) => r.dau > 0 && r.mau >= r.dau), st[0]);
  const cq = d.cohortQuality ?? [];
  check("cohort quality includes only matured weeks", cq.length > 0 && cq.every((r: { week: string }) => addDays(r.week, 12) <= d.filter.asOf), cq);

  // New telemetry aggregations
  const fu = d.featureUse ?? {};
  check("feature usage: search/MCP devices and valid base", fu.base > 0 && fu.search >= 6 && fu.mcp >= 1 && fu.chat > 0, fu);
  const qt = d.qualityTrend ?? [];
  check("quality trend: errors and duration estimate", qt.length > 0 && qt.some((r: { errs: number }) => r.errs > 0) && qt.some((r: { avg_minutes: number }) => r.avg_minutes === 300), qt.slice(-2));
  const cdist = d.countryDist ?? [];
  const cn = cdist.find((r: { country: string }) => r.country === "CN");
  const us = cdist.find((r: { country: string }) => r.country === "US");
  check("geo distribution: 3 core devices each for CN/US", cn?.count === 3 && us?.count === 3, cdist);
  const pt = d.prevTrends ?? [];
  check("period comparison: previous window equal length and adjacent", pt.length === t.length && addDays(pt[pt.length-1].date, 1) === t[0].date, { prev: pt.length, cur: t.length });

  // Filter combinations (bind alignment regression)
  for (const q of ["os=win", "version=1.4.1", "segment=new", "os=linux&version=1.4.1&segment=returning", "days=-5", "days=abc", "start=" + addDays(utcToday, -10) + "&end=" + utcToday]) {
    const r = await statsHandler(ctx(BASE + "/api/stats?" + q, { cookie: "dash_auth=" + TOKEN }));
    check("filter " + q + " -> 200", r.status === 200, r.status);
  }
}

// ── purge (fake new-user cleanup) ──
// Two criteria: (1) dev versions (0.1.0-beta / 1.6.0), (2) single-day zero-activity devices (minAgeDays=0 by default).
console.log("[purge]");
{
  const old20 = addDays(utcToday, -20);
  // Fake A: 0.1.0-beta, today, zero activity -> matched by version
  ins.run("fake-dev-a-0001-aaaaaaaaaaaa", utcToday, "0.1.0-beta", "win", 0, "", 0, 0, 0, 0);
  // Fake B: 1.6.0, today with messages -> matched by version
  ins.run("fake-dev-b-0002-aaaaaaaaaaaa", utcToday, "1.6.0", "win", 3, "", 0, 0, 0, 0);
  // Fake C: normal version, 20 days ago, single-day zero activity -> matched by heuristic
  ins.run("fake-dev-c-0003-aaaaaaaaaaaa", old20, "1.4.1", "win", 0, "", 0, 0, 0, 0);
  // Fake D: today's single-day zero-activity device -> matched (minAgeDays=0)
  ins.run("fake-dev-d-0004-aaaaaaaaaaaa", utcToday, "1.4.1", "win", 0, "", 0, 0, 0, 0);
  // Keep E: 20 days ago, single-day but sent messages -> protected
  ins.run("real-dev-e-0005-aaaaaaaaaaaa", old20, "1.4.1", "win", 7, "", 2, 0, 1, 0);
  // Keep F: today, single-day but sent messages -> protected
  ins.run("real-dev-f-0006-aaaaaaaaaaaa", utcToday, "1.4.1", "win", 5, "", 1, 0, 0, 0);

  const alive = (id: string) => (db.query("SELECT COUNT(*) AS c FROM pings WHERE device_id = ?").get(id) as { c: number }).c;
  const base = BASE + "/api/admin/purge?token=" + TOKEN;
  let res = await purgeHandler(ctx(base, { method: "GET" }));
  check("purge GET rejected 405", res.status === 405);
  res = await purgeHandler(ctx(BASE + "/api/admin/purge?token=wrong", { method: "POST" }));
  check("purge bad token 401", res.status === 401);
  res = await purgeHandler(ctx(base + "&versions=&heuristic=0", { method: "POST" }));
  check("both criteria disabled -> 400", res.status === 400);

  // dry-run: read-only; seeded newdev-*-1 (mc=0, single-day) also match heuristic.
  res = await purgeHandler(ctx(base, { method: "POST" }));
  const dry = await res.json();
  check("purge dry-run default versions include both dev versions", dry.criteria?.versions?.join(",") === "0.1.0-beta,1.6.0", dry.criteria);
  check("purge defaults to minAgeDays=0", dry.criteria?.minAgeDays === 0 && dry.criteria?.cutoff === utcToday, dry.criteria);
  check("purge dry-run reports counts for both criteria", dry.dryRun === true && dry.byCriteria?.version === 2 && dry.byCriteria?.oneDayOld >= 2, dry.byCriteria);
  check("purge dry-run does not modify DB", alive("fake-dev-a-0001-aaaaaaaaaaaa") === 1 && alive("fake-dev-d-0004-aaaaaaaaaaaa") === 1);
  const sampleSet = new Set(dry.sample ?? []);
  check("purge dry-run returns unique sample", (dry.sample ?? []).length > 0 && sampleSet.size === (dry.sample ?? []).length, dry.sample?.length);
  check("purge dry-run reports extraIfNoIdle", dry.extraIfNoIdle >= 2, dry.extraIfNoIdle);

  // commit: delete + rebuild; 4 fake devices deleted, 2 active controls kept.
  res = await purgeHandler(ctx(base + "&commit=1", { method: "POST" }));
  const done = await res.json();
  check("purge commit count matches dry-run", done.dryRun === false && done.purgedDevices === dry.matchedDevices, { done: done.purgedDevices, dry: dry.matchedDevices });
  check("all 4 fake devices deleted after purge",
    alive("fake-dev-a-0001-aaaaaaaaaaaa") === 0 && alive("fake-dev-b-0002-aaaaaaaaaaaa") === 0
    && alive("fake-dev-c-0003-aaaaaaaaaaaa") === 0 && alive("fake-dev-d-0004-aaaaaaaaaaaa") === 0);
  check("idle guard keeps older single-day device with messages", alive("real-dev-e-0005-aaaaaaaaaaaa") === 1);
  check("idle guard keeps today single-day device with messages", alive("real-dev-f-0006-aaaaaaaaaaaa") === 1);
  check("core daily user untouched", alive("core-device-0-aaaaaaaaaaaa") === 60, alive("core-device-0-aaaaaaaaaaaa"));

  // minAgeDays=10 protects today's zero-activity device
  ins.run("fake-dev-g-0007-aaaaaaaaaaaa", utcToday, "1.4.1", "win", 0, "", 0, 0, 0, 0);
  res = await purgeHandler(ctx(base + "&versions=&minAgeDays=10&commit=1", { method: "POST" }));
  const done2 = await res.json();
  check("minAgeDays=10 keeps today zero-activity device", done2.criteria?.minAgeDays === 10 && alive("fake-dev-g-0007-aaaaaaaaaaaa") === 1, done2.criteria);

  // heuristic=0 deletes by version only
  ins.run("fake-dev-h-0008-aaaaaaaaaaaa", utcToday, "1.6.0", "win", 0, "", 0, 0, 0, 0);
  res = await purgeHandler(ctx(base + "&heuristic=0&commit=1", { method: "POST" }));
  const done3 = await res.json();
  check("purge heuristic=0 deletes by version only", done3.purgedDevices === 1 && alive("fake-dev-g-0007-aaaaaaaaaaaa") === 1, done3);

  // empty versions + heuristic deletes remaining g
  res = await purgeHandler(ctx(base + "&versions=&commit=1", { method: "POST" }));
  const done4 = await res.json();
  check("empty versions deletes by heuristic only", done4.byCriteria?.version === 0 && alive("fake-dev-g-0007-aaaaaaaaaaaa") === 0, done4.byCriteria);

  // Clean up leftovers
  db.query("DELETE FROM pings WHERE device_id LIKE 'fake-dev-%' OR device_id LIKE 'real-dev-%'").run();
}

// ── dashboard ──
console.log("[dashboard]");
{
  let res = await dashHandler(ctx(BASE + "/dashboard"));
  check("unauthenticated 401", res.status === 401);
  res = await dashHandler(ctx(BASE + "/dashboard?token=" + TOKEN));
  const setCookie = res.headers.get("Set-Cookie") ?? "";
  check("token exchanges for 302 + HttpOnly cookie", res.status === 302 && setCookie.includes("HttpOnly") && !(res.headers.get("Location") ?? "").includes("token"), { loc: res.headers.get("Location"), setCookie });
  res = await dashHandler(ctx(BASE + "/dashboard", { cookie: "dash_auth=" + TOKEN }));
  check("cookie loads dashboard page", res.status === 200);
  const html = await res.text();
  check("CSP header present with nonce", (res.headers.get("Content-Security-Policy") ?? "").includes("'nonce-"));
  check("nonce injected into template", !html.includes("__NONCE__") && /<script nonce="[a-f0-9]{32}">/.test(html));
  check("chart.js has SRI", html.includes('integrity="sha384-'));

  check("new sections and charts mounted", html.includes("Features & Quality") && html.includes("renderQuality") && html.includes("cmp-toggle") && html.includes("geo-pie") && html.includes("user-pager"), null);
  check("today bucket removed", !html.includes('data-d="1"'));

  const m = html.match(/<script nonce="[a-f0-9]{32}">([\s\S]*?)<\/script>/);
  check("extracted inline script", !!m);
  if (m) {
    try { new Function(m[1]); check("inline JS compiles cleanly", true); }
    catch (e) { check("inline JS compiles cleanly", false, String(e)); }
  }
}

console.log(failures === 0 ? "\nALL PASS" : "\n" + failures + " FAILURES");
process.exit(failures === 0 ? 0 : 1);
