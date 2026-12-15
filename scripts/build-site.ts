#!/usr/bin/env tsx
// Builds the entire agentability.org static site into dist-static/.
// No server, no functions, no billing: the observatory of the agentic web.

import fsp from "node:fs/promises";
import fs from "node:fs";
import vm from "node:vm";
import { createHash } from "node:crypto";
import path from "node:path";
import { rootDomain, hostOf } from "./lib/domains";
import { GUIDES, type GuideContext } from "./lib/guides";
import { isWalled } from "./lib/evaluate-site";
import { fixFor as sharedFixFor } from "./lib/fixes";

const REPO_ROOT = path.resolve(__dirname, "..");
// Pages load /check.js?v=<content hash>, so a changed script reaches visitors at once instead of
// after the hour the CDN and browsers cache it for.
const WEBMCP_JS_SRC = `/webmcp.js?v=${createHash("sha256").update(fs.readFileSync(path.join(REPO_ROOT, "scripts/site/webmcp.js"))).digest("hex").slice(0, 10)}`;
const CHECK_JS_SRC = `/check.js?v=${createHash("sha256").update(fs.readFileSync(path.join(REPO_ROOT, "scripts/site/check.js"))).digest("hex").slice(0, 10)}`;
const APP_JS_SRC = `/app.js?v=${createHash("sha256").update(fs.readFileSync(path.join(REPO_ROOT, "scripts/site/app.js"))).digest("hex").slice(0, 10)}`;
const SUMMARY_PATH = path.join(REPO_ROOT, "data/index/summary.json");
const COMMERCE_PATH = path.join(REPO_ROOT, "data/index/commerce.json");
// Hand review of those verdicts, kept separate so commerce.json stays exactly
// what the classifier returned — the same arrangement as the content filter.
const COMMERCE_OVERRIDES_PATH = path.join(REPO_ROOT, "data/index/commerce-overrides.json");
// The porn/piracy/gambling verdicts build-panel.ts caches. Page generation has
// to honour them too — see the comment at the site-report loop.
const VERDICTS_PATH = path.join(REPO_ROOT, "data/index/classification.json");
// Hand review of those verdicts, kept separate so classification.json stays
// exactly what the model returned and the corrections are auditable too.
const OVERRIDES_PATH = path.join(REPO_ROOT, "data/index/classification-overrides.json");

function readVerdicts(): Record<string, string> {
  const base: Record<string, string> = fs.existsSync(VERDICTS_PATH)
    ? JSON.parse(fs.readFileSync(VERDICTS_PATH, "utf8"))
    : {};
  if (fs.existsSync(OVERRIDES_PATH)) {
    const over = JSON.parse(fs.readFileSync(OVERRIDES_PATH, "utf8")) as Record<string, { verdict?: string }>;
    for (const [domain, entry] of Object.entries(over)) {
      if (domain.startsWith("_") || !entry?.verdict) continue;
      base[domain] = entry.verdict;
    }
  }
  return base;
}
const RESULTS_DIR = path.join(REPO_ROOT, "data/index/results");
const WEBMCP_PATH = path.join(REPO_ROOT, "data/index/webmcp.json");
type WebMcpTool = { name: string; readOnly: boolean; consequential: boolean; untrusted: boolean };
type WebMcpSite = { domain: string; outcome: "tools" | "none" | "walled" | "failed"; status: number | null; tools: WebMcpTool[] };
type WebMcpScan = { generatedAt: string; chrome: string; method: string; sites: WebMcpSite[] };
// The weekly browser scan (scripts/run-webmcp.ts). Reported, never scored.
const WEBMCP: WebMcpScan | null = fs.existsSync(WEBMCP_PATH) ? JSON.parse(fs.readFileSync(WEBMCP_PATH, "utf8")) : null;
const webMcpTools = (domain: string): WebMcpTool[] => WEBMCP?.sites.find((x) => x.domain === domain && x.outcome === "tools")?.tools ?? [];
const WEBMCP_SITES = new Set((WEBMCP?.sites ?? []).filter((x) => x.outcome === "tools").map((x) => x.domain));
const HISTORY_DIR = path.join(REPO_ROOT, "data/index/history");
const EPISODES_DIR = path.join(REPO_ROOT, "data/fieldtest/episodes");
const LOGOS_DIR = path.join(REPO_ROOT, "data/logos");
const LOGOS_MANIFEST = path.join(LOGOS_DIR, "manifest.json");
const OUT = path.join(REPO_ROOT, "dist-static");
const SITE = "https://agentability.org";
// Anyone can ask for a site to be scored. The form prefills the title; the
// filter box on /ai-index/ appends the domain someone just failed to find.
const ISSUE_NEW = "https://github.com/khalidsaidi/agentability/issues/new?template=audit-request.yml";
const INDEXNOW_KEY = "4e1abda486c0a02493e7b6520d2ae99b";
// Bump when evergreen copy (methodology, docs, support, privacy) changes; it feeds sitemap lastmod.
const SITE_CONTENT_UPDATED = "2026-12-13";
// A daily feed that carries every episode ever grows without bound and readers
// re-download it on every poll. Thirty is roughly a month of the show.
const FEED_ITEMS = 30;
const OG_IMAGE = path.join(REPO_ROOT, "assets/og.png");
// Episodes recorded before producerModel existed (Aug–Sep 2026) were produced by Opus 5.
const LEGACY_PRODUCER_MODEL = "claude-opus-5";

// Meta descriptions stay within 160 characters: Bing Webmaster Tools flags longer ones as an
// error, and Google cuts the snippet there anyway. The core always goes in; optional sentences
// follow in order while they fit. Checked 2026-12-07: no query that reaches any page depends on
// a word found only in its description (every one is also in the title or body).
const DESCRIPTION_MAX = 160;
function fitDescription(core: string, ...optional: Array<string | false | null | undefined>): string {
  let out = core.trim();
  for (const piece of optional) {
    if (!piece) continue;
    const next = `${out} ${piece.trim()}`;
    if (next.length <= DESCRIPTION_MAX) out = next;
  }
  return out.length <= DESCRIPTION_MAX ? out : `${out.slice(0, DESCRIPTION_MAX - 1).replace(/\s+\S*$/, "")}…`;
}

function esc(v: unknown): string {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function scoreColor(score: number): string {
  if (score >= 70) return "#46e094";
  if (score >= 55) return "#ffd028";
  return "#ff6058";
}

function notificationControls(topics: Array<"fieldtest" | "index">): string {
  const labels = { fieldtest: "Field Test alerts", index: "Index alerts" };
  return `<div class="app-settings">${topics.map((topic) => `<button type="button" data-push-topic="${topic}" data-push-label="${labels[topic]}" aria-pressed="false" disabled>${labels[topic]} off</button>`).join(" ")}
<span data-push-status role="status"></span></div>`;
}

// What this site has to do about each check it did not pass. The advice lives in
// scripts/lib/fixes.ts, shared with the instant check; here it becomes HTML.
function fixFor(domain: string, c: { id: string; title: string; status: string; detail: string }, robots: Array<{ bot: string; policy: string }>): string | null {
  const text = sharedFixFor(domain, c, robots);
  return text === null ? null : esc(text).replace(/`([^`]+)`/g, "<code>$1</code>");
}

// An embeddable badge per audited site. This is the only distribution channel
// here that compounds: a company that scores well puts it on their own page,
// and that is a link back plus a billboard we did not have to ask for.
function badgeSvg(domain: string, score: number, grade: string): string {
  const label = "AI-READY";
  const value = `${score}/100`;
  const lw = 72;
  const rw = Math.round(18 + value.length * 7.4);
  const w = lw + rw;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${label}: ${value}">
<title>${esc(domain)} scores ${score} out of 100 (grade ${esc(grade)}) for AI-agent readiness</title>
<linearGradient id="g" x2="0" y2="100%"><stop offset="0" stop-color="#fff" stop-opacity=".12"/><stop offset="1" stop-opacity=".12"/></linearGradient>
<clipPath id="r"><rect width="${w}" height="20" rx="4" fill="#fff"/></clipPath>
<g clip-path="url(#r)">
<rect width="${lw}" height="20" fill="#1c1e27"/>
<rect x="${lw}" width="${rw}" height="20" fill="${scoreColor(score)}"/>
<rect width="${w}" height="20" fill="url(#g)"/>
</g>
<g font-family="Verdana,DejaVu Sans,Geneva,sans-serif" font-size="11" text-anchor="middle">
<text x="${lw / 2}" y="14" fill="#eceef5" font-weight="600">${label}</text>
<text x="${lw + rw / 2}" y="14" fill="#15161d" font-weight="700">${value}</text>
</g>
</svg>
`;
}

function shell(opts: { title: string; description: string; canonicalPath: string; body: string; jsonLd?: object; noindex?: boolean }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="google-site-verification" content="UwlyIMgY4AbelS-xVcScH18Jmk1-ojfzvD3vZOi1vTk">
<title>${esc(opts.title)}</title>
<meta name="description" content="${esc(opts.description)}">
${opts.noindex ? '<meta name="robots" content="noindex, follow">\n' : ""}<link rel="canonical" href="${SITE}${opts.canonicalPath}">
<link rel="alternate" type="application/rss+xml" title="The Agent Field Test — daily episodes" href="${SITE}/feed.xml">
<link rel="icon" type="image/png" sizes="48x48" href="/icon-48.png">
<link rel="icon" type="image/png" sizes="32x32" href="/icon-32.png">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta property="og:title" content="${esc(opts.title)}">
<meta property="og:description" content="${esc(opts.description)}">
<meta property="og:url" content="${SITE}${opts.canonicalPath}">
<meta property="og:type" content="${opts.canonicalPath.startsWith("/fieldtest/2") || opts.canonicalPath.startsWith("/guides/") ? "article" : "website"}">
<meta property="og:site_name" content="Agentability">
<meta property="og:image" content="${SITE}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Agentability — we send an AI agent to run your errands on the real web, then publish everything">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${SITE}/og.png">
<meta name="theme-color" content="#191a20" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0f1014" media="(prefers-color-scheme: dark)">
<script src="${APP_JS_SRC}" defer></script>
${opts.jsonLd ? `<script type="application/ld+json">${JSON.stringify(opts.jsonLd)}</script>` : ""}
<script>
// content_group is a native GA4 reporting dimension — it groups every page by kind
// without needing a custom dimension, so reports split home/episode/guide/report.
var p = location.pathname;
var ag = p === '/' ? 'home'
  : /^\\/fieldtest\\/\\d/.test(p) ? 'episode'
  : p.indexOf('/fieldtest') === 0 ? 'episode_index'
  : p.indexOf('/guides/') === 0 && p !== '/guides/' ? 'guide'
  : p.indexOf('/ai-index/site/') === 0 ? 'site_report'
  : p.indexOf('/ai-index') === 0 ? 'index'
  : 'other';
window.__agPageType = ag;
// Our own cookieless counter (functions/src/hits.ts): path and referring site only, no ID.
try {
  var hit = JSON.stringify({ p: location.pathname, r: document.referrer });
  if (!(navigator.sendBeacon && navigator.sendBeacon('/api/hit', hit))) {
    fetch('/api/hit', { method: 'POST', body: hit, keepalive: true }).catch(function () {});
  }
} catch (e) {}
// Google Analytics is on unless the visitor turned it off in Settings.
var analyticsOff = false;
try { analyticsOff = localStorage.getItem('agentability-analytics') === 'off'; } catch (e) {}
try {
  if (!analyticsOff) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    gtag('consent', 'default', { analytics_storage: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
    gtag('js', new Date());
    gtag('config', 'G-55RKNLGPNT', { content_group: ag, page_type: ag, page_location: location.origin + location.pathname, allow_google_signals: false, allow_ad_personalization_signals: false });
    var analytics = document.createElement('script');
    analytics.async = true;
    analytics.src = 'https://www.googletagmanager.com/gtag/js?id=G-55RKNLGPNT';
    document.head.append(analytics);
  }
} catch (e) {}
</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,700;12..96,800&family=Spline+Sans+Mono:wght@400;600&display=swap" rel="stylesheet">
<style>
  :root {
    --stage: #0f1014; --panel: #16171d; --panel-2: #1c1d25; --line: #272935;
    --ink: #f2f1ea; --dim: #9a9daf;
    --hazard: #ffd028; --win: #46e094; --alert: #ff6058; --link: #9db8ff;
    --display: "Bricolage Grotesque", ui-sans-serif, system-ui, sans-serif;
    --mono: "Spline Sans Mono", ui-monospace, "SF Mono", Menlo, monospace;
  }
  * { box-sizing: border-box; margin: 0; }
  html { scroll-behavior: smooth; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--stage); line-height: 1.6; }
  ::selection { background: var(--hazard); color: #111; }
  :focus-visible { outline: 2px solid var(--hazard); outline-offset: 2px; border-radius: 4px; }
  .wrap { max-width: 1020px; margin: 0 auto; padding: 26px 20px 72px; }
  header.top { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 40px; }
  .brand { font-family: var(--display); font-weight: 800; font-size: 1.12rem; color: var(--ink); text-decoration: none; letter-spacing: -.01em; }
  .brand span { background: var(--hazard); color: #111; padding: 0 5px; border-radius: 5px; margin-left: 1px; }
  nav.top { display: flex; gap: 4px; flex-wrap: wrap; }
  nav.top a { padding: 6px 12px; font-size: .85rem; font-weight: 600; color: var(--dim); text-decoration: none; border-radius: 999px; transition: color .15s, background .15s; }
  nav.top a:hover { color: var(--ink); background: var(--panel-2); }
  nav.top a.nav-check { color: #111; background: var(--hazard); }
  nav.top a.nav-check:hover { color: #111; background: var(--hazard); filter: brightness(1.08); }
  .chk-home { margin-top: 26px; align-items: center; }
  .chk-home label { flex: 1 0 100%; font-family: var(--display); font-weight: 700; font-size: 1.02rem; color: var(--ink); }
  h1 { font-family: var(--display); font-weight: 800; font-size: clamp(2rem, 5.4vw, 3.6rem); line-height: 1.04; letter-spacing: -.02em; margin: 10px 0 18px; text-wrap: balance; max-width: 20ch; }
  h2 { font-family: var(--display); font-weight: 700; font-size: clamp(1.2rem, 2.6vw, 1.55rem); letter-spacing: -.01em; margin: 52px 0 14px; }
  a { color: var(--link); text-decoration-thickness: 1px; text-underline-offset: 3px; }
  a:hover { color: var(--ink); }
  .hl { background: var(--hazard); color: #111; padding: 0 .14em; border-radius: .12em; display: inline-block; transform: rotate(-1deg); }
  .lede { color: var(--dim); max-width: 64ch; font-size: 1.05rem; }
  .lede b, .lede a { color: var(--ink); }
  .eyebrow, .chip { display: inline-flex; align-items: center; gap: 7px; font-family: var(--mono); font-size: .72rem; font-weight: 600; letter-spacing: .08em; text-transform: uppercase; color: var(--dim); }
  .chip { padding: 3px 10px; border: 1px solid var(--line); border-radius: 999px; background: var(--panel); white-space: nowrap; text-transform: none; letter-spacing: .02em; }
  .chip a { color: inherit; }
  .chip.paradox { border-color: rgba(255,96,88,.5); color: var(--alert); }
  .chip.closed { background: var(--hazard); border-color: var(--hazard); color: #111; font-weight: 700; }
  .live { width: 8px; height: 8px; border-radius: 50%; background: var(--win); box-shadow: 0 0 0 0 rgba(70,224,148,.5); }
  @media (prefers-reduced-motion: no-preference) {
    .live { animation: pulse 2.2s ease-out infinite; }
    @keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(70,224,148,.55); } 70% { box-shadow: 0 0 0 9px rgba(70,224,148,0); } 100% { box-shadow: 0 0 0 0 rgba(70,224,148,0); } }
    .rise { opacity: 0; transform: translateY(18px); animation: rise .65s cubic-bezier(.2,.75,.25,1) forwards; }
    .rise.d1 { animation-delay: .07s; } .rise.d2 { animation-delay: .16s; } .rise.d3 { animation-delay: .26s; } .rise.d4 { animation-delay: .38s; }
    @keyframes rise { to { opacity: 1; transform: none; } }
  }
  /* ticker */
  .ticker { margin: 34px -20px 0; border-block: 1px solid var(--line); overflow: hidden; }
  .ticker-track { display: inline-flex; gap: 0; white-space: nowrap; padding: 9px 0; }
  .ticker-track span { font-family: var(--mono); font-size: .74rem; letter-spacing: .1em; text-transform: uppercase; color: var(--dim); padding: 0 1.4rem; }
  .ticker-track span b { color: var(--hazard); font-weight: 600; }
  @media (prefers-reduced-motion: no-preference) {
    .ticker-track { animation: tick 36s linear infinite; }
    @keyframes tick { to { transform: translateX(-50%); } }
  }
  /* the scoreboard: one loud number, then the whole episode in a strip */
  .board { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 14px 40px; margin: 30px 0 0; }
  .board .score { font-family: var(--display); font-weight: 800; font-size: clamp(4rem, 10.5vw, 7rem); line-height: .8; letter-spacing: -.045em; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .board .score i { font-style: normal; color: #4a4d5c; }
  .board .caption { display: block; font-family: var(--mono); font-size: .74rem; font-weight: 600; letter-spacing: .1em; text-transform: uppercase; color: var(--dim); margin-top: 16px; }
  /* result strip: one cell per errand, in the order they aired, named by the site it ran against */
  .stripwrap { margin-top: 22px; }
  /* one row on a wide screen; wraps to a grid rather than crushing the names on a phone */
  .strip { display: flex; flex-wrap: wrap; gap: 4px; }
  .strip a { flex: 1 1 84px; min-width: 0; height: 82px; border-radius: 7px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
    padding: 7px; font-family: var(--mono); font-size: .68rem; font-weight: 600; color: var(--ink); text-decoration: none; transition: transform .15s;
    border: 1px solid transparent; }
  .strip a > span { display: flex; align-items: baseline; gap: 4px; max-width: 100%; min-width: 0; }
  /* a white chip behind the mark so any brand colour reads on green and on yellow.
     At 20px the marks disappeared into the green; they need room and a shadow to lift. */
  .logo { flex: none; width: 30px; height: 30px; object-fit: contain; background: #fff; border-radius: 8px; padding: 4px;
    box-shadow: 0 1px 4px rgba(0,0,0,.3); }
  .logo.sm { width: 16px; height: 16px; border-radius: 4px; padding: 1px; align-self: center; }
  .logo.mark { display: inline-flex; align-items: center; justify-content: center; font-family: var(--display); font-weight: 800; font-size: .82rem; line-height: 1; color: #4a4d5c; }
  .logo.sm.mark { font-size: .66rem; }
  .strip a .b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .strip a em { flex: none; font-style: normal; opacity: .55; }
  .strip a:hover { transform: translateY(-4px); }
  /* Solid swatches for the legend; the cells themselves are tinted, because ten
     blocks of full-strength green drowned the brand marks sitting on them. */
  .o-completed { background: var(--win); }
  .o-partial { background: var(--hazard); }
  .o-failed { background: var(--alert); }
  .strip a.o-completed { background: rgba(70,224,148,.13); border-color: rgba(70,224,148,.45); box-shadow: inset 0 3px 0 var(--win); }
  .strip a.o-partial { background: rgba(255,208,40,.13); border-color: rgba(255,208,40,.45); box-shadow: inset 0 3px 0 var(--hazard); }
  .strip a.o-failed { background: rgba(255,96,88,.13); border-color: rgba(255,96,88,.5); box-shadow: inset 0 3px 0 var(--alert); }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 18px; margin-top: 11px; font-family: var(--mono); font-size: .72rem; letter-spacing: .04em; color: var(--dim); }
  .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 7px; vertical-align: 0; }
  .runline { margin: 0 0 8px; font-family: var(--mono); font-size: .78rem; letter-spacing: .04em; color: var(--dim); }
  .runline b { color: var(--ink); font-weight: 600; }
  /* index figures: same data, deliberately not the same shape as the scoreboard */
  /* a grid, not a flex row: five figures used to wrap 4 + 1 and orphan the last one */
  .figs { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 18px 24px; margin-top: 20px; }
  .fig b { display: block; font-family: var(--display); font-weight: 800; font-size: 2rem; line-height: 1.05; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
  .fig small { font-family: var(--mono); font-size: .7rem; letter-spacing: .06em; text-transform: uppercase; color: var(--dim); }
  /* grade spread: with 1,200+ sites the ranking ties at the top, so show the shape instead */
  .dist { display: flex; height: 18px; border-radius: 5px; overflow: hidden; background: #22242e; margin-top: 20px; }
  .dist span { display: block; min-width: 2px; }
  .dist-key { display: flex; flex-wrap: wrap; gap: 8px 22px; margin: 12px 0 0; padding: 0; list-style: none;
    font-family: var(--mono); font-size: .74rem; letter-spacing: .04em; color: var(--dim); }
  .dist-key i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 7px; }
  .dist-key b { color: var(--ink); font-weight: 700; font-variant-numeric: tabular-nums; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
  /* 1,215 rows and no way to find your own site — the commonest reason anyone opens this page */
  .lookup { display: flex; align-items: center; gap: 12px; margin-top: 22px; }
  .lookup input { flex: 1 1 auto; min-width: 0; max-width: 420px; padding: 11px 14px; border-radius: 9px;
    border: 1px solid var(--line); background: var(--panel); color: var(--ink);
    font-family: var(--mono); font-size: .88rem; }
  .lookup input:focus { outline: none; border-color: var(--win); box-shadow: 0 0 0 3px rgba(70,224,148,.15); }
  .lookup input::placeholder { color: #6a6d7e; }
  .lookup span { font-family: var(--mono); font-size: .76rem; letter-spacing: .04em; color: var(--dim); }
  /* Commerce view: a stat strip and two chip variants the main index does not use. */
  .meter2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(132px, 1fr)); gap: 1px;
    background: var(--line); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; margin-top: 24px; }
  .meter2 div { background: var(--panel); padding: 14px 15px; min-width: 0; }
  .meter2 b { display: block; font-family: var(--mono); font-size: 1.2rem; font-variant-numeric: tabular-nums; }
  .meter2 span { display: block; font-size: .74rem; color: var(--dim); margin-top: 3px; text-wrap: balance; }
  .chip.ucp { background: rgba(70,224,148,.14); border-color: rgba(70,224,148,.45); color: var(--win); }
  .chip.dim { color: var(--dim); }
  /* "We audit anyone who asks" only counts if it is said where people look. */
  .askline { margin: 10px 0 0; font-size: .85rem; color: var(--dim); }
  /* On a phone a score table is wider than the screen. Let the table scroll
     sideways inside itself instead of making the whole page scroll. */
  @media (max-width: 640px) { table { display: block; overflow-x: auto; -webkit-overflow-scrolling: touch; } }
  /* instant check */
  .chk-form { display: flex; flex-wrap: wrap; gap: 10px; margin: 22px 0 6px; }
  .chk-form input { flex: 1 1 220px; min-width: 0; max-width: 420px; padding: 11px 14px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--ink); font-size: 1rem; }
  .chk-form input:focus { outline: none; border-color: var(--win); }
  .chk-form button, .chk-btn { font-family: var(--display); font-weight: 700; font-size: 1rem; background: var(--hazard); color: #111; border: 0; border-radius: 999px; padding: 11px 20px; cursor: pointer; }
  .chk-form button[disabled], .chk-btn[disabled] { opacity: .55; cursor: wait; }
  .chk-out { margin: 16px 0 8px; padding: 16px 18px; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
  .chk-head { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
  .chk-score { font-family: var(--display); font-weight: 800; font-size: 2.6rem; line-height: 1; font-variant-numeric: tabular-nums; }
  .chk-of { color: var(--dim); margin-right: 12px; }
  .chk-who { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; overflow-wrap: anywhere; }
  .chk-list { list-style: none; padding: 0; margin: 14px 0 0; }
  .chk-list li { border-top: 1px solid var(--line); padding: 9px 0; }
  .chk-row { display: flex; gap: 10px; align-items: baseline; }
  .chk-id { font-family: var(--mono); font-size: .72rem; color: var(--dim); min-width: 22px; }
  .chk-title { flex: 1; font-weight: 600; }
  .chk-pts { font-family: var(--mono); font-size: .8rem; font-variant-numeric: tabular-nums; }
  .chk-pass .chk-pts { color: var(--win); } .chk-warn .chk-pts { color: var(--hazard); } .chk-fail .chk-pts { color: var(--alert); }
  .chk-detail { margin: 3px 0 0 32px; color: var(--dim); font-size: .88rem; overflow-wrap: anywhere; }
  .chk-foot, .chk-wait, .chk-err { margin: 12px 0 0; font-size: .88rem; color: var(--dim); }
  .chk-err { color: var(--ink); }
  .chk-cmp { margin: 10px 0 0; color: var(--dim); } .chk-cmp b { color: var(--ink); }
  .chk-fix { margin: 6px 0 0 32px; font-size: .88rem; color: var(--ink); overflow-wrap: anywhere; }
  .chk-fix code, .chk-detail code { font-family: var(--mono); font-size: .86em; background: var(--panel-2); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; }
  .chk-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; }
  .chk-copy { font-family: var(--display); font-weight: 700; font-size: .9rem; color: var(--ink); background: none; border: 1px solid #3a3d4d; border-radius: 999px; padding: 9px 16px; cursor: pointer; }
  .chk-copy:hover { border-color: var(--ink); }
  .askline a { color: var(--win); }
  /* The remedy for each failed check, and the score's own history. These are what
     make a report page worth opening; without them it is a number and a template. */
  .fixes { margin: 18px 0 0; padding: 0 0 0 1.1em; }
  .fixes li { margin-bottom: 16px; padding-left: 6px; }
  .fixes li b { color: var(--ink); }
  .fixes .pts { font-family: var(--mono); font-size: .72rem; color: var(--dim); margin-left: 10px; }
  .fixes li p { margin: 5px 0 0; color: var(--dim); }
  .fixes code { font-family: var(--mono); font-size: .86em; background: var(--panel); border: 1px solid var(--line);
    border-radius: 4px; padding: 1px 5px; color: var(--ink); overflow-wrap: anywhere; }
  .spark { display: flex; align-items: flex-end; gap: 10px; margin-top: 18px; flex-wrap: wrap; }
  .spark span { display: flex; flex-direction: column; align-items: center; justify-content: flex-end;
    min-width: 48px; height: 96px; }
  .spark i { display: block; width: 24px; border-radius: 3px 3px 0 0; }
  .spark b { font-family: var(--mono); font-size: .76rem; margin-top: 5px; font-variant-numeric: tabular-nums; }
  .spark em { font-family: var(--mono); font-size: .66rem; font-style: normal; color: var(--dim); letter-spacing: .04em; }
  /* Embeddable badge: the snippet has to be grabbable in one click. */
  .badgeshow { margin: 18px 0 20px; }
  .snipl { font-family: var(--mono); font-size: .7rem; letter-spacing: .12em; text-transform: uppercase;
    color: var(--dim); margin: 14px 0 6px; }
  .snip { width: 100%; max-width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--line); background: var(--panel); color: var(--ink);
    font-family: var(--mono); font-size: .78rem; }
  .snip:focus { outline: none; border-color: var(--win); }
  /* tables */
  table { width: 100%; border-collapse: collapse; margin-top: 14px; font-size: .92rem; }
  th { text-align: left; font-family: var(--mono); font-size: .68rem; text-transform: uppercase; letter-spacing: .1em; color: var(--dim); padding: 8px; border-bottom: 1px solid var(--line); }
  td { padding: 10px 8px; border-bottom: 1px solid #1d1f28; vertical-align: top; }
  tr:hover td { background: rgba(255,255,255,.018); }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .bar { display: inline-block; width: 76px; height: 7px; border-radius: 4px; background: #22242e; vertical-align: middle; margin-right: 8px; }
  .bar > span { display: block; height: 100%; border-radius: 4px; }
  .status-pass { color: var(--win); font-weight: 600; }
  .status-warn { color: var(--hazard); font-weight: 600; }
  .status-fail { color: var(--alert); font-weight: 600; }
  .status-skip { color: #565968; }
  .cta { margin-top: 30px; padding: 18px 20px; border: 1px dashed #3a3d4d; border-radius: 16px; font-size: .93rem; color: var(--dim); }
  .cta b { color: var(--ink); }
  .foot { margin-top: 64px; padding-top: 20px; border-top: 1px solid var(--line); font-size: .8rem; color: #6d7080; }
  html.app-shell-ios [data-hide-in-ios-app] { display: none !important; }
  .app-settings { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; margin: 1rem 0; color: var(--dim); }
  .app-settings button { padding: .45rem .7rem; border-radius: 6px; border: 1px solid var(--line); background: var(--panel); color: var(--ink); font: inherit; cursor: pointer; }
  .app-settings button[aria-pressed="true"] { border-color: var(--win); }
  .app-settings button:disabled { cursor: default; opacity: .7; }
  .scorebig { font-family: var(--display); font-size: 3.6rem; font-weight: 800; font-variant-numeric: tabular-nums; line-height: 1; letter-spacing: -.03em; }
  /* the show: segments */
  .task { position: relative; border: 1px solid var(--line); border-left: 5px solid #3a3d4d; background: var(--panel); border-radius: 4px 20px 20px 4px; padding: 20px 24px 22px; margin: 16px 0; transition: border-color .18s; }
  .task:hover { border-color: #3a3d4d; }
  .task.completed { border-left-color: var(--win); }
  .task.partial { border-left-color: var(--hazard); }
  .task.failed { border-left-color: var(--alert); }
  .task h3 { font-family: var(--display); font-weight: 700; font-size: 1.28rem; letter-spacing: -.01em; margin: 6px 0 8px; }
  .verdict { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  .segno { font-family: var(--mono); font-size: .7rem; letter-spacing: .14em; color: #565968; text-transform: uppercase; }
  .stamp { font-family: var(--mono); font-size: .76rem; font-weight: 600; letter-spacing: .12em; text-transform: uppercase; border: 2px solid currentColor; padding: 3px 10px; border-radius: 7px; transform: rotate(-1.5deg); }
  .stamp.completed { color: var(--win); }
  .stamp.partial { color: var(--hazard); }
  .stamp.failed { color: var(--alert); }
  .wallcount { font-family: var(--mono); font-size: .7rem; color: var(--hazard); letter-spacing: .06em; }
  .pick { font-family: var(--mono); font-size: .7rem; color: var(--win); letter-spacing: .06em; }
  /* which sites the errand was actually run against, busiest first */
  .sites { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 10px 0 12px; }
  .sites .st { display: inline-flex; align-items: baseline; gap: 6px; font-family: var(--mono); font-size: .76rem; font-weight: 600;
    color: var(--ink); background: var(--panel-2); border: 1px solid var(--line); border-radius: 7px; padding: 3px 9px; text-decoration: none; }
  .sites .st.primary { background: var(--ink); border-color: var(--ink); color: #111; }
  .sites .st b { font-weight: 600; font-size: .68rem; opacity: .5; }
  .sites a.st:hover { border-color: var(--hazard); background: var(--panel-2); color: var(--hazard); }
  .sites .more { font-family: var(--mono); font-size: .72rem; color: var(--dim); }
  /* index → show: the errands a real agent ran against this domain */
  .appear { list-style: none; padding: 0; margin: 16px 0 0; }
  .appear li { border: 1px solid var(--line); border-left: 4px solid #3a3d4d; background: var(--panel); border-radius: 4px 14px 14px 4px; padding: 12px 16px; margin-bottom: 8px; }
  .appear li.completed { border-left-color: var(--win); }
  .appear li.partial { border-left-color: var(--hazard); }
  .appear li.failed { border-left-color: var(--alert); }
  .appear .v { font-family: var(--mono); font-size: .68rem; font-weight: 600; letter-spacing: .12em; text-transform: uppercase; }
  .appear li.completed .v { color: var(--win); }
  .appear li.partial .v { color: var(--hazard); }
  .appear li.failed .v { color: var(--alert); }
  .appear a { display: block; margin: 5px 0 4px; font-family: var(--display); font-weight: 700; font-size: 1.02rem; color: var(--ink); text-decoration: none; }
  .appear a:hover { color: var(--hazard); }
  .appear .m { font-family: var(--mono); font-size: .72rem; color: var(--dim); }
  .prompt { font-size: .88rem; color: var(--dim); max-width: 74ch; margin-top: 8px; }
  .brief { margin: 2px 0 4px; }
  .brief summary { cursor: pointer; font-family: var(--mono); font-size: .74rem; letter-spacing: .04em; color: #6d7080; }
  .brief summary:hover { color: var(--ink); }
  .answer { position: relative; margin: 14px 0 4px; padding: 15px 18px 15px; background: var(--panel-2); border: 1px solid var(--line); border-radius: 4px 16px 16px 16px; font-size: 1rem; max-width: 78ch; }
  .answer::before { content: "AGENT'S REPORT"; display: block; font-family: var(--mono); font-size: .62rem; letter-spacing: .16em; color: var(--dim); margin-bottom: 7px; }
  .answer p { margin: 0 0 10px; }
  .answer > :last-child { margin-bottom: 0; }
  .answer strong { font-weight: 700; }
  .answer ul { margin: 0 0 10px; padding-left: 20px; }
  .answer li { margin-bottom: 3px; }
  .answer a { word-break: break-word; }
  .obst { font-size: .86rem; color: var(--hazard); margin-top: 10px; opacity: .92; }
  .diag { font-size: .8rem; color: var(--dim); margin-top: 8px; }
  .task details { margin-top: 12px; }
  .task summary { cursor: pointer; font-family: var(--mono); font-size: .78rem; letter-spacing: .04em; color: var(--link); }
  .task summary:hover { color: var(--ink); }
  .tl { list-style: none; padding: 0; margin: 14px 0 0; }
  .tl li { position: relative; padding: 0 0 14px 22px; }
  .tl li::before { content: ""; position: absolute; left: 5px; top: 8px; bottom: -2px; width: 2px; background: #262835; }
  .tl li::after { content: ""; position: absolute; left: 0; top: 6px; width: 12px; height: 12px; border-radius: 50%; background: var(--stage); border: 2px solid #3a3d4d; }
  .tl li:last-child::before { display: none; }
  .tl li.walled::after { border-color: var(--hazard); background: var(--hazard); }
  .tl .say { display: inline-block; background: var(--panel-2); border: 1px solid var(--line); border-radius: 4px 14px 14px 14px; padding: 8px 12px; font-size: .9rem; margin-bottom: 6px; }
  .tl .act { font-family: var(--mono); font-size: .74rem; color: #767a8c; word-break: break-all; }
  .tl .act .ok { color: #767a8c; }
  .stripe { height: 12px; border-radius: 4px; margin: 6px 0 8px; max-width: 420px;
    background: repeating-linear-gradient(-45deg, var(--hazard) 0 12px, #14151a 12px 24px); }
  .wallchip { display: inline-block; font-family: var(--mono); font-size: .68rem; font-weight: 600; letter-spacing: .1em; background: var(--hazard); color: #111; padding: 2px 8px; border-radius: 5px; }
  /* this-week segment cards */
  .segs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 18px; }
  .seg { display: block; border: 1px solid var(--line); border-top: 4px solid #3a3d4d; background: var(--panel); border-radius: 4px 4px 18px 18px; padding: 15px 18px 18px; text-decoration: none; color: var(--ink); transition: transform .18s, border-color .18s; }
  .seg:hover { transform: translateY(-3px); color: var(--ink); }
  .seg.completed { border-top-color: var(--win); }
  .seg.partial { border-top-color: var(--hazard); }
  .seg.failed { border-top-color: var(--alert); }
  .seg .v { display: block; font-family: var(--mono); font-size: .72rem; font-weight: 600; letter-spacing: .12em; text-transform: uppercase; margin-bottom: 9px; }
  .seg.completed .v { color: var(--win); }
  .seg.partial .v { color: var(--hazard); }
  .seg.failed .v { color: var(--alert); }
  .seg .t { display: block; font-family: var(--display); font-weight: 700; font-size: 1.05rem; line-height: 1.28; }
  .seg .w { display: block; margin-top: 9px; font-family: var(--mono); font-size: .76rem; font-weight: 600; color: var(--ink); }
  .seg .w em { font-style: normal; font-weight: 400; color: var(--dim); }
  .seg .o { display: block; margin-top: 7px; }
  @media (max-width: 720px) { .segs { grid-template-columns: 1fr; } }
  .hero-cta { display: inline-block; margin-top: 22px; font-family: var(--display); font-weight: 700; font-size: 1rem; background: var(--hazard); color: #111 !important; text-decoration: none; padding: 12px 22px; border-radius: 999px; transition: transform .15s; }
  .hero-cta:hover { transform: translateY(-2px) rotate(-1deg); }
  @media (max-width: 640px) { .hide-sm { display: none; } }
  /* the scoreboard is the answer to the headline, so the two read as one unit.
     Named thisweek, not answer — .answer is already the agent's report card. */
  .thisweek { margin-top: 34px; padding-top: 22px; border-top: 2px solid var(--line); }
  .thisweek-label { font-family: var(--mono); font-size: .74rem; font-weight: 600; letter-spacing: .12em; text-transform: uppercase; color: var(--hazard); }
  .thisweek .board { margin-top: 14px; }
  .hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 30px; }
  .hero-actions .hero-cta { margin-top: 0; }
  .hero-alt { display: inline-block; font-family: var(--display); font-weight: 700; font-size: 1rem; color: var(--ink) !important;
    text-decoration: none; padding: 12px 20px; border: 1px solid #3a3d4d; border-radius: 999px; transition: border-color .15s, transform .15s; }
  .hero-alt:hover { border-color: var(--ink); transform: translateY(-2px); }
  .share { font-family: var(--display); font-weight: 700; font-size: 1rem; color: var(--dim); background: none; cursor: pointer;
    padding: 12px 20px; border: 1px dashed #3a3d4d; border-radius: 999px; transition: color .15s, border-color .15s, transform .15s; }
  .share:hover { color: var(--ink); border-color: var(--ink); transform: translateY(-2px); }
  .share.done { color: var(--win); border-color: var(--win); border-style: solid; }
  .addai { margin-top: 22px; padding: 16px 18px; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); max-width: 640px; }
  .addai-h { margin: 0 0 10px; font-family: var(--display); font-weight: 700; font-size: 1.02rem; color: var(--ink); }
  .addai-url { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .addai-url code { flex: 1 1 220px; min-width: 0; white-space: nowrap; overflow-x: auto; font-family: var(--mono); font-size: .92rem; padding: 9px 12px; background: var(--panel-2); border: 1px solid var(--line); border-radius: 9px; color: var(--ink); }
  .addai-steps { list-style: none; margin: 12px 0 0; padding: 0; font-size: .92rem; color: var(--dim); }
  .addai-steps li { padding: 6px 0; border-top: 1px solid var(--line); }
  .addai-steps b { color: var(--ink); margin-right: 6px; }
  .addai-steps a, .addai-note a { color: var(--link); }
  .addai-note { margin: 8px 0 0; font-size: .82rem; color: var(--dim); }
  .orient { margin-top: 18px; font-size: .92rem; color: var(--dim); max-width: 72ch; }
  .orient a { color: var(--link); }
  /* guides */
  .guide h2 { margin-top: 44px; }
  .guide h3 { font-family: var(--display); font-weight: 700; font-size: 1.08rem; margin: 28px 0 8px; display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px; }
  .guide .pts { font-family: var(--mono); font-size: .68rem; font-weight: 600; letter-spacing: .1em; text-transform: uppercase; color: var(--hazard); }
  .guide ul { color: var(--dim); max-width: 70ch; padding-left: 22px; margin: 8px 0 12px; }
  .guide li { margin-bottom: 6px; } .guide li b { color: var(--ink); }
  .guide pre { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin: 10px 0 14px; overflow-x: auto; font-family: var(--mono); font-size: .8rem; line-height: 1.5; color: var(--ink); }
  .guide code { font-family: var(--mono); font-size: .88em; }
  .guide p code, .guide li code { background: var(--panel-2); border: 1px solid var(--line); border-radius: 4px; padding: 0 5px; }
  .guide .lede + .lede { margin-top: 10px; }
  .guides-list { display: grid; gap: 12px; margin-top: 18px; }
  .guides-list a { display: block; border: 1px solid var(--line); background: var(--panel); border-radius: 16px; padding: 18px 20px; text-decoration: none; color: var(--ink); transition: transform .18s; }
  .guides-list a:hover { transform: translateY(-2px); color: var(--ink); }
  .guides-list .t { display: block; font-family: var(--display); font-weight: 700; font-size: 1.12rem; margin-bottom: 6px; }
  .archive-month { font-family: var(--display); font-weight: 700; font-size: 1.05rem; margin: 34px 0 2px; display: flex; align-items: baseline; gap: 10px; }
  .archive-month span { font-family: var(--mono); font-size: .72rem; font-weight: 400; letter-spacing: .06em; color: var(--dim); }
  .guides-list .d { display: block; color: var(--dim); font-size: .93rem; max-width: 70ch; }
</style>
</head>
<body><div class="wrap">
<header class="top">
  <a class="brand" href="/">agent<span>ability</span></a>
  <nav class="top"><a href="/fieldtest/">The Show</a><a href="/ai-index/">The Index</a><a href="/shops/">Shops</a><a href="/guides/">Guides</a><a href="/methodology/">Methodology</a><a class="nav-check" href="/support/">Check your site</a></nav>
</header>
${opts.body}
<footer class="foot">Agentability is an open-source observatory of the agentic web. Every check is reproducible —
<a href="https://github.com/khalidsaidi/agentability">source &amp; data on GitHub</a>. A new episode every day; every site re-scored every Monday. Open data, free.
<br /><a href="/guides/">Guides</a> · <a href="/docs/">Data docs</a> · <a href="/support/">Get audited</a> · <a href="/settings/">Settings</a> · <a href="/privacy/">Privacy</a> · <a href="/terms/">Terms</a> · <a href="/feed.xml">RSS</a>
<br />Sister project: <a href="https://rootfetch.com/">RootFetch, domain extension statistics</a></footer>
</div>
<script>
(function () {
  var TYPE = window.__agPageType || 'other';
  var EPISODE = (location.pathname.match(/\\/fieldtest\\/(\\d{4}-\\d{2}-\\d{2})/) || [])[1] || '';
  var GUIDE = location.pathname.indexOf('/guides/') === 0 ? location.pathname.split('/')[2] || '' : '';
  var SITE = location.pathname.indexOf('/ai-index/site/') === 0 ? location.pathname.split('/')[3] || '' : '';

  // Every event carries the same base dimensions so any report can be sliced by
  // page kind, episode or guide without another custom dimension per event.
  function send(name, params) {
    try {
      if (!window.gtag) return;
      var p = params || {};
      p.page_type = TYPE;
      p.page_path = location.pathname;
      if (EPISODE) p.episode_date = EPISODE;
      if (GUIDE) p.guide_slug = GUIDE;
      if (SITE && !p.site_domain) p.site_domain = SITE;
      gtag('event', name, p);
    } catch (e) {}
  }
  window.__agSend = send;

  // --- transcript and brief opens (the core engagement signals)
  document.addEventListener('toggle', function (e) {
    var d = e.target;
    if (!d || d.tagName !== 'DETAILS' || !d.open) return;
    var card = d.closest ? d.closest('.task') : null;
    var task = card && card.id ? card.id.replace('task-', '') : 'unknown';
    send(d.classList.contains('brief') ? 'brief_open' : 'playbyplay_open', { task_id: task });
  }, true);

  // --- clicks: share, strip cells, brand chips, index rows, nav, CTAs, outbound
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;

    var btn = t.closest('.share');
    if (btn) {
      var url = btn.getAttribute('data-share-url');
      var title = btn.getAttribute('data-share-title') || document.title;
      var label = btn.querySelector('.share-label');
      var say = function (text, ok) {
        if (!label) return;
        label.textContent = text;
        btn.classList.toggle('done', !!ok);
        setTimeout(function () { label.textContent = 'Share'; btn.classList.remove('done'); }, 2400);
      };
      var copy = function () {
        if (!navigator.clipboard) { say(url, false); return; }
        navigator.clipboard.writeText(url).then(function () {
          say('Link copied', true);
          send('share', { method: 'clipboard' });
        }, function () { say('Copy failed', false); });
      };
      if (navigator.share) {
        navigator.share({ title: title, text: title, url: url }).then(
          function () { send('share', { method: 'native' }); },
          function (err) { if (!err || err.name !== 'AbortError') copy(); }
        );
      } else { copy(); }
      return;
    }

    var strip = t.closest('.strip a');
    if (strip) {
      var cls = strip.className || '';
      send('strip_click', {
        site_domain: (strip.querySelector('.b') || {}).textContent || '',
        segment_outcome: cls.indexOf('o-completed') > -1 ? 'completed' : cls.indexOf('o-partial') > -1 ? 'partial' : 'failed'
      });
    }
    var chip = t.closest('.sites a.st');
    if (chip) send('site_chip_click', { site_domain: (chip.textContent || '').trim() });
    var seg = t.closest('a.seg');
    if (seg) send('segment_card_click', { site_domain: (seg.querySelector('.w') || {}).textContent || '' });
    var appear = t.closest('.appear a');
    if (appear) send('episode_backlink_click', {});

    var a = t.closest('a[href]');
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (a.closest('nav.top')) send('nav_click', { cta: (a.textContent || '').trim() });
    if (a.classList.contains('hero-cta') || a.classList.contains('hero-alt')) send('hero_cta_click', { cta: (a.textContent || '').trim() });
    if (a.closest('.orient')) send('orient_click', { cta: (a.textContent || '').trim() });
    if (href.indexOf('/ai-index/site/') === 0 && a.closest('table')) send('index_row_click', { site_domain: href.split('/')[3] || '' });
    if (href.indexOf('/guides/') === 0) send('guide_link_click', { cta: (a.textContent || '').trim().slice(0, 60) });
    if (href.indexOf('/feed.xml') > -1) send('feed_click', {});
    if (href.indexOf('issues/new') !== -1) send('audit_request_click', {});
    else if (a.host && a.host !== location.host) send('outbound_click', { link_domain: a.host });
  });

  // --- copying a curl command from a guide is real intent to implement
  document.addEventListener('copy', function (e) {
    var sel = document.getSelection();
    var node = sel && sel.anchorNode;
    var pre = node && node.parentElement && node.parentElement.closest ? node.parentElement.closest('pre') : null;
    if (pre) send('code_copy', {});
  });

  // --- scroll depth: GA's built-in only fires at 90%, which tells you nothing about
  // where people actually stop. These quartiles do, and each fires once.
  var marks = [25, 50, 75, 100], hit = {};
  function onScroll() {
    var h = document.documentElement;
    var max = (h.scrollHeight - h.clientHeight);
    if (max <= 0) return;
    var pct = Math.min(100, Math.round(((window.scrollY || h.scrollTop) / max) * 100));
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i];
      if (pct >= m && !hit[m]) { hit[m] = 1; send('scroll_depth', { scroll_depth: String(m) }); }
    }
  }
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // --- did they actually read it? bottom reached and 30s spent.
  var started = Date.now(), readSent = 0;
  addEventListener('scroll', function () {
    if (readSent || !hit[75]) return;
    if (Date.now() - started > 30000) { readSent = 1; send('read_complete', {}); }
  }, { passive: true });

  // --- how long the page actually held them, sent once on the way out
  addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'hidden' || window.__agLeft) return;
    window.__agLeft = 1;
    send('page_exit', { seconds_on_page: String(Math.round((Date.now() - started) / 1000)) });
  });
})();
</script>
<script src="${WEBMCP_JS_SRC}" defer></script>
</body>
</html>`;
}

type Summary = {
  generatedAt: string;
  // stats also carries eligible / outOfScope / noResponse / pctNoResponse.
  stats: Record<string, number>;
  unreachable: string[];
  leaderboard: Array<{
    rank: number;
    domain: string;
    score: number;
    grade: string;
    posture: string;
    paradox: boolean;
    llmsTxt: boolean;
    mcp: boolean;
    ucp?: boolean;
    // NLWeb, from the weekly Index run (reported, never scored); absent before the first run that checked it.
    nlweb?: boolean;
    nlwebEndpoint?: string;
    nlwebTools?: string[];
    nlwebSchemamaps?: string[];
    platform?: string;
  }>;
};

// The commerce table. Deliberately not the same columns as the main index: the
// UCP column is the one agentic-commerce signal verifiable from outside.
//
// A platform column used to sit beside it, to stop the ranking from quietly
// reporting who uses Shopify — Shopify switches UCP on for its merchants. It is
// gone because on this panel it printed "own build" for every single row: these
// are the web's most-visited sites, and at that size shops run their own
// checkout. The detector still runs and the platform is still on each report
// page; a column that cannot vary is not evidence, it is furniture.
function shopsTable(rows: Summary["leaderboard"]): string {
  return `<table>
<thead><tr><th class="num">#</th><th>Shop</th><th class="num">Score</th><th>Grade</th><th>Agentic checkout</th></tr></thead>
<tbody>
${rows
  .map(
    (r, i) => `<tr>
  <td class="num">${i + 1}</td>
  <td><a href="/ai-index/site/${esc(r.domain)}/">${esc(r.domain)}</a> ${postureChip(r)}</td>
  <td class="num"><span class="bar"><span style="width:${Math.max(2, r.score)}%;background:${scoreColor(r.score)}"></span></span>${r.score}</td>
  <td><span class="chip">${esc(r.grade)}</span></td>
  <td>${r.ucp ? '<span class="chip ucp">UCP</span>' : '<span class="chip dim">none</span>'}${r.mcp ? ' <span class="chip">MCP</span>' : ""}</td>
</tr>`
  )
  .join("\n")}
</tbody>
</table>`;
}

function postureChip(row: { posture: string; paradox: boolean }): string {
  if (row.paradox) return `<span class="chip paradox" title="Publishes llms.txt while blocking AI crawlers">paradox</span>`;
  if (row.posture === "closed") return `<span class="chip closed">closed by policy</span>`;
  if (row.posture === "selective") return `<span class="chip">selective</span>`;
  return "";
}

type EpisodeRun = {
  taskId: string;
  kind: string;
  title: string;
  prompt: string;
  startUrls?: string[];
  candidates?: string[];
  outcome: "completed" | "partial" | "failed";
  answer: string;
  chosenSite: string | null;
  obstacles: string[];
  sources: string[];
  steps: Array<{
    step: number;
    narration: string;
    url: string;
    finalUrl: string;
    status: number;
    ok: boolean;
    botWall: boolean;
    pageTitle: string;
    note: string;
  }>;
  wallsHit: number;
  domainsVisited: string[];
  error?: string;
  diagnosis: Array<{ domain: string; posture: string; parseable: boolean }>;
};

type Episode = {
  date: string;
  generatedAt: string;
  model: string;
  producedBy?: "producer" | "seed";
  producerModel?: string;
  stats: {
    tasks: number;
    completed: number;
    partial: number;
    failed: number;
    wallsHit: number;
    pageVisits: number;
    domainsVisited: number;
    costUsd: number;
  };
  runs: EpisodeRun[];
};

// Domains with a report page under /ai-index/site/ — filled in by main() before any page is rendered.
const audited = new Set<string>();

// Brand marks fetched once by `npm run logos` and committed. A missing one is not an
// error: plenty of these sites block bots, which is rather the point of the show.
const logos: Record<string, string> = fs.existsSync(LOGOS_MANIFEST)
  ? JSON.parse(fs.readFileSync(LOGOS_MANIFEST, "utf8"))
  : {};

function logoImg(domain: string, cls = "logo", lazy = true): string {
  const file = logos[domain];
  if (file)
    return `<img class="${cls}" src="/logos/${esc(file)}" alt="" width="20" height="20"${lazy ? ' loading="lazy"' : ""} decoding="async">`;
  // No mark reachable — usually because the site blocks bots. A monogram keeps the row even.
  return `<span class="${cls} mark" aria-hidden="true">${esc(domain.slice(0, 1).toUpperCase())}</span>`;
}


// Which sites did this errand actually touch, busiest first?
function runSites(run: EpisodeRun): Array<{ domain: string; visits: number }> {
  const counts = new Map<string, number>();
  // The brands the task targets come first, so a walled site is still named.
  for (const u of run.startUrls ?? []) {
    const host = hostOf(u);
    if (host) counts.set(rootDomain(host), 0);
  }
  for (const c of run.candidates ?? []) counts.set(rootDomain(c), counts.get(rootDomain(c)) ?? 0);
  for (const step of run.steps) {
    const host = hostOf(step.finalUrl || step.url);
    if (!host) continue;
    const d = rootDomain(host);
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  if (!counts.size) for (const d of run.domainsVisited) counts.set(rootDomain(d), 1);
  return [...counts]
    .map(([domain, visits]) => ({ domain, visits }))
    .sort((a, b) => b.visits - a.visits);
}

// The agent writes markdown. Rendering it is presentation, not editing — the words are untouched.
function inline(t: string): string {
  return t
    .replace(/https?:\/\/(?:(?!&quot;)[^\s<>])+/g, (m) => {
      const trail = /[).,;:]+$/.exec(m)?.[0] ?? "";
      const url = trail ? m.slice(0, m.length - trail.length) : m;
      const shown = url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
      return `<a href="${url}" rel="nofollow noopener">${shown.length > 44 ? `${shown.slice(0, 41)}…` : shown}</a>${trail}`;
    })
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

// Short agent utterances stay one quoted run of text — markdown rendered, line breaks kept.
function renderQuote(raw: string): string {
  return inline(esc(raw)).replace(/\n+/g, "<br>");
}

function renderReport(raw: string): string {
  const safe = esc(raw);
  const out: string[] = [];
  for (const chunk of safe.split(/\n{2,}/)) {
    const lines = chunk.split("\n").map((l) => l.trim()).filter(Boolean);
    // A chunk can be a lead sentence followed by bullets — keep both, in order.
    let group: string[] = [];
    let bullets = false;
    const flush = () => {
      if (!group.length) return;
      out.push(
        bullets
          ? `<ul>${group.map((l) => `<li>${inline(l.replace(/^[-*]\s+/, ""))}</li>`).join("")}</ul>`
          : `<p>${group.map(inline).join("<br>")}</p>`
      );
      group = [];
    };
    for (const line of lines) {
      const isBullet = /^[-*]\s+/.test(line);
      if (isBullet !== bullets) {
        flush();
        bullets = isBullet;
      }
      group.push(line);
    }
    flush();
  }
  return out.join("") || `<p>${inline(safe)}</p>`;
}

// Domains whose homepage turned a plain fetch away in the latest run; filled in
// main() before any page renders. The wall finding is the site's headline, and
// report pages are the pages that rank, so they have to carry it too.
const walledDomains = new Set<string>();

// The model's verdict per domain with the hand corrections applied. Read once for
// /shops/ and once for the report pages, which link to it.
function readCommerceVerdicts(): Record<string, string> {
  if (!fs.existsSync(COMMERCE_PATH)) return {};
  const verdicts: Record<string, string> = JSON.parse(fs.readFileSync(COMMERCE_PATH, "utf8"));
  if (fs.existsSync(COMMERCE_OVERRIDES_PATH)) {
    const ov = JSON.parse(fs.readFileSync(COMMERCE_OVERRIDES_PATH, "utf8")) as Record<string, unknown>;
    for (const [domain, v] of Object.entries(ov)) {
      if (domain.startsWith("_")) continue;
      verdicts[domain] = typeof v === "string" ? v : ((v as { verdict?: string }).verdict ?? verdicts[domain]);
    }
  }
  return verdicts;
}

const FIELD_FAQ: Array<{ q: string; a: string }> = [
  {
    q: "Can AI agents actually use websites in 2026?",
    a: "Sometimes. In our daily field tests a production agent completes most simple errands (finding a kick-off time, a price, an official statement) but is regularly stopped by bot walls, login-only pages, and JavaScript-only content — every attempt is published verbatim in the episodes.",
  },
  {
    q: "Is the Agent Field Test edited or scripted?",
    a: "No. An AI producer invents the tasks (grounded in that day's news), a separate AI agent attempts them with read-only web access, and the transcripts are published exactly as they happened — failures included. No human writes, selects, or edits an episode.",
  },
  {
    q: "Which websites block AI agents?",
    a: 'Our <a href="/ai-index/">AI-Readiness Index</a> audits the most-visited sites on the web every week — the list is derived from Google\'s Chrome usage data, not hand-picked. Some sites are "closed by policy" (their robots.txt blocks all major AI crawlers), and field-test episodes regularly hit Cloudflare-style bot challenges on others.',
  },
  {
    q: "What tools does the agent get?",
    a: "One: a plain HTTP GET. It cannot run JavaScript, log in, submit forms, create accounts, or buy anything — which is exactly the point: it experiences the web the way most production AI assistants do.",
  },
];

function prettyDate(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

const STAMP_LABEL: Record<EpisodeRun["outcome"], string> = {
  completed: "done",
  partial: "gave up honestly",
  failed: "failed",
};

function stamp(outcome: EpisodeRun["outcome"]): string {
  return `<span class="stamp ${outcome}">${STAMP_LABEL[outcome]}</span>`;
}

function taskCard(run: EpisodeRun, idx: number): string {
  const sites = runSites(run);
  const timeline = run.steps
    .map((s) => {
      const say = s.narration ? `<div class="say">“${renderQuote(s.narration)}”</div>` : "";
      const wall = s.botWall ? `<div class="stripe"></div><span class="wallchip">⚠ BOT WALL</span> ` : "";
      const act = s.url
        ? `<div class="act">${wall}GET ${esc(s.finalUrl || s.url)} — ${esc(s.note)}</div>`
        : `<div class="act">${esc(s.note)}</div>`;
      return `<li${s.botWall ? ' class="walled"' : ""}>${say}${act}</li>`;
    })
    .join("\n");
  const diag = run.diagnosis
    .filter((d) => d.posture !== "open" || !d.parseable)
    .map(
      (d) =>
        `<a href="/ai-index/site/${esc(d.domain)}/">${esc(d.domain)}</a> is ${
          d.posture === "closed" ? "closed to AI crawlers by policy" : d.posture === "selective" ? "selectively blocking AI crawlers" : ""
        }${!d.parseable ? `${d.posture !== "open" ? " and" : ""} unreadable without a browser` : ""} on our index`
    )
    .join("; ");
  return `<div class="task ${run.outcome}" id="task-${esc(run.taskId)}">
<div class="verdict">${stamp(run.outcome)}<span class="segno">Segment ${String(idx + 1).padStart(2, "0")} · ${esc(run.kind)}</span>${run.wallsHit ? `<span class="wallcount">⚠ ${run.wallsHit} bot wall${run.wallsHit > 1 ? "s" : ""}</span>` : ""}${run.chosenSite ? `<span class="pick">✓ picked ${esc(run.chosenSite)}</span>` : ""}</div>
<h3>${esc(run.title)}</h3>
${sites.length
    ? `<div class="sites">${sites
        .slice(0, 4)
        .map((x, i) => {
          const cls = `st${i === 0 ? " primary" : ""}`;
          const inner = `${logoImg(x.domain, "logo sm")}${esc(x.domain)}<b>${x.visits}</b>`;
          return audited.has(x.domain)
            ? `<a class="${cls}" href="/ai-index/site/${esc(x.domain)}/" title="${esc(x.domain)} is on the Index — see its report">${inner}</a>`
            : `<span class="${cls}">${inner}</span>`;
        })
        .join("")}${sites.length > 4 ? `<span class="more">+${sites.length - 4} more</span>` : ""}</div>`
    : `<div class="sites"><span class="more">no page ever loaded</span></div>`}
<details class="brief"><summary>▸ The task, exactly as the producer wrote it</summary><p class="prompt">${esc(run.prompt)}</p></details>
<div class="answer">${renderReport(run.answer || run.error || "no report")}</div>
${run.obstacles.length ? `<p class="obst">In the agent's words: ${run.obstacles.map((o) => `“${renderQuote(o)}”`).join(" · ")}</p>` : ""}
${diag ? `<p class="diag">Why: ${diag}.</p>` : ""}
<details><summary>▸ Play-by-play — ${run.steps.filter((s) => s.url).length} page visits, published verbatim</summary>
<ul class="tl">${timeline}</ul></details>
</div>`;
}

// The whole episode in one row: one cell per task, coloured by how it ended.
function resultStrip(episode: Episode, hrefBase: string): string {
  const cells = episode.runs
    .map((run, i) => {
      const sites = runSites(run);
      // Drop a .com because everyone reads it anyway; keep .ai/.io/.bg, which are part of the name.
      const brand = sites.length
        ? sites[0].domain.replace(/\.com$/, "")
        : `task ${i + 1}`;
      const mark = sites.length ? logoImg(sites[0].domain, "logo", false) : "";
      const label = `<span class="b">${esc(brand)}</span>${sites.length > 1 ? `<em>+${sites.length - 1}</em>` : ""}`;
      const where = sites.map((x) => x.domain).join(", ") || "no pages reached";
      // Colour alone carries the outcome, so spell it out for screen readers and on hover.
      const described = `${esc(run.title)} — ${STAMP_LABEL[run.outcome]} · ${esc(where)}`;
      return `<a class="o-${run.outcome}" href="${hrefBase}#task-${esc(run.taskId)}" title="${described}" aria-label="Segment ${i + 1}: ${described}">${mark}<span>${label}</span></a>`;
    })
    .join("");
  const counts: Array<[EpisodeRun["outcome"], number, string]> = [
    ["completed", episode.stats.completed, "done"],
    ["partial", episode.stats.partial, "gave up honestly"],
    ["failed", episode.stats.failed, "failed"],
  ];
  const legend = counts
    .filter(([, n]) => n > 0)
    .map(([o, n, label]) => `<span><i class="o-${o}"></i>${n} ${label}</span>`)
    .join("");
  return `<div class="strip">${cells}</div><div class="legend">${legend}</div>`;
}

function segCards(episode: Episode): string {
  const scored = episode.runs
    .map((run) => ({
      run,
      drama:
        run.wallsHit * 3 +
        (run.kind === "stunt" ? 4 : 0) +
        (run.outcome === "failed" ? 3 : run.outcome === "partial" ? 1 : 0) +
        (run.chosenSite ? 2 : 0),
    }))
    .sort((a, b) => b.drama - a.drama)
    .slice(0, 3);
  return `<div class="segs">${scored
    .map(({ run }) => {
      const note = run.wallsHit
        ? `<span class="wallcount">⚠ ${run.wallsHit} bot wall${run.wallsHit > 1 ? "s" : ""}</span>`
        : run.chosenSite
          ? `<span class="pick">✓ picked ${esc(run.chosenSite)}</span>`
          : "";
      const sites = runSites(run);
      const where = sites.length
        ? `<span class="w">${esc(sites[0].domain)}${sites.length > 1 ? ` <em>+${sites.length - 1} more</em>` : ""}</span>`
        : "";
      return `<a class="seg ${run.outcome}" href="/fieldtest/${episode.date}/#task-${esc(run.taskId)}">
<span class="v">${STAMP_LABEL[run.outcome]}</span>
<span class="t">${esc(run.title)}</span>
${where}
${note ? `<span class="o">${note}</span>` : ""}
</a>`;
    })
    .join("\n")}</div>`;
}

// With 1,215 sites and 25 of them tied on a perfect 100, "the top five" was just
// the alphabet. The spread of grades is the honest shape of the panel.
const GRADE_COLORS: Record<string, string> = {
  A: "#46e094", B: "#9ad94f", C: "#ffd028", D: "#ff9a3c", F: "#ff6058", "Closed by policy": "#7e8296",
};

function gradeSpread(rows: Summary["leaderboard"]): string {
  const order = ["A", "B", "C", "D", "F", "Closed by policy"];
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.grade, (counts.get(r.grade) ?? 0) + 1);
  const present = order.filter((g) => counts.get(g));
  const bars = present
    .map((g) => {
      const n = counts.get(g) as number;
      return `<span style="width:${((n / rows.length) * 100).toFixed(2)}%;background:${GRADE_COLORS[g] ?? "#7e8296"}" title="${esc(g)} — ${n} sites"></span>`;
    })
    .join("");
  const key = present
    .map((g) => {
      const n = counts.get(g) as number;
      return `<li><i style="background:${GRADE_COLORS[g] ?? "#7e8296"}"></i><b>${n}</b>&nbsp;${esc(g === "Closed by policy" ? "closed by policy" : `grade ${g}`)}</li>`;
    })
    .join("");
  return `<div class="dist">${bars}</div><ul class="dist-key">${key}</ul>`;
}

function leaderboardTable(rows: Summary["leaderboard"]): string {
  return `<table>
<thead><tr><th class="num">#</th><th>Site</th><th class="num">Score</th><th>Grade</th><th class="hide-sm">Signals</th></tr></thead>
<tbody>
${rows
  .map(
    (r) => `<tr>
  <td class="num">${r.rank}</td>
  <td><a href="/ai-index/site/${esc(r.domain)}/">${esc(r.domain)}</a> ${postureChip(r)}</td>
  <td class="num"><span class="bar"><span style="width:${Math.max(2, r.score)}%;background:${scoreColor(r.score)}"></span></span>${r.score}</td>
  <td><span class="chip">${esc(r.grade)}</span></td>
  <td class="hide-sm">${r.llmsTxt ? '<span class="chip">llms.txt</span>' : ""} ${r.mcp ? '<span class="chip">MCP</span>' : ""} ${WEBMCP_SITES.has(r.domain) ? '<a class="chip" href="/webmcp/" title="Registers WebMCP tools for in-browser AI agents">WebMCP</a>' : ""} ${r.nlweb ? '<a class="chip" href="/nlweb/" title="Serves NLWeb, Microsoft\'s natural-language protocol for AI agents">NLWeb</a>' : ""}</td>
</tr>`
  )
  .join("\n")}
</tbody>
</table>`;
}

async function main() {
  await fsp.rm(OUT, { recursive: true, force: true });
  await fsp.mkdir(OUT, { recursive: true });

  const hasData = fs.existsSync(SUMMARY_PATH);
  const summary: Summary | null = hasData ? JSON.parse(await fsp.readFile(SUMMARY_PATH, "utf8")) : null;
  const generated = summary
    ? new Date(summary.generatedAt).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
    : null;

  // The content filter has to reach the tables, not just the pages. Withdrawing
  // a report left the domain listed as a row on /ai-index/ and /shops/, linking
  // to its own withdrawal stub — 46 of them, including the gambling and adult
  // names the filter exists to remove. domains.txt still carries them until the
  // next `npm run panel`, so the list is filtered here where it is rendered.
  if (summary) {
    const verdicts = readVerdicts();
    const before = summary.leaderboard.length;
    summary.leaderboard = summary.leaderboard
      .filter((r) => !verdicts[r.domain] || verdicts[r.domain] === "ok")
      .map((r, i) => ({ ...r, rank: i + 1 }));
    const dropped = before - summary.leaderboard.length;
    if (dropped) {
      // The audited count is what every page prints — the hero caption, "see all
      // N site scores", each report's "#r of N", /shops/'s "N of M". Filtering
      // rows out without lowering it made the site claim 1,188 while publishing
      // 1,186: the two excluded gambling domains stayed in the headline. One
      // number, derived after the filter.
      summary.stats.audited = summary.leaderboard.length;
      console.log(`Content filter: ${dropped} withdrawn domain(s) removed from the ranked tables; audited now ${summary.stats.audited}`);
    }

    // Saying no and keeping out are different things. robots.txt is a request:
    // a reader on Hacker News pointed out that it stops nothing, and the data
    // agrees — the sites that say no and the sites that wall a plain fetch
    // barely overlap. So the headline counts both, and shows the split, over
    // exactly the rows published.
    const n = summary.leaderboard.length;
    let walled = 0, sayClosed = 0, both = 0, refusing = 0, wallSilent = 0, walledReadable = 0, robotsUnknown = 0;
    for (const r of summary.leaderboard) {
      const file = path.join(RESULTS_DIR, `${r.domain}.json`);
      const res = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
      const w = res ? isWalled(res) : false;
      if (w) walledDomains.add(r.domain);
      // Only a robots.txt that was actually read can say anything. Walled sites
      // often wall the file too; counting those as "raises no objection" made
      // the homepage claim 76% when half of them had never been read at all.
      const readable = res?.robotsReadable === true;
      const c = r.posture === "closed";
      if (w) walled += 1;
      if (c) sayClosed += 1;
      if (w && c) both += 1;
      if (w || c) refusing += 1;
      if (res?.robotsReadable === false) robotsUnknown += 1;
      if (w && readable) walledReadable += 1;
      if (w && readable && r.posture === "open") wallSilent += 1;
    }
    const pct = (k: number) => (n ? Math.round((100 * k) / n) : 0);
    summary.stats.pctClosed = pct(sayClosed);
    summary.stats.pctWalled = pct(walled);
    summary.stats.pctSayAndWall = pct(both);
    summary.stats.pctRefusing = pct(refusing);
    // Of the sites that wall, the share whose robots.txt raises no objection at
    // all: the wall is not the site saying no, it is the door being shut.
    summary.stats.pctWallSilent = walledReadable ? Math.round((100 * wallSilent) / walledReadable) : 0;
    summary.stats.walledReadable = walledReadable;
    summary.stats.pctRobotsUnknown = pct(robotsUnknown);
    const blockFaq = FIELD_FAQ.find((f) => f.q === "Which websites block AI agents?");
    if (blockFaq) {
      const named = ["etsy.com", "expedia.com", "hilton.com", "quora.com", "apnews.com", "fiverr.com"].filter((d) => walledDomains.has(d));
      blockFaq.a = `In our latest audit of the ${n} most-visited sites, ${pct(walled)}% block a plain AI agent at the door with a bot challenge or a refusal${named.length ? `, including ${named.slice(0, 4).join(", ")}` : ""}. Separately, ${pct(sayClosed)}% block most AI bots in robots.txt. They are rarely the same sites. Look up any site on the <a href="/ai-index/">AI-Readiness Index</a>.`;
    }
    console.log(`Refusals: ${refusing}/${n} (${pct(refusing)}%) — say closed ${sayClosed}, wall ${walled}, both ${both}; walls with a readable robots.txt ${walledReadable}, of which no objection ${wallSilent}`);
  }

  const history: Array<{ date: string } & Record<string, number>> = [];
  if (fs.existsSync(HISTORY_DIR)) {
    for (const file of (await fsp.readdir(HISTORY_DIR)).sort()) {
      if (file.endsWith(".json")) history.push(JSON.parse(await fsp.readFile(path.join(HISTORY_DIR, file), "utf8")));
    }
  }

  // Per-domain score history. 97 sites moved between the last two runs alone, so
  // a page that shows its own trajectory carries something no other page has.
  type Point = { date: string; score: number };
  const scoreHistory = new Map<string, Point[]>();
  for (const snap of history as unknown as Array<{ date: string; sites?: Array<{ domain: string; score: number }> }>) {
    for (const s of snap.sites ?? []) {
      scoreHistory.set(s.domain, [...(scoreHistory.get(s.domain) ?? []), { date: snap.date, score: s.score }]);
    }
  }

  const episodes: Episode[] = [];
  if (fs.existsSync(EPISODES_DIR)) {
    for (const file of (await fsp.readdir(EPISODES_DIR)).sort().reverse()) {
      if (file.endsWith(".json")) episodes.push(JSON.parse(await fsp.readFile(path.join(EPISODES_DIR, file), "utf8")));
    }
  }
  const latest = episodes[0] ?? null;
  for (const row of summary?.leaderboard ?? []) audited.add(row.domain);

  // The panel audits zoom.us while the agent visits zoom.com. Alias a brand to its audited domain,
  // but only when exactly one audited domain carries that name — never guess between two.
  const byBrand = new Map<string, string[]>();
  for (const domain of audited) {
    const brand = domain.split(".")[0];
    byBrand.set(brand, [...(byBrand.get(brand) ?? []), domain]);
  }
  const reportFor = (domain: string): string | null => {
    if (audited.has(domain)) return domain;
    const match = byBrand.get(domain.split(".")[0]);
    return match && match.length === 1 ? match[0] : null;
  };

  // Which episodes ran an errand against each domain? Closes the index → show loop.
  type Appearance = { date: string; taskId: string; title: string; outcome: EpisodeRun["outcome"]; visits: number };
  const appearances = new Map<string, Appearance[]>();
  for (const ep of episodes) {
    for (const run of ep.runs) {
      const claimed = new Set<string>();
      for (const site of runSites(run)) {
        const target = reportFor(site.domain);
        if (!target || claimed.has(target)) continue;
        claimed.add(target);
        const list = appearances.get(target) ?? [];
        list.push({ date: ep.date, taskId: run.taskId, title: run.title, outcome: run.outcome, visits: site.visits });
        appearances.set(target, list);
      }
    }
  }

  // ---------- Landing: the field test leads, the index is the reference ----------
  const s = summary?.stats;
  // The ticker states the rules; the numbers live in exactly one place, the scoreboard below it.
  const tickerSpans = latest
    ? `<span>no retries</span><span>no editing</span><span>no cherry-picking</span><span>read-only <b>http get</b> — no javascript, no logins, no forms</span><span>agent: <b>${esc(latest.model)}</b></span><span>producer: <b>${latest.producedBy === "seed" ? "seed tasks (producer offline)" : esc(latest.producerModel ?? LEGACY_PRODUCER_MODEL)}</b>${latest.producedBy === "seed" ? "" : " + live search"}</span><span>every transcript published verbatim</span>`
    : "";
  // The hero is a question the scoreboard answers. A first-time visitor has to learn
  // three things before anything else: what this site is, what question it exists to
  // answer, and what today's answer is. Everything else waits.
  const shareBtn = (url: string, title: string, cls = "share") =>
    `<button class="${cls}" type="button" data-share-url="${esc(url)}" data-share-title="${esc(title)}"><span class="share-label">Share</span></button>`;

  const fieldtestHero = latest
    ? `
<p class="eyebrow rise"><span class="live"></span>Agentability · an open experiment on the agentic web · a new episode every day</p>
<h1 class="rise d1">Can AI agents <span class="hl">actually</span> use the web?</h1>
<p class="lede rise d2"><b>We find out in public, every day.</b> An AI producer reads what the world is searching that morning and turns it
into ten real errands — what time is kick-off and on which channel, what magnitude was the quake, what does it cost,
what actually happened — and a real AI agent attempts them using nothing but plain web requests: no logins, no
JavaScript, no human help. Every transcript is published verbatim, wins and failures alike. Alongside the show, the ${s ? s.audited : ""} most-visited sites on the web are scored on how usable
they actually are for an agent.</p>
<div class="thisweek rise d3">
  <p class="thisweek-label">What we found · ${s ? s.audited : ""} sites audited · episode of ${prettyDate(latest.date)}</p>
  <div class="board">
    <div>
      <div class="score">${s ? s.pctWalled : 0}%</div>
      <span class="caption">of the ${s ? s.audited : ""} most-visited sites block an AI agent at the door</span>
    </div>
    <p class="runline"><b>${s ? s.pctClosed : 0}%</b> say no in robots.txt · <b>${s ? s.pctWallSilent : 0}%</b> of the walls we could check come with no objection to AI · <b>${s ? s.averageScore : 0}/100</b> average · today the agent finished <b>${latest.stats.completed}/${latest.stats.tasks}</b> errands and hit <b>${latest.stats.wallsHit}</b> bot walls</p>
  </div>
  <div class="stripwrap">${resultStrip(latest, `/fieldtest/${latest.date}/`)}</div>
</div>
<div class="hero-actions rise d4">
  <a class="hero-cta" href="/fieldtest/${latest.date}/">Read today's transcripts →</a>
  <a class="hero-alt" href="/ai-index/">See all ${s ? s.audited : ""} site scores</a>
  ${shareBtn(SITE, "Can AI agents actually use the web? Agentability tests it in public, every day.")}
</div>
<form id="check" class="chk-form chk-home rise d4" data-sitecheck="checkout" data-source="home">
  <label for="chk-home-input">Is your site ready for AI agents? Check it free, in seconds:</label>
  <input id="chk-home-input" type="text" name="domain" placeholder="yoursite.com" autocomplete="off" spellcheck="false" required>
  <button type="submit">Check it now</button>
</form>
<div id="checkout" class="chk-out" aria-live="polite" hidden></div>
<script src="${CHECK_JS_SRC}" defer></script>
<div class="addai rise d4" id="add-to-ai">
  <p class="addai-h">Or check sites from inside ChatGPT or Claude</p>
  <div class="addai-url"><code>https://agentability.org/mcp</code><button class="chk-copy" type="button" data-copy="https://agentability.org/mcp" data-where="home">Copy</button></div>
  <ul class="addai-steps">
    <li><b>ChatGPT</b> <a href="https://chatgpt.com/plugins/plugin_asdk_app_6b0b1dfc73e48191ba8bbe65836b719f">Install the Agentability plugin</a></li>
    <li><b>Claude</b> <a href="https://claude.ai/directory/connectors/agentability">Add the Agentability connector</a></li>
    <li><b>Cursor</b> <a href="cursor://anysphere.cursor-deeplink/mcp/install?name=agentability&config=eyJ1cmwiOiJodHRwczovL2FnZW50YWJpbGl0eS5vcmcvbWNwIn0=">Add</a> &middot; <b>VS Code</b> <a href="vscode:mcp/install?%7B%22name%22%3A%22agentability%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A//agentability.org/mcp%22%7D">Add</a> &middot; <a href="/support/#use-in-your-ai">All the ways</a></li>
  </ul>
  <p class="addai-note">Listed in ChatGPT&rsquo;s and Claude&rsquo;s directories. Other tools: paste the address above as an MCP server; no account, no key. Then ask &ldquo;can AI agents use example.com?&rdquo;</p>
</div>
<p class="orient rise d4">New here? <a href="/fieldtest/${latest.date}/">Watch an agent try and fail</a> ·
<a href="/ai-index/">look up a site's score</a> · <a href="/guides/ai-readiness-audit-checklist/">fix your own site</a> ·
<a href="/shops/">see if AI can shop these stores</a> · <a href="/webmcp/">see who uses WebMCP</a> · <a href="/nlweb/">and NLWeb</a> · <a href="#check">check yours now, free</a> · <a href="/support/#use-in-your-ai">use it inside Claude or ChatGPT</a> · <a href="/docs/">take the raw data</a></p>
<div class="ticker rise d4"><div class="ticker-track">${tickerSpans}${tickerSpans}</div></div>
<h2>Where it got interesting</h2>
${segCards(latest)}`
    : `
<p class="eyebrow"><span class="live"></span>Agentability · an open experiment on the agentic web</p>
<h1>Can AI agents <span class="hl">actually</span> use the web?</h1>
<p class="lede"><b>We find out in public, every day.</b> An AI producer invents ten everyday errands, a real AI agent
attempts them with read-only web access, and every transcript is published verbatim — wins and failures alike. The
first episode is in production.</p>`;
  // Only worth splitting the table when the two halves can't overlap.
  const bottomFive = summary && summary.leaderboard.length > 12 ? summary.leaderboard.slice(-5) : [];
  // Everyone tied at the ceiling: a set, not a ranking, so it is shown as one.
  const perfect = summary ? summary.leaderboard.filter((r) => r.score === 100) : [];
  const landingBody = `${fieldtestHero}
${summary && s
    ? `
<h2>The other half: the ${s.audited} most-visited sites, scored</h2>
<p class="lede">Every week the ${s.audited} most-visited sites on the web are audited against the
conventions real AI agents rely on — <code>llms.txt</code>, crawler policy, content you can read without a browser,
structured data, MCP. Every site gets a public report with a score and the exact fix for each failed check. When the
agent hits a wall in an episode, the index has usually already predicted it.</p>
<div class="figs">
  <div class="fig"><b>${s.averageScore}/100</b><small>average readiness score</small></div>
  <div class="fig"><b>${s.pctLlmsTxt}%</b><small>publish llms.txt</small></div>
  <div class="fig"><b>${s.pctBlockingSomeAI}%</b><small>block at least one AI crawler</small></div>
  <div class="fig"><b>${s.pctWalled}%</b><small>block an AI agent at the door; ${s.pctClosed}% say no in robots.txt</small></div>
  ${s.pctNoResponse ? `<div class="fig"><b>${s.pctNoResponse}%</b><small>wouldn't answer at all</small></div>` : ""}
</div>
<h2>Who is ready, and who is not</h2>
<p class="lede">${perfect.length} sites answer every check perfectly, so the top of the ranking is a ${perfect.length}-way
tie and tells you nothing. The spread, and the bottom, do.</p>
${gradeSpread(summary.leaderboard)}
${perfect.length ? `<p class="runline" style="margin:28px 0 0">Perfect ${perfect[0].score}/100 — ${perfect.length} site${perfect.length > 1 ? "s" : ""}</p>
<div class="chips">${perfect.map((r) => `<span class="chip"><a href="/ai-index/site/${esc(r.domain)}/">${esc(r.domain)}</a></span>`).join("")}</div>` : ""}
${bottomFive.length ? `<p class="runline" style="margin:28px 0 0">Where agents get stuck — ranks ${bottomFive[0].rank}–${bottomFive[bottomFive.length - 1].rank} of ${s.audited}</p>
${leaderboardTable(bottomFive)}` : ""}
<p style="margin-top:14px"><a href="/ai-index/">Full ranked index of ${s.audited} sites →</a></p>
<div class="cta"><b>Work on one of these sites?</b> Every failed check on your report page has a concrete fix, and scores
refresh weekly. <a href="https://github.com/khalidsaidi/agentability/issues/new?title=Audit%20request:%20yourdomain.com&labels=audit-request">Request an audit</a>
of any site — it's free and takes one issue.</div>`
    : ""}
<h2>Why this exists</h2>
<p class="lede">Agents are the web's newest audience: assistants that read pages, cite sources, and run errands for
people. Whether the web actually works for them is an empirical question — so we test it, in public, every day,
with verbatim transcripts, reproducible checks, and open data. History accrues weekly${history.length > 1 ? ` (${history.length} snapshots so far)` : ""}.</p>`;

  await fsp.writeFile(
    path.join(OUT, "index.html"),
    shell({
      title: "Agentability — can AI agents actually use the web?",
      description: latest
        ? fitDescription(
            `${s ? s.pctWalled : 0}% of the ${s ? s.audited : ""} most-visited sites block AI agents at the door.`,
            "A real AI agent runs web errands daily, every transcript published.",
            "Free AI visibility scores."
          )
        : "A real AI agent attempts everyday web errands each day, every transcript published, beside an index of sites scored for AI-agent readiness.",
      canonicalPath: "/",
      body: landingBody,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "WebSite",
        name: "Agentability",
        url: SITE,
        description: "Open-source observatory measuring AI-agent readiness of the web.",
      },
    }),
    "utf8"
  );

  // ---------- Full index page + site reports ----------
  if (summary && s) {
    await fsp.mkdir(path.join(OUT, "ai-index"), { recursive: true });
    const failShare = summary.leaderboard.length
      ? Math.round((summary.leaderboard.filter((r) => r.score < 55).length / summary.leaderboard.length) * 100)
      : 0;
    await fsp.writeFile(
      path.join(OUT, "ai-index/index.html"),
      shell({
        // Search Console says the demand is "ai agent readiness checker / checklist /
        // assessment" — queries this page answers but never said the words for.
        title: "AI Agent Readiness Checker — look up any site's score",
        description: fitDescription(
          `AI agent readiness checker: scores for the ${s.audited} most-visited sites; ${s.pctWalled}% block AI agents at the door.`,
          "Check any website free.",
          `Updated ${generated}.`
        ),
        canonicalPath: "/ai-index/",
        body: `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · AI-Readiness Index · updated ${generated}</p>
<h1>AI agent readiness checker</h1>
<p class="lede">The AI-Readiness Index: the ${s.audited} most-visited sites on the web — plus any site someone asked us to score —
each measured on how usable it actually is for an AI agent. ${s.pctWalled}% block an AI agent at the door and ${s.pctClosed}% say no in robots.txt. Average ${s.averageScore}/100. Checks: llms.txt, AI-crawler policy,
content parseability, structured data, sitemap, task reachability, plus MCP/OpenAPI bonuses — <a href="/methodology/">methodology</a>.</p>
${notificationControls(["index"])}
<div class="lookup">
  <input id="sitefind" type="search" placeholder="Type a domain — cursor.com, bbc.co.uk, shopify.com…" autocomplete="off" spellcheck="false" aria-label="Find a site in the index">
  <span id="findcount" aria-live="polite"></span>
</div>
<p class="askline" id="askline">Missing a site? Type it above and check it instantly, or <a id="asklink" href="${ISSUE_NEW}">ask us to add it to the Index</a>.</p>
<div id="checkout" class="chk-out" aria-live="polite" hidden></div>
<script src="${CHECK_JS_SRC}" defer></script>
${leaderboardTable(summary.leaderboard)}
<script>
(function () {
  var box = document.getElementById('sitefind');
  var out = document.getElementById('findcount');
  if (!box) return;
  var ASK_URL = '${ISSUE_NEW}';
  var rows = [].slice.call(document.querySelectorAll('tbody tr'));
  var keys = rows.map(function (tr) { return (tr.textContent || '').toLowerCase(); });
  var total = rows.length;
  function run() {
    var q = box.value.trim().toLowerCase();
    var n = 0;
    for (var i = 0; i < rows.length; i++) {
      var hit = !q || keys[i].indexOf(q) > -1;
      rows[i].style.display = hit ? '' : 'none';
      if (hit) n++;
    }
    out.textContent = q ? n + ' of ' + total : '';
    // Nothing matched: the commonest reason is that the site simply is not on the
    // panel yet, so offer the request instead of an empty table.
    // Built from nodes, never from innerHTML: q is whatever the visitor typed.
    var ask = document.getElementById('askline');
    if (ask) {
      var looksLikeDomain = /^[a-z0-9.-]+\\.[a-z]{2,}$/.test(q);
      ask.textContent = '';
      var a = document.createElement('a');
      if (q && n === 0 && looksLikeDomain) {
        ask.appendChild(document.createTextNode(q + ' is not in the Index yet. '));
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'chk-btn';
        b.textContent = 'Check ' + q + ' now';
        b.addEventListener('click', function () {
          if (window.agentabilityCheck) window.agentabilityCheck(q, document.getElementById('checkout'), b, 'index');
        });
        ask.appendChild(b);
        ask.appendChild(document.createTextNode(' or '));
        // Build the href as a string: reading it back off the element re-encodes it.
        a.href = ASK_URL + '&title=' + encodeURIComponent('Audit request: ' + q);
        a.textContent = 'ask us to add it to the Index';
        ask.appendChild(a);
        ask.appendChild(document.createTextNode('.'));
      } else if (q && n === 0) {
        ask.appendChild(document.createTextNode('No match. Type a full domain like example.com to check it instantly, or '));
        a.href = ASK_URL;
        a.textContent = 'ask us to add a site';
        ask.appendChild(a);
        ask.appendChild(document.createTextNode('.'));
      } else {
        ask.appendChild(document.createTextNode('Missing a site? Type it above and check it instantly, or '));
        a.href = ASK_URL;
        a.textContent = 'ask us to add it to the Index';
        ask.appendChild(a);
        ask.appendChild(document.createTextNode('.'));
      }
    }
    return { q: q, n: n };
  }
  box.value = new URLSearchParams(location.search).get('q') || '';
  if (box.value) run();
  box.addEventListener('input', run);
  // One event per settled search, not per keystroke.
  var timer;
  box.addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      var r = run();
      if (r.q.length > 1 && window.gtag) {
        gtag('event', 'site_lookup', { results: r.n, page_type: 'index' });
      }
    }, 900);
  });
})();
</script>
${s.noResponse ? `<p class="lede" style="margin-top:18px"><b>${s.noResponse} of ${s.eligible} sites are not in this table</b> because they never
answered. They timed out, looped, or refused the request outright — ${s.pctNoResponse}% of everything we tried. A site an agent
cannot reach at all is the bluntest answer to the question this index asks, so it is counted here rather than quietly dropped.
Domains whose DNS does not resolve are excluded entirely: they were never websites.</p>` : ""}
${summary.unreachable.length ? `<p style="margin-top:14px;color:#667085;font-size:.85rem">Unreachable this run: ${summary.unreachable.map(esc).join(", ")}.</p>` : ""}
<div class="cta">Your site missing or mis-scored? <a href="https://github.com/khalidsaidi/agentability/issues/new?title=Audit%20request:%20yourdomain.com&labels=audit-request">Open an issue</a> — audits are free, from public surfaces only, and re-run weekly.</div>`,
        jsonLd: {
          "@context": "https://schema.org",
          "@type": "ItemList",
          name: "The AI-Readiness Index",
          description: `${s.audited} well-known sites ranked by AI-agent readiness.`,
          numberOfItems: summary.leaderboard.length,
          itemListElement: summary.leaderboard.slice(0, 25).map((r) => ({
            "@type": "ListItem",
            position: r.rank,
            name: r.domain,
            url: `${SITE}/ai-index/site/${r.domain}/`,
          })),
        },
      }),
      "utf8"
    );

    // The content filter has to apply here too, not just to the panel.
    // build-panel.ts keeps only domains judged "ok", but these pages are built
    // from the results directory, which keeps every domain ever audited — so a
    // site filtered out of the ranked table months ago still had a public report
    // page. janitorai.com was judged "porn" and was still served at
    // /ai-index/site/janitorai.com/ until this check existed.
    const contentVerdicts = readVerdicts();
    const commerceVerdicts = readCommerceVerdicts();
    const files = (await fsp.readdir(RESULTS_DIR)).filter((f) => f.endsWith(".json"));
    const filteredDomains: string[] = [];
    for (const file of files) {
      const r = JSON.parse(await fsp.readFile(path.join(RESULTS_DIR, file), "utf8"));
      if (r.status !== "complete") continue;
      // Unjudged domains still get a page: a missing verdict means the classifier
      // has not reached it, not that it is adult or gambling.
      const verdict = contentVerdicts[r.domain];
      if (verdict && verdict !== "ok") {
        filteredDomains.push(r.domain);
        continue;
      }
      const rank = summary.leaderboard.find((x) => x.domain === r.domain)?.rank;
      const checksRows = r.checks
        .map(
          (c: any) => `<tr>
  <td><span class="chip">${esc(c.id)}</span></td>
  <td><b>${esc(c.title)}</b><br><span style="color:#667085;font-size:.86em">${esc(c.detail)}</span></td>
  <td class="num">${c.points}/${c.maxPoints}</td>
  <td class="status-${esc(c.status)}">${esc(c.status)}</td>
</tr>`
        )
        .join("\n");
      const robotsRow = r.robotsReadable === false
        ? `<p style="margin-top:8px"><span class="chip" title="robots.txt policy">robots.txt: could not be read, policy unknown</span></p>`
        : r.robots.length
        ? `<p style="margin-top:8px">${r.robots
            .map((p: any) => `<span class="chip" title="robots.txt policy">${esc(p.bot)}: ${esc(p.policy)}</span>`)
            .join(" ")}</p>`
        : "";
      const dir = path.join(OUT, "ai-index/site", r.domain);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.mkdir(path.join(OUT, "badge"), { recursive: true });
      await fsp.writeFile(path.join(OUT, "badge", `${r.domain}.svg`), badgeSvg(r.domain, r.score, r.grade), "utf8");
      const badgeUrl = `${SITE}/badge/${r.domain}.svg`;
      const reportUrl = `${SITE}/ai-index/site/${r.domain}/`;
      const embedHtml = `<a href="${reportUrl}"><img src="${badgeUrl}" alt="AI-Ready ${r.score}/100 — ${r.domain} on the Agentability AI-Readiness Index" height="20"></a>`;
      const embedMd = `[![AI-Ready ${r.score}/100](${badgeUrl})](${reportUrl})`;
      await fsp.writeFile(
        path.join(dir, "index.html"),
        shell({
          // These are the only pages on this site that rank — Search Console has
          // them at position 8-9 for the domain's own name, while every hub page
          // ranks nowhere. So the title has to earn the click, not just name the
          // page: lead with the question someone would actually ask about a site,
          // and put the score where it reads as an answer.
          title: `Is ${r.domain} ready for AI agents? ${r.score}/100`,
          description: fitDescription(
            `${r.domain} scores ${r.score}/100 (${r.grade}) for AI-agent readiness: ${r.checks.filter((c: any) => c.status === "pass").length} of ${r.checks.length} checks passed.`,
            isWalled(r) && "It blocks AI agents at the door.",
            r.paradox && "It publishes llms.txt while blocking AI crawlers.",
            webMcpTools(r.domain).length > 0 && `It registers ${webMcpTools(r.domain).length} WebMCP tool${webMcpTools(r.domain).length === 1 ? "" : "s"}.`,
            "Free check-by-check report.",
            "What would it take to fix?"
          ),
          canonicalPath: `/ai-index/site/${r.domain}/`,
          body: `
<p class="eyebrow"><a href="/ai-index/" style="text-decoration:none;color:inherit">← AI-Readiness Index</a></p>
<h1>${esc(r.domain)}</h1>
${isWalled(r) ? `<p class="lede"><b>${esc(r.domain)} blocks AI agents at the door.</b> In our latest audit, a plain fetch of its homepage got a bot challenge or a refusal, not the page. ${r.robotsReadable === false ? "Its robots.txt could not be read either, so its stated AI policy is unknown." : r.posture === "open" ? "Its robots.txt raises no objection to AI, so this wall is not a stated policy." : "Its robots.txt also restricts AI bots."}</p>` : ""}
${commerceVerdicts[r.domain] === "shop" ? `<p class="lede">It is one of the <a href="/shops/">online shops we score for AI shopping agents</a>.</p>` : ""}
<p><span class="scorebig" style="color:${scoreColor(r.score)}">${r.score}</span><span style="color:#667085">/100</span>
&nbsp; <span class="chip">${esc(r.grade)}</span>${rank ? ` <span class="chip">#${rank} of ${s.audited}</span>` : ""}
${r.paradox ? ' <span class="chip paradox">the paradox: courts AI, blocks AI</span>' : ""}</p>
<p class="lede">Audited ${(() => {
  const own = new Date(r.checkedAt).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
  if ((r as any).carriedForward) return `${own} (site unreachable during the latest run — showing the last successful audit)`;
  // The panel is rebuilt from popularity data, so sites drop out of it. Their
  // reports stay up — the URLs are indexed and removing them has cost us before —
  // but the page has to say it is a historical result, not today's.
  const sameRun = summary && r.checkedAt.slice(0, 10) === summary.generatedAt.slice(0, 10);
  return sameRun ? generated : `${own} — ${esc(r.domain)} has since dropped out of the panel, so this is the last audit we ran rather than today's`;
})()} from public surfaces only. Can AI agents discover, read, and act on
${esc(r.domain)}? Check by check:</p>
${robotsRow}
<table>
<thead><tr><th>Check</th><th>Finding</th><th class="num">Points</th><th>Result</th></tr></thead>
<tbody>${checksRows}</tbody>
</table>
${webMcpTools(r.domain).length ? `<p class="lede"><b>WebMCP:</b> in Chrome, ${esc(r.domain)}&rsquo;s homepage registers ${webMcpTools(r.domain).length} <a href="/webmcp/">WebMCP</a> tool${webMcpTools(r.domain).length === 1 ? "" : "s"} for in-browser AI agents: ${webMcpTools(r.domain).map((t) => `<code>${esc(t.name)}</code>`).join(", ")}. ${webMcpTools(r.domain).filter((t) => t.readOnly).length} marked read-only, ${webMcpTools(r.domain).filter((t) => t.consequential).length} marked to ask the user first. Reported, not scored.</p>` : ""}
${(() => {
  const nl = summary?.leaderboard.find((x) => x.domain === r.domain);
  if (!nl?.nlweb) return "";
  const parts = [
    ...(nl.nlwebEndpoint ? [`serves it at <code>${esc(nl.nlwebEndpoint)}</code> (tools: ${(nl.nlwebTools ?? []).map((t) => `<code>${esc(t)}</code>`).join(", ")})`] : []),
    ...(nl.nlwebSchemamaps?.length ? [`advertises a Schema Map in robots.txt (${nl.nlwebSchemamaps.map((u) => `<code>${esc(u)}</code>`).join(", ")})`] : []),
  ];
  return `<p class="lede"><b>NLWeb:</b> ${esc(r.domain)} uses <a href="/nlweb/">NLWeb</a>, Microsoft&rsquo;s open protocol that lets AI agents ask a site questions in plain language: it ${parts.join(", and ")}. Reported, not scored.</p>`;
})()}
${(appearances.get(r.domain) ?? []).length
    ? `<h2>What happened when an agent tried to use it</h2>
<p class="lede">A real agent ran ${(appearances.get(r.domain) ?? []).length === 1 ? "an errand" : "errands"} against ${esc(r.domain)} in the
<a href="/fieldtest/">Field Test</a> — the score above is the prediction, this is the result.</p>
<ul class="appear">${(appearances.get(r.domain) ?? [])
        .slice(0, 6)
        .map(
          (a) => `<li class="${a.outcome}">
<span class="v">${STAMP_LABEL[a.outcome]}</span>
<a href="/fieldtest/${esc(a.date)}/#task-${esc(a.taskId)}">${esc(a.title)}</a>
<span class="m">${prettyDate(a.date)} · ${a.visits} page${a.visits === 1 ? "" : "s"} read here</span>
</li>`
        )
        .join("")}</ul>`
    : ""}
${(() => {
  const fixes = r.checks.map((c: any) => ({ c, fix: fixFor(r.domain, c, r.robots) })).filter((x: any) => x.fix);
  if (!fixes.length) return "";
  const core = fixes.filter((x: any) => x.c.id[0] === "A");
  return `<h2>What ${esc(r.domain)} would have to change</h2>
<p class="lede">${core.length
    ? `${core.length} check${core.length > 1 ? "s" : ""} cost ${esc(r.domain)} points. Each one below is the specific remedy for what we measured, not general advice.`
    : `Nothing required — the core checks all pass. What is left is optional.`}</p>
<ol class="fixes">${fixes
    .map((x: any) => `<li><b>${esc(x.c.title)}</b><span class="pts">${x.c.points}/${x.c.maxPoints}</span><p>${x.fix}</p></li>`)
    .join("")}</ol>`;
})()}
${(() => {
  const pts = scoreHistory.get(r.domain) ?? [];
  if (pts.length < 2) return "";
  const first = pts[0];
  const last = pts[pts.length - 1];
  const delta = last.score - first.score;
  const since = new Date(first.date).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
  const line = delta === 0
    ? `Unchanged at ${last.score}/100 since ${since}.`
    : `${delta > 0 ? "Up" : "Down"} ${Math.abs(delta)} point${Math.abs(delta) === 1 ? "" : "s"} since ${since}.`;
  return `<h2>How this score has moved</h2>
<p class="lede">${line} Every audit is a fresh fetch, so a change here means something on ${esc(r.domain)} changed.</p>
<div class="spark">${pts
    .map((p) => `<span><i style="height:${Math.max(3, p.score)}%;background:${scoreColor(p.score)}" title="${esc(p.date)}: ${p.score}/100"></i>
<b>${p.score}</b><em>${new Date(p.date).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</em></span>`)
    .join("")}</div>`;
})()}
<h2>Put this score on your site</h2>
<p class="lede">The badge reads live from this page, so it updates itself when the score changes. Free, no attribution
required beyond the link it already carries.</p>
<p class="badgeshow"><img src="/badge/${esc(r.domain)}.svg" width="${72 + Math.round(18 + `${r.score}/100`.length * 7.4)}" height="20"
  alt="AI-Ready ${r.score} out of 100 for ${esc(r.domain)}"></p>
<p class="snipl">HTML</p>
<input class="snip" readonly onclick="this.select()" value="${esc(embedHtml)}">
<p class="snipl">Markdown</p>
<input class="snip" readonly onclick="this.select()" value="${esc(embedMd)}">
<div class="cta"><b>Work on ${esc(r.domain)}?</b> Each failed check maps to a concrete fix in the
<a href="/methodology/">methodology</a> — most ship in under an hour. Scores refresh weekly;
<a href="https://github.com/khalidsaidi/agentability/issues/new?title=Re-audit:%20${esc(r.domain)}&labels=audit-request">request a re-run</a> after you deploy.</div>`,
          jsonLd: {
            "@context": "https://schema.org",
            "@type": "Dataset",
            name: `${r.domain} AI-readiness audit`,
            description: `AI-agent readiness score for ${r.domain}: ${r.score}/100 (${r.grade}).`,
            url: `${SITE}/ai-index/site/${r.domain}/`,
            dateModified: summary.generatedAt,
            creator: { "@type": "Organization", name: "Agentability", url: SITE },
          },
        }),
        "utf8"
      );
    }

    // A filtered domain's page stops being generated, and the URL still has to
    // tell Google something. A 301 to /ai-index/ was the wrong instruction: a
    // redirect asks Google to MERGE the old URL into the target, which would
    // attach gambling-query relevance to the index page — the opposite of
    // removing it. (Commit 26dfcbc's 301s were right for pages we wanted to keep
    // ranking; these we want gone, which is a different instruction.)
    //
    // "Remove this from your index" is noindex. Firebase static hosting cannot
    // return 410 without Cloud Functions, and this project deliberately runs
    // hosting-only, so each filtered URL serves a bare noindex stub instead:
    // nothing about the site it used to describe, nothing worth keeping, and an
    // explicit instruction to drop it. Once Search Console reports them gone,
    // these stubs can be deleted outright.
    for (const domain of filteredDomains) {
      const dir = path.join(OUT, "ai-index/site", domain);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(
        path.join(dir, "index.html"),
        shell({
          title: "Page removed",
          description: "This report is no longer published.",
          canonicalPath: `/ai-index/site/${domain}/`,
          noindex: true,
          body: `
<p class="eyebrow"><a href="/ai-index/" style="text-decoration:none;color:inherit">← AI-Readiness Index</a></p>
<h1>This report is no longer published</h1>
<p class="lede">The Index covers the most-visited sites on the web, minus pornography, piracy and gambling. This domain
falls into one of those categories, so its report has been withdrawn and this page asks search engines to drop it.
How the panel is selected, and every classification behind it, is in the <a href="/methodology/">methodology</a>.</p>
<div class="cta"><b>Looking for a site's score?</b> <a href="/ai-index/">Search the Index</a> — ${s.audited} sites,
free, updated weekly.</div>`,
        }),
        "utf8"
      );
    }
    console.log(`Content filter: ${filteredDomains.length} domains withdrawn (noindex stubs)`);
  }

  // ---------- Shops: can an agent actually buy? ----------
  // A view, not a second index. Membership comes from the model verdict cached
  // in commerce.json, and every row links to the report page the site already
  // has — no new per-site URLs, because moving or duplicating those has cost
  // this site its search traffic once before.
  if (summary && s && fs.existsSync(COMMERCE_PATH)) {
    const verdicts = readCommerceVerdicts();
    const shops = summary.leaderboard.filter((r) => verdicts[r.domain] === "shop");
    if (shops.length) {
      const withUcp = shops.filter((r) => r.ucp);
      const shopify = shops.filter((r) => r.platform === "Shopify");
      const ucpNotShopify = withUcp.filter((r) => r.platform !== "Shopify");
      const shopsClosed = shops.filter((r) => r.posture === "closed");
      const shopsWalled = shops.filter((r) => walledDomains.has(r.domain));
      const avg = Math.round(shops.reduce((acc, r) => acc + r.score, 0) / shops.length);
      await fsp.mkdir(path.join(OUT, "shops"), { recursive: true });
      await fsp.writeFile(
        path.join(OUT, "shops/index.html"),
        shell({
          title: `AI Shopping Agents: Can They Buy From These ${shops.length} Shops?`,
          description: fitDescription(
            `Can AI shopping agents use ${shops.length} big online shops? ${Math.round((100 * shopsWalled.length) / shops.length)}% block AI agents at the door; ${withUcp.length} publish a UCP profile.`,
            `Free, updated ${generated}.`
          ),
          canonicalPath: "/shops/",
          body: `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · Agentic commerce · updated ${generated}</p>
<h1>Can AI shopping agents buy from these shops?</h1>
<p class="lede">${shops.length} of the ${s.audited} sites we have audited sell something. ${Math.round((100 * shopsWalled.length) / shops.length)}% of them block an AI agent at the door, before it sees a single product. These are their scores, plus whether
they publish a <a href="https://ucp.dev/" rel="nofollow">Universal Commerce Protocol (UCP)</a> profile — the one agentic-commerce standard that can be
verified from outside. We read these sites and do not attempt a purchase, so a good score means an agent can get in and read, not that it can check out. Average ${avg}/100.</p>

<div class="meter2">
  <div><b>${shops.length}</b><span>shops audited</span></div>
  <div><b>${withUcp.length}</b><span>publish a UCP profile</span></div>
  <div><b>${shopsWalled.length}</b><span>block AI agents at the door</span></div>
  <div><b>${shopsClosed.length}</b><span>closed to AI agents by policy</span></div>
  <div><b>${avg}/100</b><span>average score</span></div>
</div>

<p class="lede" style="margin-top:26px"><b>Read the UCP column with care.</b>
Shopify publishes a UCP profile on behalf of its merchants, so on a panel of Shopify stores this column would mostly be
reporting who uses Shopify. ${shopify.length
  ? `${shopify.length} shop${shopify.length === 1 ? " here is" : "s here are"} on Shopify, so read ${shopify.length === 1 ? "that row" : "those rows"} as the platform's decision, not the merchant's.`
  : `We detect no Shopify storefront among these shops, so ${withUcp.length ? `the ${withUcp.length} that publish UCP do not look like a Shopify default` : "nothing here looks like a Shopify default"}.`}
The rest of the score is the same nine checks as the main <a href="/ai-index/">index</a>, which measure things no platform
hands you: whether your homepage survives a fetch without JavaScript, whether an agent can reach your pricing and support, whether your
site carries structured data.</p>

<p class="lede"><b>What is deliberately not scored here.</b> ACP, the OpenAI and Stripe protocol, is approval-gated and
delivered as a product feed, so there is no endpoint to test and no way for anyone outside to confirm a merchant supports
it — including the trade press quoting adoption figures for it. We would rather publish nothing than a number we cannot
reproduce. <a href="/methodology/">Methodology</a>.</p>

${shopsTable(shops)}

<div class="cta"><b>Run a shop?</b> Every row links to a full report with the specific fixes for whatever it failed.
Not listed? <a href="${ISSUE_NEW}">Ask us to audit it</a> — free, and we audit anyone who asks.</div>`,
          jsonLd: {
            "@context": "https://schema.org",
            "@type": "Dataset",
            name: "Agentic commerce readiness",
            description: `${shops.length} online shops scored on AI-agent readiness and UCP adoption.`,
            url: `${SITE}/shops/`,
            dateModified: summary.generatedAt,
            creator: { "@type": "Organization", name: "Agentability", url: SITE },
          },
        }),
        "utf8"
      );
      console.log(`Shops page: ${shops.length} shops, ${withUcp.length} with UCP (${ucpNotShopify.length} not Shopify)`);
    }
  }

  // ---------- WebMCP: which audited sites register tools for in-browser agents ----------
  // Measured weekly in a real browser by scripts/run-webmcp.ts; reported, never scored.
  if (summary && s && WEBMCP) {
    const listed = new Set(summary.leaderboard.map((r) => r.domain));
    const sites = WEBMCP.sites.filter((x) => listed.has(x.domain));
    const loaded = sites.filter((x) => x.outcome === "tools" || x.outcome === "none");
    const withTools = sites.filter((x) => x.outcome === "tools").sort((a, b) => b.tools.length - a.tools.length || a.domain.localeCompare(b.domain));
    const walled = sites.filter((x) => x.outcome === "walled").length;
    const failed = sites.filter((x) => x.outcome === "failed").length;
    const allTools = withTools.flatMap((x) => x.tools);
    const ro = allTools.filter((t) => t.readOnly).length;
    const cq = allTools.filter((t) => t.consequential).length;
    const pct = loaded.length ? ((100 * withTools.length) / loaded.length).toFixed(1) : "0";
    const scanDate = WEBMCP.generatedAt.slice(0, 10);
    const rankOf = new Map(summary.leaderboard.map((r) => [r.domain, r.rank]));
    const toolList = (tools: WebMcpTool[]) =>
      tools
        .map((t) => `<code>${esc(t.name)}</code>${t.readOnly ? ' <span class="chip" title="readOnlyHint">read-only</span>' : ""}${t.consequential ? ' <span class="chip" title="consequentialHint">asks first</span>' : ""}`)
        .join(", ");
    const table = withTools.length
      ? `<table>
<thead><tr><th class="num">#</th><th>Site</th><th class="num">Tools</th><th class="num hide-sm">Read-only</th><th class="num hide-sm">Asks first</th><th>Tool names</th></tr></thead>
<tbody>
${withTools
  .map(
    (x) => `<tr>
  <td class="num">${rankOf.get(x.domain) ?? ""}</td>
  <td><a href="/ai-index/site/${esc(x.domain)}/">${esc(x.domain)}</a></td>
  <td class="num">${x.tools.length}</td>
  <td class="num hide-sm">${x.tools.filter((t) => t.readOnly).length}</td>
  <td class="num hide-sm">${x.tools.filter((t) => t.consequential).length}</td>
  <td style="font-size:.85rem">${toolList(x.tools)}</td>
</tr>`
  )
  .join("\n")}
</tbody></table>`
      : `<p class="lede">No audited site registered a WebMCP tool on its homepage this week.</p>`;
    await fsp.mkdir(path.join(OUT, "webmcp"), { recursive: true });
    await fsp.writeFile(
      path.join(OUT, "webmcp/index.html"),
      shell({
        title: `WebMCP in Chrome: ${withTools.length} of the ${s.audited} Top Sites Give AI Agents Tools`,
        description: fitDescription(
          `WebMCP in Chrome: ${withTools.length} of the ${s.audited} most-visited sites give AI agents tools (web MCP), measured weekly.`,
          "Few are labelled read-only.",
          `Updated ${scanDate}.`
        ),
        canonicalPath: "/webmcp/",
        body: `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · WebMCP · scanned ${scanDate}</p>
<h1>Which of the most-visited sites use WebMCP?</h1>
<p class="lede"><a href="https://webmachinelearning.github.io/webmcp/" rel="nofollow noopener">WebMCP</a> lets a web page hand an AI agent
tools to call, such as <code>search_products</code> or <code>proceed_to_checkout</code>, instead of making it click through the page.
It works only for agents running inside the browser, and only after the page&rsquo;s JavaScript runs. Chrome is trialling it.
Every week we open the homepage of each of the ${s.audited} sites in our <a href="/ai-index/">Index</a> in Chrome with WebMCP switched on,
and record every tool it registers.</p>

<div class="meter2">
  <div><b>${withTools.length}</b><span>sites register tools</span></div>
  <div><b>${pct}%</b><span>of the ${loaded.length} homepages that loaded</span></div>
  <div><b>${allTools.length}</b><span>tools in total</span></div>
  <div><b>${ro}</b><span>labelled read-only</span></div>
  <div><b>${cq}</b><span>labelled to ask the user first</span></div>
</div>

<p class="lede" style="margin-top:26px"><b>The labels are the story.</b> WebMCP lets a site mark each tool: <code>readOnlyHint</code> when it only
reads, <code>consequentialHint</code> when it changes something, so the browser can ask the user before an agent runs it. ${ro} of the
${allTools.length} tools here are marked read-only and ${cq} ${cq === 1 ? "is" : "are"} marked to ask first. Everything else, including tools named
for carts, checkouts and sign-ups, carries no hint either way, so an agent can&rsquo;t tell from the label whether calling it changes anything.</p>

${table}

<h2>How we measured it</h2>
<p class="lede">Google Chrome ${esc(WEBMCP.chrome)} with the WebMCP feature on, one visit to each homepage. We read the tools from
<code>document.modelContext.getTools()</code> 6 seconds after the page loads, and also record any <code>registerTool()</code> call made before
then. Tools a site registers only on other pages or after a click aren&rsquo;t counted, so these numbers are a floor. ${walled} homepages
answered our browser with a bot wall and ${failed} didn&rsquo;t load in time; they are left out of the percentage. WebMCP is reported here,
not scored: the Index score comes from checks any agent can make without a browser. The raw scan is
<a href="/data/webmcp.json">open data</a>.</p>

<h2>Add WebMCP to your own site</h2>
<p class="lede">Register tools from a script on your pages with <code>document.modelContext.registerTool()</code>, mark each one honestly with
<code>readOnlyHint</code> or <code>consequentialHint</code>, and join <a href="https://developer.chrome.com/docs/ai/webmcp" rel="nofollow noopener">Chrome&rsquo;s origin trial</a>
so it works for visitors without a flag. Agentability does this itself: every page registers <code>check_site</code>, <code>lookup_index</code>
and <code>get_findings</code>, all read-only &mdash; <a href="https://github.com/khalidsaidi/agentability/blob/main/scripts/site/webmcp.js">the whole script</a>.
To check your site the way agents without a browser see it, <a href="/#check">run the free check</a>.</p>`,
        jsonLd: {
          "@context": "https://schema.org",
          "@type": "Dataset",
          name: "WebMCP adoption among the most-visited websites",
          description: `Weekly browser scan of which of the ${s.audited} most-visited sites register WebMCP tools, with each tool's readOnlyHint and consequentialHint.`,
          url: `${SITE}/webmcp/`,
          dateModified: WEBMCP.generatedAt,
          distribution: { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${SITE}/data/webmcp.json` },
          creator: { "@type": "Organization", name: "Agentability", url: SITE },
        },
      }),
      "utf8"
    );
    console.log(`WebMCP page: ${withTools.length} of ${loaded.length} loaded sites register ${allTools.length} tools`);
  }

  // ---------- NLWeb: which audited sites serve Microsoft's NLWeb protocol ----------
  // Checked in every Index audit by scripts/lib/evaluate-site.ts (detectNlweb); reported, never scored.
  // Rendered only once a run has checked it, so the page never shows a count nobody measured.
  if (summary && s && summary.leaderboard.some((r) => r.nlweb !== undefined)) {
    const withNlweb = summary.leaderboard.filter((r) => r.nlweb);
    const checkedCount = summary.leaderboard.filter((r) => r.nlweb !== undefined).length;
    const wix = withNlweb.filter((r) => (r.nlwebEndpoint ?? "").includes("/_api/nlweb/"));
    const withSchemamap = withNlweb.filter((r) => r.nlwebSchemamaps?.length);
    const nlTable = withNlweb.length
      ? `<table>
<thead><tr><th class="num">#</th><th>Site</th><th>Endpoint</th><th>Tools</th><th>Schema Map (robots.txt)</th></tr></thead>
<tbody>
${withNlweb
  .map(
    (r) => `<tr>
  <td class="num">${r.rank}</td>
  <td><a href="/ai-index/site/${esc(r.domain)}/">${esc(r.domain)}</a></td>
  <td>${r.nlwebEndpoint ? `<code>${esc(r.nlwebEndpoint)}</code>` : "&mdash;"}</td>
  <td>${(r.nlwebTools ?? []).map((t) => `<code>${esc(t)}</code>`).join(", ") || "&mdash;"}</td>
  <td>${(r.nlwebSchemamaps ?? []).map((u) => `<code>${esc(u)}</code>`).join(", ") || "&mdash;"}</td>
</tr>`
  )
  .join("\n")}
</tbody></table>`
      : `<p class="lede"><b>None of the ${checkedCount} sites serves NLWeb where an agent can find it.</b> Not one of the web&rsquo;s
most-visited sites answers at either address NLWeb uses. So far, the protocol has reached smaller sites through platforms such as
Wix rather than the big names.</p>`;
    await fsp.mkdir(path.join(OUT, "nlweb"), { recursive: true });
    await fsp.writeFile(
      path.join(OUT, "nlweb/index.html"),
      shell({
        title: `NLWeb Adoption: ${withNlweb.length} of the ${checkedCount} Most-Visited Sites`,
        // At most 160 characters: Bing Webmaster Tools flags longer meta descriptions as an error.
        description: `Which of the ${checkedCount} most-visited sites serve NLWeb, Microsoft's protocol for AI agents, checked weekly: ${withNlweb.length} found. Check your own site free.`,
        canonicalPath: "/nlweb/",
        body: `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · NLWeb · checked ${generated}</p>
<h1>Which of the most-visited sites serve NLWeb?</h1>
<p class="lede"><a href="https://github.com/nlweb-ai/NLWeb" rel="nofollow noopener">NLWeb</a> is Microsoft&rsquo;s open protocol for asking a
website questions in plain language. A site that runs it answers at <code>/ask</code>, and also works as an MCP server at <code>/mcp</code>,
so AI assistants and agents can query its content directly instead of scraping pages. Wix lets its sites switch it on from the dashboard.
Every week, as part of the <a href="/ai-index/">AI-Readiness Index</a>, we check each of the ${checkedCount} sites for it.</p>

<div class="meter2">
  <div><b>${withNlweb.length}</b><span>serve NLWeb</span></div>
  <div><b>${checkedCount}</b><span>sites checked</span></div>
  <div><b>${wix.length}</b><span>through Wix</span></div>
  <div><b>${withSchemamap.length}</b><span>advertise a Schema Map</span></div>
</div>

${nlTable}

<h2>How we check, without spending a site&rsquo;s money</h2>
<p class="lede">NLWeb&rsquo;s <code>/ask</code> runs a search and can call a large language model, which the site pays for, so we never ask it a
question. We send two MCP <code>tools/list</code> requests, which NLWeb answers from a fixed list: one to <code>/_api/nlweb/mcp</code>, where Wix
serves it, and one to <code>/mcp</code>, where Microsoft&rsquo;s reference server does. A site counts only if the answer is MCP JSON naming
NLWeb&rsquo;s tools: <code>ask</code> on the Wix path, or at <code>/mcp</code> <code>ask</code> together with the specification&rsquo;s
<code>await</code> or the reference server&rsquo;s <code>list_sites</code> or <code>who</code>. A site that returns a web page for every address,
or the general <code>/_api/mcp</code> that every Wix site has, does not count. We also read the site&rsquo;s robots.txt, which every audit
fetches anyway, for the <code>schemamap:</code> lines the specification uses to advertise a site&rsquo;s structured-data feeds, and count one only if the
file it points to really is a Schema Map: a line pointing at an ordinary sitemap declares the intent but not the feed. The rules
follow the <a href="https://github.com/nlweb-ai/website/blob/main/NLWEBSPEC.md" rel="nofollow noopener">NLWeb specification (v0.55)</a> and
Microsoft&rsquo;s reference code.</p>
<p class="lede"><b>What this misses.</b> NLWeb on a separate host, such as <code>ask.example.com</code>, or an endpoint that needs a key,
can&rsquo;t be found from outside: NLWeb has no standard way to announce itself. So these numbers are a floor. NLWeb is reported here, not
scored, so it never changes a site&rsquo;s score. The data is in the <a href="/data/summary.json">Index summary</a> (<code>nlweb</code>,
<code>nlwebEndpoint</code>).</p>

<h2>Check your own site</h2>
<p class="lede">The free <a href="/#check">instant check</a> runs the same NLWeb test, along with the nine checks AI agents rely on. On Wix,
NLWeb is under <b>SEO &amp; GEO &rarr; Tools and settings &rarr; Connect to NLWeb</b>. See also <a href="/webmcp/">which sites use WebMCP</a>,
its in-browser counterpart.</p>`,
        jsonLd: {
          "@context": "https://schema.org",
          "@type": "Dataset",
          name: "NLWeb adoption among the most-visited websites",
          description: `Weekly check of which of the ${checkedCount} most-visited sites serve NLWeb, with the endpoint and tools found.`,
          url: `${SITE}/nlweb/`,
          dateModified: summary.generatedAt,
          distribution: { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${SITE}/data/summary.json` },
          creator: { "@type": "Organization", name: "Agentability", url: SITE },
        },
      }),
      "utf8"
    );
    console.log(`NLWeb page: ${withNlweb.length} of ${checkedCount} sites serve NLWeb`);
  }

  // ---------- Methodology ----------
  const methodologyBody = `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · Methodology</p>
<h1>How scoring works</h1>
<p class="lede">Nine checks — six scored out of 100, three bonuses — all against public surfaces, all reproducible
with plain HTTP requests. No invented standards: every check is traceable to a convention that real AI systems use in
2026. Two signals are reported but not scored: <a href="/webmcp/">WebMCP</a>, which needs a real browser to see and is measured
in Chrome once a week, and <a href="/nlweb/">NLWeb</a>, which every audit and every instant check asks for with two MCP
<code>tools/list</code> requests, never a real question.</p>

<h2>Which sites are audited, and why those</h2>
<p class="lede">The panel is derived, not hand-picked. Every rebuild takes the current
<a href="https://tranco-list.eu/" rel="nofollow noopener">Tranco</a> top 5,000 — a daily, citable ranking built from
five independent sources — and keeps only the domains that also appear in Google's
<a href="https://developer.chrome.com/docs/crux" rel="nofollow noopener">Chrome UX Report</a> top bucket, which measures
real visits by real Chrome users and comes to 8,234 domains as used here. Two independent rankings have to agree before a site is in &mdash; which only ever removes, never adds, and 3,366 Tranco entries were dropped that way. The cost is a Chrome-shaped panel: CrUX measures Chrome users, so a site that is large in a Safari-heavy market, or behind the Great Firewall, can be in Tranco&rsquo;s top 5,000 and still absent here. Every domain the build discards is now listed by name and reason in <code>panel-drops.tsv</code>, so the bucket can be checked rather than trusted. The exact size of every input is recorded in <code>/data/panel-source.json</code> — don't take the round
numbers in this paragraph for the ones that ran.</p>
<p class="lede">Two things are then removed. <b>Infrastructure</b>: CDNs, DNS, ad servers, API hosts and login walls —
nobody is ever sent to <code>gtld-servers.net</code> to find a price, so scoring it tells you nothing.
<b>Pornography, piracy and gambling</b>: neither ranking carries a category, and Google publishes none, so each
domain is classified once by a model and the verdict is cached and published alongside the data. Hand corrections to
those verdicts live in a separate file with a reason each, so <code>classification.json</code> stays the model's own
output and nothing is quietly edited into it. You can check every call we
made in <code>/data/classification.json</code>, and the exact source list is recorded in
<code>/data/panel-source.json</code> with the Tranco list ID, so anyone can rebuild the identical panel. That file
records the last derivation, with its date — it is not re-stamped when a domain is withdrawn afterwards, so its
<code>panelSize</code> runs ahead of the number of sites actually listed here.</p>
<p class="lede">This replaced a hand-typed list of 113 sites that was mostly AI startups — which could not honestly
answer the question this site asks, because it was not the web people actually use.</p>
<table>
<thead><tr><th>Check</th><th>What &amp; why</th><th class="num">Points</th></tr></thead>
<tbody>
<tr><td><span class="chip">A1</span></td><td><b>llms.txt</b> — the llmstxt.org convention: a curated, plain-text entry point for AI readers. Substantive file with links required.</td><td class="num">15</td></tr>
<tr><td><span class="chip">A2</span></td><td><b>AI-crawler policy</b> — robots.txt rules for five crawlers (GPTBot, ClaudeBot, PerplexityBot, Google-Extended, CCBot) and three fetchers that run when a person asks an assistant something (Claude-User, ChatGPT-User, Perplexity-User). Open access scores full points; blocking at least two-thirds of them scores zero and is labeled “closed by policy”. That is the site&rsquo;s stated policy, not enforcement: robots.txt is a request, and some person-triggered fetchers say they do not honour it. Whether a site actually keeps a plain fetch out is A3, and that is the headline: it is what an agent meets. The two are shown side by side and never added together, because a robots.txt refusal is a choice and a wall is often a default the site never chose, and because the sites that do one are rarely the sites that do the other. One limit on the policy side: ${s ? s.pctRobotsUnknown : 0}% of these sites serve a robots.txt that cannot be read &mdash; an error, or the same bot challenge as the homepage &mdash; so their policy is unknown and the robots.txt figures are a floor, not a total. The comparison between policy and walls only counts sites whose robots.txt was actually read.</td><td class="num">15</td></tr>
<tr><td><span class="chip">A3</span></td><td><b>Content readable without a browser</b> — a plain fetch of the homepage must yield real text, not a JavaScript wall or a bot challenge. Agents don't run your SPA.</td><td class="num">25</td></tr>
<tr><td><span class="chip">A4</span></td><td><b>Structured data</b> — valid schema.org JSON-LD so machines learn what the entity is.</td><td class="num">15</td></tr>
<tr><td><span class="chip">A5</span></td><td><b>Sitemap</b> — advertised in robots.txt or served at /sitemap.xml.</td><td class="num">10</td></tr>
<tr><td><span class="chip">A6</span></td><td><b>Everyday agent tasks</b> — pricing, support, docs, and legal reachable from the homepage; the links an assistant needs for the questions people actually ask.</td><td class="num">20</td></tr>
<tr><td><span class="chip">B1</span></td><td><b>MCP server</b> — a server card at <code>/.well-known/mcp/server-card.json</code> or <code>/.well-known/mcp.json</code>, or a dedicated <code>mcp.</code> host named in llms.txt and confirmed live. An auth wall counts as present; a 404 does not. Bonus.</td><td class="num">+5</td></tr>
<tr><td><span class="chip">B2</span></td><td><b>OpenAPI</b> document published — bonus; only relevant where an API exists.</td><td class="num">+5</td></tr>
<tr><td><span class="chip">B3</span></td><td><b>UCP commerce profile</b> at <code>/.well-known/ucp</code> — the Universal Commerce Protocol, which tells an agent what it can buy and how to pay. Bonus.</td><td class="num">+5</td></tr>
</tbody>
</table>
<h2>What the checks share</h2>
<p class="lede">A3 and A6 are not independent. A homepage that sends no readable HTML fails A3, and then fails A6
because there are no links in it to follow — one defect, 45 of the 100 points. That is deliberate: the rubric models
what an agent actually gets, not a set of separate tests, and an agent really is stopped twice. But it means the gap
between a bot-walled site and an open one is wider than the number of distinct things wrong with it, so read a low
score as "an agent gets nothing here", not as a count of defects. 179 reports, 15% of the Index, are in this position.</p>
<h2>Grades</h2>
<p class="lede">A ≥ 85 · B ≥ 70 · C ≥ 55 · D ≥ 40 · F &lt; 40. Sites whose robots.txt blocks essentially all AI crawlers
are labeled <b>“Closed by policy”</b> instead of graded — refusing agents is a legitimate choice, and we report it as
one rather than pretending it's a defect.</p>
<h2>How wrong are these numbers</h2>
<p class="lede">Every rule here is a guess about someone else's site, so each one has a measured error rate rather
than an assurance. The samples are drawn with a fixed seed, so anyone can redraw the identical sample and re-judge it;
the full record, with each interval and what it does not cover, is at <code>/data/validation.json</code>, and the
raw inputs behind every figure &mdash; the full census, the wall cross-check, each probe run &mdash; are committed in
<a href="https://github.com/khalidsaidi/agentability/tree/main/data/index/evidence">data/index/evidence/</a>.
Where a rule could be wrong in two directions, both were measured: the filter was checked for what it removed and for
what it kept, and A6 for links credited that an agent cannot use and real pages missed.</p>
<table>
<thead><tr><th>Rule</th><th>Measured</th><th>What the bound does not cover</th></tr></thead>
<tbody>
<tr><td><b>A6</b> everyday tasks</td><td>0 errors in 56 decisions on a held-out sample, 95% CI 0–6.4%</td><td>Measured after two fixes; the same rule scored 10% (CI 4.0–23.1) before them. Readable sites only — where a homepage serves no HTML, A6 scores zero and the report says so rather than claiming the pages are missing.</td></tr>
<tr><td><b>Content filter</b>, removed side</td><td>2 of 53 removed wrongly, 3.8%, 95% CI 0.5–13.0% (exact)</td><td>A census of every withdrawn domain, not a sample, re-read with full page text: an AI character-chat platform excluded as porn, and a broadcast-listings site excluded as piracy. An earlier census of a different 53, read from titles alone, found four others. Both sets are corrected in the overrides file, so the shipped filter removes none of the six today.</td></tr>
<tr><td><b>Content filter</b>, kept side</td><td>0 of 65 kept wrongly, 95% CI 0–5.6%, from a fresh draw on the panel as it stands after today's nine reinstatements; the previous panel gave 1 of 189 across three draws, 0.5%, 95% CI 0.1–2.9%. Every drawn domain judged by a person, across nine surfaces, from a plain fetch to date-windowed archive captures of individual sub-paths. All 189 were judged from prose a person read: 153 from the live site, and 36 that wall every automated client from their most recent archived capture that renders. Nothing rests on structural inference and nothing is counted against us by assumption. All 36 were then re-opened in a real browser as a control: 32 rendered, all 32 agreed with their capture and 16 matched its title exactly (0 of 32, 95% CI 0&ndash;10.7%); two more were corroborated live by their own robots.txt or sitemap. If you decline archived captures as evidence altogether, the same method over what remains gives 1 of 187 &mdash; 0.5%, 95% CI 0.1&ndash;3.0% &mdash; with <code>cricbuzz.com</code> and <code>traveloka.com</code> declared unjudged rather than counted as errors nobody observed.</td><td>The census found what the automated scan could not: <code>netkeiba.com</code>, Japan&rsquo;s largest horse-racing odds and tips service, cleared because nothing on it is written in English. Both it and an earlier lottery site are now excluded, and the scan has learned six more scripts. A title and a description are not a whole site, so this bounds what a site says on its own front door.</td></tr>
<tr><td><b>Wall detection</b> (A3)</td><td>1 of 25 recorded walls was open when re-fetched; 1 of 25 recorded open homepages was walled</td><td>A seeded sample of 50 from the 2026-11-02 run, re-fetched live the same day: <code>evidence/walls-sample-2026-11-02.tsv</code>. Walls come and go, so some of this is the site changing rather than the rule. 95% CI 0.7–19.5% on each side.</td></tr>
<tr><td><b>Platform detection</b></td><td>0 of 3 wrong labels, 0 of 14 missed</td><td>Samples that small bound almost nothing: CI 0–56.2% and 0–21.5%.</td></tr>
<tr><td><b>Shop membership</b></td><td>6 of 40 wrong, 15%, 95% CI 7.1–29.1% — and 4 of 40 missed, 10%, 95% CI 4.0–23.1%</td><td>Both directions, 40 drawn from each side. The wrong ones were reference and social sites that sell a subscription &mdash; a flight tracker, a tabs site, a photo community &mdash; and two classifieds marketplaces that were missed while two identical ones were included. All eleven are corrected in <code>commerce-overrides.json</code> with a reason each.</td></tr>
</tbody>
</table>
<h2>The Agent Field Test</h2>
<p class="lede">The daily <a href="/fieldtest/">Field Test</a> is the empirical companion to the Index: instead of
checking plumbing, it watches a real agent try real errands. The rules:</p>
<table>
<tbody>
<tr><td><b>Autonomous end to end</b></td><td>An AI producer invents each episode's tasks (grounded in the audited panel, avoiding past topics); a separate agent attempts them. No human writes, selects, or edits an episode.</td></tr>
<tr><td><b>Read-only, by construction</b></td><td>The agent's only tool is a plain HTTP GET. It cannot run JavaScript, log in, submit forms, create accounts, or buy anything.</td></tr>
<tr><td><b>Hard limits</b></td><td>At most 14 page visits per task, a fixed token budget per episode, and the model is named on every page. (We pay for the API calls for fun.)</td></tr>
<tr><td><b>Verbatim or nothing</b></td><td>Transcripts are published exactly as they happened — no retries, no cherry-picking, failures included. The raw JSON is open data.</td></tr>
<tr><td><b>Honest reporting</b></td><td>The agent is instructed never to invent facts it didn't read on a page, and to report failure plainly. "Gave up honestly" is a first-class outcome.</td></tr>
</tbody>
</table>
<h2>Reproducibility</h2>
<p class="lede">The evaluator is ~300 lines of dependency-free TypeScript in the
<a href="https://github.com/khalidsaidi/agentability">open repo</a>, runs weekly in public GitHub Actions, and commits
raw results to the repository. The field-test agent and producer are in the same repo. Disagree with a check or a
transcript? Open an issue — everything is versioned in public.</p>`;
  await fsp.mkdir(path.join(OUT, "methodology"), { recursive: true });
  await fsp.writeFile(
    path.join(OUT, "methodology/index.html"),
    shell({
      title: "Methodology — Agentability",
      description: "How the AI-Readiness Index scores sites: nine reproducible checks against real 2026 conventions.",
      canonicalPath: "/methodology/",
      body: methodologyBody,
    }),
    "utf8"
  );

  // ---------- The Agent Field Test ----------
  await fsp.mkdir(path.join(OUT, "fieldtest"), { recursive: true });
  // Grouped by month: at a daily cadence a flat table is 365 rows a year, but every
  // episode must keep an internal link or the older ones become orphan pages.
  const byMonth = new Map<string, Episode[]>();
  for (const ep of episodes) {
    const key = ep.date.slice(0, 7);
    byMonth.set(key, [...(byMonth.get(key) ?? []), ep]);
  }
  const monthName = (key: string) =>
    new Date(`${key}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const archiveRows = [...byMonth.entries()]
    .map(
      ([key, eps]) => `<h3 class="archive-month">${monthName(key)} <span>${eps.length} episode${eps.length === 1 ? "" : "s"}</span></h3>
<table>
<thead><tr><th>Episode</th><th class="num">Finished</th><th class="num">Bot walls</th><th class="num">Pages read</th><th class="num">Sites</th></tr></thead>
<tbody>${eps
        .map(
          (ep) => `<tr>
  <td><a href="/fieldtest/${esc(ep.date)}/">${prettyDate(ep.date)}</a></td>
  <td class="num">${ep.stats.completed}/${ep.stats.tasks}</td>
  <td class="num">${ep.stats.wallsHit}</td>
  <td class="num">${ep.stats.pageVisits}</td>
  <td class="num">${ep.stats.domainsVisited}</td>
</tr>`
        )
        .join("\n")}</tbody></table>`
    )
    .join("\n");

  await fsp.writeFile(
    path.join(OUT, "fieldtest/index.html"),
    shell({
      title: "The Agent Field Test — episodes",
      description:
        "A daily show: an AI producer turns trending searches into web errands, a real AI agent attempts them, and every transcript is published verbatim.",
      canonicalPath: "/fieldtest/",
      body: `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · The Agent Field Test</p>
<h1>The Agent Field Test</h1>
<p class="lede">The web's newest users are AI agents — so every day we make one run real errands: find the true
price, cancel the thing, reach a human, pick a product. Read-only access, hard step limits, transcripts published
verbatim. The producer inventing the tasks is an AI too: no human touches an episode from cron to publish.</p>
${notificationControls(["fieldtest"])}
${episodes.length ? archiveRows : `<p class="lede">First episode is in production — the daily run publishes it here automatically.</p>`}
<div class="cta"><b>Want your site in an episode?</b> Everyday tasks on real brands are invented daily by the producer
from <a href="/ai-index/">the audited panel</a>. <a href="https://github.com/khalidsaidi/agentability/issues/new?title=Audit%20request:%20yourdomain.com&labels=audit-request">Get on the panel</a>.</div>
<h2>Questions people ask</h2>
${FIELD_FAQ.map((f) => `<h3 style="font-size:.98rem;margin:18px 0 4px">${esc(f.q)}</h3><p class="lede" style="font-size:.92rem">${f.a}</p>`).join("\n")}`,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: FIELD_FAQ.map((f) => ({
          "@type": "Question",
          name: f.q,
          acceptedAnswer: { "@type": "Answer", text: f.a.replace(/<[^>]+>/g, "") },
        })),
      },
    }),
    "utf8"
  );

  for (const ep of episodes) {
    const dir = path.join(OUT, "fieldtest", ep.date);
    await fsp.mkdir(dir, { recursive: true });
    const chosen = ep.runs.filter((r) => r.chosenSite);
    await fsp.writeFile(
      path.join(dir, "index.html"),
      shell({
        title: `Agent Field Test — ${prettyDate(ep.date)}`,
        description: fitDescription(
          `Episode of ${prettyDate(ep.date)}: ${ep.stats.completed}/${ep.stats.tasks} tasks completed, ${ep.stats.wallsHit} bot walls, ${ep.stats.pageVisits} pages read.`,
          "Full verbatim transcripts.",
          chosen.length > 0 && `The agent picked ${chosen.slice(0, 2).map((r) => r.chosenSite).join(" and ")}.`
        ),
        canonicalPath: `/fieldtest/${ep.date}/`,
        body: `
<p class="eyebrow"><a href="/fieldtest/" style="text-decoration:none;color:inherit">← All episodes</a> · ${prettyDate(ep.date)} · agent: ${esc(ep.model)}</p>
<h1>Episode of ${prettyDate(ep.date)}</h1>
<p class="lede">${ep.stats.tasks} errands, ${ep.producedBy === "seed" ? "from the standing task list (the AI producer was offline that day)" : `invented by the AI producer (${esc(ep.producerModel ?? LEGACY_PRODUCER_MODEL)})`} and attempted by ${esc(ep.model)} with read-only
web access. Each block below is named for the site it ran against, and coloured by how it ended.</p>
<div class="board">
  <div>
    <div class="score">${ep.stats.completed}<i>/${ep.stats.tasks}</i></div>
    <span class="caption">finished</span>
  </div>
  <p class="runline"><b>${ep.stats.wallsHit}</b> bot walls · <b>${ep.stats.pageVisits}</b> pages read · <b>${ep.stats.domainsVisited}</b> sites visited · we pay for these API calls, for fun</p>
</div>
<div class="stripwrap">${resultStrip(ep, "")}</div>
<div class="hero-actions">
  ${shareBtn(`${SITE}/fieldtest/${ep.date}/`, `An AI agent was given ${ep.stats.tasks} everyday web errands and finished ${ep.stats.completed}. Every transcript published verbatim.`)}
  <a class="hero-alt" href="/">What is this?</a>
</div>
${ep.runs.map(taskCard).join("\n")}
<div class="cta">Every transcript above is verbatim — no retries, no editing, no cherry-picking. Method, limits, and
rules: <a href="/methodology/">methodology</a>. Raw episode JSON: <a href="/data/fieldtest/${esc(ep.date)}.json">open data</a>.</div>`,
        jsonLd: {
          "@context": "https://schema.org",
          "@type": "Article",
          headline: `The Agent Field Test — episode of ${prettyDate(ep.date)}`,
          datePublished: ep.generatedAt,
          author: { "@type": "Organization", name: "Agentability", url: SITE },
          description: `A real AI agent attempted ${ep.stats.tasks} real web errands; ${ep.stats.completed} completed, ${ep.stats.wallsHit} bot walls. Verbatim transcripts.`,
        },
      }),
      "utf8"
    );
  }

  // ---------- Docs / Support / Privacy (the task pages we grade everyone else on) ----------
  const docsBody = `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · Data docs</p>
<h1>Using the open data</h1>
<p class="lede">Everything the Index publishes is available as plain JSON with CORS enabled — no key, no signup,
no rate-limit games. Cite it, chart it, build on it.</p>
<table>
<thead><tr><th>Endpoint</th><th>What it returns</th></tr></thead>
<tbody>
<tr><td><code>/data/summary.json</code></td><td>The latest run: aggregate stats (average score, llms.txt adoption, blocking and closed percentages, paradox count) plus the full ranked leaderboard with score, grade, posture, and signal flags per domain.</td></tr>
<tr><td><code>/data/history/{YYYY-MM-DD}.json</code></td><td>One snapshot per weekly run — the adoption time series. Week zero is 2026-08-27.</td></tr>
<tr><td><code>/data/classification.json</code></td><td>One verdict per domain — ok, porn, piracy or gambling — exactly as the classifier returned it. What the panel filter acted on.</td></tr>
<tr><td><code>/data/classification-overrides.json</code></td><td>The hand corrections to those verdicts, with a reason for each, kept separate so the file above stays the model's own output.</td></tr>
<tr><td><code>/data/validation.json</code></td><td>The measured error rate of each rule, with its sample size, seed, confidence interval and the limits of what it bounds.</td></tr>
<tr><td><code>/data/panel-source.json</code></td><td>The exact inputs the panel was derived from, including the Tranco list ID, so the identical panel can be rebuilt.</td></tr>
</tbody>
</table>
<p class="lede">Raw per-site check results live in the repository under
<a href="https://github.com/khalidsaidi/agentability/tree/main/data/index/results">data/index/results/</a>, one JSON
file per domain, refreshed by the same public CI run. <code>robotsReadable: false</code> means the robots.txt could not be read, so that site's <code>robots</code> values are not a stated policy. The evaluator itself is
<a href="https://github.com/khalidsaidi/agentability/blob/main/scripts/lib/evaluate-site.ts">one dependency-free
TypeScript file</a> — reproduce any number on this site with plain HTTP requests.</p>
<p class="lede">Attribution: link to <a href="/ai-index/">the Index</a> or the per-site report you're citing.</p>`;
  const supportBody = `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · Support</p>
<h1>Free AI SEO audit: can AI agents read your site?</h1>
<p class="lede">Type any website and see, in a few seconds, how an AI agent finds it: the same nine checks the
<a href="/ai-index/">Index</a> runs on the web&rsquo;s most-visited sites. Free, and you don&rsquo;t need an account.</p>
<form class="chk-form" data-sitecheck="checkout" data-source="support">
  <input type="text" name="domain" placeholder="yoursite.com" autocomplete="off" spellcheck="false" aria-label="Website to check" required>
  <button type="submit">Check it now</button>
</form>
<div id="checkout" class="chk-out" aria-live="polite" hidden></div>
<script src="${CHECK_JS_SRC}" defer></script>
<h2 id="use-in-your-ai">Use it inside your AI assistant</h2>
<p class="lede">Agentability is also an MCP server, so Claude, ChatGPT, Cursor and other AI tools can check sites for you
directly. It is listed in <a href="https://chatgpt.com/plugins/plugin_asdk_app_6b0b1dfc73e48191ba8bbe65836b719f">ChatGPT&rsquo;s plugin directory</a> and <a href="https://claude.ai/directory/connectors/agentability">Claude&rsquo;s connector directory</a>, and has offered an MCP server since January 2026. The server is <code>https://agentability.org/mcp</code>; it needs no
account or key, and it gives your assistant three tools: <b>check_site</b> (a live check),
<b>lookup_index</b> (a site's score in the weekly Index) and <b>get_findings</b> (the headline numbers).</p>
<ul class="lede">
<li><b>Claude Code:</b> <code>claude mcp add --transport http agentability https://agentability.org/mcp</code></li>
<li><b>Claude (web and desktop):</b> <a href="https://claude.ai/directory/connectors/agentability">add the Agentability connector</a> from Claude&rsquo;s connector directory.</li>
<li><b>ChatGPT:</b> <a href="https://chatgpt.com/plugins/plugin_asdk_app_6b0b1dfc73e48191ba8bbe65836b719f">install the Agentability plugin</a> from ChatGPT&rsquo;s plugin directory, then type <code>@Agentability</code> in a chat.</li>
<li><b>Cursor:</b> <a href="cursor://anysphere.cursor-deeplink/mcp/install?name=agentability&config=eyJ1cmwiOiJodHRwczovL2FnZW50YWJpbGl0eS5vcmcvbWNwIn0=">add to Cursor</a>. <b>VS Code:</b> <a href="vscode:mcp/install?%7B%22name%22%3A%22agentability%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A//agentability.org/mcp%22%7D">add to VS Code</a>.</li>
<li><b>Anything else:</b> <code>{"mcpServers": {"agentability": {"url": "https://agentability.org/mcp"}}}</code></li>
</ul>
<p class="lede">Then ask it something like &ldquo;check whether AI agents can use example.com and tell me what to fix.&rdquo;
Coding assistants can also use the <a href="https://github.com/khalidsaidi/agentability/blob/main/skills/agentability/SKILL.md">Agentability skill</a>,
and there is an <a href="/openapi.json">OpenAPI description</a> for plain HTTP.</p>
<p class="lede"><b>Contact us</b> through a <a href="https://github.com/khalidsaidi/agentability/issues">GitHub issue</a>:
questions, corrections and audit requests all go there, in public, and a person answers.</p>
<p class="lede">The instant check isn&rsquo;t saved or published. If you want the site on the Index, with a public report
page that is re-checked every week, ask below. You can also dispute a score or have it re-run after a fix.</p>
<p class="lede"><b>Request an audit</b> — open an
<a href="https://github.com/khalidsaidi/agentability/issues/new?title=Audit%20request:%20yourdomain.com&amp;labels=audit-request">audit
request issue</a> and we add your domain to <code>data/index/submitted.txt</code>, which the weekly run merges &mdash; so it joins the next one. You can also PR the line yourself into either that file or <code>data/index/domains.txt</code> and skip the wait on us. Submissions go through the same porn, piracy and gambling filter as everything else; a submission buys an audit, not a place past the rules.</p>
<p class="lede"><b>Deployed a fix?</b> Scores refresh automatically every Monday. If you've shipped fixes and want the
number updated sooner, say so in an issue and we'll trigger a re-run.</p>
<p class="lede"><b>Dispute a check</b> — every check is reproducible from
<a href="/methodology/">the methodology</a> and the open evaluator source. If you think a result is wrong, open an
issue with the domain and the check ID; the rubric is versioned in public and we correct real errors in the next run.</p>
<p class="lede"><b>Anything else</b> — <a href="https://github.com/khalidsaidi/agentability/issues">GitHub issues</a>
is the front door; there is no ticket system because there is no company, just an open observatory.</p>`;
  const privacyBody = `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · Privacy</p>
<h1>Privacy policy</h1>
<p class="meta">Last updated December 15, 2026</p>
<p class="lede">Khalid Saidi operates Agentability, an open-source project available on the web<span data-hide-in-ios-app>, on Android</span> and on iOS. For privacy questions or deletion requests, email <a href="mailto:khalidsaidi66@gmail.com">khalidsaidi66@gmail.com</a>. You can also open a <a href="https://github.com/khalidsaidi/agentability/issues">GitHub issue</a> for public project questions.</p>
<h2>Browsing and checks</h2>
<p class="lede">Agentability has no sign-in, accounts or ads. Google Firebase Hosting serves public pages over HTTPS and receives technical request information such as your network address. Google Fonts receives technical request information when it supplies the site&rsquo;s fonts. Your device can keep up to 40 pages you opened for offline reading. You can remove them by clearing this site&rsquo;s data in the browser.</p>
<p class="lede">If you request an instant check from the site, API, CLI or MCP server, our Google Cloud Functions fetch public pages for the domain you entered. Cloud Firestore keeps the domain and its result so later requests can reuse it, and stores request counts keyed to a daily hash of your network address to limit abuse. Those records expire after two days and Firestore then deletes them. Google Cloud keeps operational request and error logs for 30 days. Instant checks do not add domains to the public Index. To request an Index correction or removal, <a href="https://github.com/khalidsaidi/agentability/issues">open an issue</a>.</p>
<h2>Analytics</h2>
<p class="lede">Analytics is on by default, and you can turn it off in <a href="/settings/">Settings</a>. Google Analytics uses first-party cookies and receives device or browser information, approximate location, page views and interactions, such as opening a transcript or using the Index search. Agentability uses this to understand how people use the service. Advertising personalisation is disabled. You can turn analytics off in Settings, which stops future reports and removes its cookies from this browser. Google Analytics retains event data for 14 months and resets the 14-month user data retention period after new activity. Aggregated reports follow Google&rsquo;s separate retention rules.</p>
<p class="lede"><b>Visit counter.</b> Separately, every page tells our own Google Cloud Function which page was opened and which website
linked to it, if any. We keep only daily totals per page and per referring website, with no cookies, no network address, no device
details and no identifier, so nothing in it can be traced to you.</p>
<h2>Notifications</h2>
<p class="lede">When you enable a notification topic, Cloud Firestore keeps the browser push endpoint, encryption keys for delivering messages, a hashed subscription-management token, and your chosen topics. Your browser&rsquo;s push service, such as Google Firebase Cloud Messaging, transfers updates to your device. Notifications continue until you turn the topics off or your endpoint expires. Turning all topics off in <a href="/settings/">Settings</a> removes the subscription from our database. We also remove endpoints confirmed expired by the push service.</p>
<p class="lede">In the iOS app, enabling a topic stores the Apple Push Notification service device token for your device in place of a browser endpoint, with the same hashed management token and topics. Apple delivers the updates to your device. Turning all topics off in the app&rsquo;s Settings deletes the device token from our database, and we also delete tokens Apple reports as no longer registered.</p>
<h2 id="delete-data">Request data deletion</h2>
<p class="lede">To ask us to remove data we can identify, email <a href="mailto:khalidsaidi66@gmail.com">khalidsaidi66@gmail.com</a> with the type of data, such as analytics or notification preferences, and when you used the service. We may ask for information to locate the record. You can remove a notification subscription yourself by turning off all topics in <a href="/settings/">Settings</a>. Agentability does not maintain account records.</p>
<h2>Children</h2>
<p class="lede">This site and app are intended for a general audience interested in web technology and are not directed to children under 13. If you believe a child has provided information, contact the project to request removal.</p>`;
  const settingsBody = `
<h1>Settings</h1>
<h2>Notifications</h2>
<p class="lede">Choose which updates you want to receive on this device.</p>
${notificationControls(["fieldtest", "index"])}
<h2>Analytics</h2>
<p class="lede">Share usage statistics to help improve Agentability.</p>
<div class="app-settings"><button type="button" data-analytics aria-pressed="true" disabled>Analytics on</button></div>
<p class="lede"><a href="/privacy/">Privacy policy</a></p>`;
  const termsBody = `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · Terms</p>
<h1>Terms of use</h1>
<p class="lede">Agentability is a free, open-source project for ages 13 and older. These terms cover the website, <span data-hide-in-ios-app>Android app, </span>iOS app, the instant check, the API
(<code>/api/check</code>), the command-line tool (<code>npx agentability</code>) and the MCP server (<code>/mcp</code>).</p>
<p class="lede"><b>What you get.</b> Automated checks of public websites, the weekly AI-Readiness Index, and the daily Field
Test. Everything is provided as is, without warranty of any kind. Scores come from automated checks, can be wrong, and are
not a security, accessibility, legal or compliance assessment. The <a href="/methodology/">methodology</a> publishes how
often each check errs.</p>
<p class="lede"><b>Fair use.</b> Check sites you are curious about or responsible for. Don&rsquo;t use the checker to send
traffic at a site, to probe private networks, or to get around its limits (10 checks an hour per client, 1,000 a day
overall). We may block clients that do, and we may pause the checker at any time.</p>
<p class="lede"><b>Results and data.</b> Instant checks are not published. The Index, its reports and its data are public, and
the code is under the <a href="https://github.com/khalidsaidi/agentability/blob/main/LICENSE">Apache 2.0 license</a>. If you
think a score is wrong, or want a site added or removed, open a
<a href="https://github.com/khalidsaidi/agentability/issues">GitHub issue</a>.</p>
<p class="lede"><b>Privacy.</b> See the <a href="/privacy/">privacy page</a>. We may update these terms; the current version is
always on this page.</p>`;
  const smallPages: Array<{ dir: string; title: string; description: string; body: string }> = [
    { dir: "docs", title: "Data docs — Agentability", description: "How to use the AI-Readiness Index open data: JSON endpoints, history snapshots, and raw per-site results.", body: docsBody },
    // Same rule as the guides (913f3169): the title leads with the terms Trends
    // shows people search, ai seo and ai agents. "Agent readiness" measured 0x.
    // Not "no signup": a request is a GitHub issue, which takes an account.
    {
      dir: "support",
      title: "Free AI SEO Audit: Can AI Agents Read Your Site?",
      description:
        "Check any site free, in seconds: can AI agents read it? Nine checks, from llms.txt and AI crawler access to structured data, with an AI visibility score.",
      body: supportBody,
    },
    { dir: "terms", title: "Terms of use — Agentability", description: "Terms for Agentability's website, instant check, API, command-line tool and MCP server: free, as is, fair use, open data.", body: termsBody },
    { dir: "privacy", title: "Privacy — Agentability", description: "How Agentability handles site checks, optional analytics and notifications.", body: privacyBody },
    { dir: "settings", title: "Settings — Agentability", description: "Manage Agentability notifications and analytics on this device.", body: settingsBody },
  ];
  for (const p of smallPages) {
    await fsp.mkdir(path.join(OUT, p.dir), { recursive: true });
    await fsp.writeFile(
      path.join(OUT, `${p.dir}/index.html`),
      shell({ title: p.title, description: p.description, canonicalPath: `/${p.dir}/`, body: p.body }),
      "utf8"
    );
  }

  // ---------- Guides ----------
  const guideCtx: GuideContext = {
    audited: s?.audited ?? 0,
    averageScore: s?.averageScore ?? 0,
    pctLlmsTxt: s?.pctLlmsTxt ?? 0,
    pctBlockingSomeAI: s?.pctBlockingSomeAI ?? 0,
    pctClosed: s?.pctClosed ?? 0,
    pctWalled: s?.pctWalled ?? 0,
    latestEpisode: latest
      ? { date: latest.date, completed: latest.stats.completed, tasks: latest.stats.tasks, wallsHit: latest.stats.wallsHit, pageVisits: latest.stats.pageVisits }
      : null,
  };
  await fsp.mkdir(path.join(OUT, "guides"), { recursive: true });
  await fsp.writeFile(
    path.join(OUT, "guides/index.html"),
    shell({
      title: "Guides — making a website work for AI agents",
      description: "Practical guides built on the checks the AI-Readiness Index runs: the AI readiness checklist, llms.txt and OpenAPI, AI SEO vs GEO, and more.",
      canonicalPath: "/guides/",
      body: `
<p class="eyebrow"><a href="/" style="text-decoration:none;color:inherit">Agentability</a> · Guides</p>
<h1>Make your site work for AI agents</h1>
<p class="lede">Three guides, built on the same nine checks the <a href="/ai-index/">Index</a> scores ${s?.audited ?? "the panel's"} sites on every
week — and on what we watch a real agent run into every day on the <a href="/fieldtest/">Field Test</a>. Nothing invented,
nothing you can't test with curl.</p>
<div class="guides-list">${GUIDES.map((g) => `<a href="/guides/${g.slug}/"><span class="t">${esc(g.title)}</span><span class="d">${esc(g.description)}</span></a>`).join("")}</div>`,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        name: "Guides — making a website work for AI agents",
        url: `${SITE}/guides/`,
        hasPart: GUIDES.map((g) => ({ "@type": "TechArticle", name: g.title, url: `${SITE}/guides/${g.slug}/` })),
      },
    }),
    "utf8"
  );
  for (const g of GUIDES) {
    const dir = path.join(OUT, "guides", g.slug);
    await fsp.mkdir(dir, { recursive: true });
    const others = GUIDES.filter((o) => o.slug !== g.slug);
    await fsp.writeFile(
      path.join(dir, "index.html"),
      shell({
        title: g.title,
        description: g.description,
        canonicalPath: `/guides/${g.slug}/`,
        body: `
<p class="eyebrow"><a href="/guides/" style="text-decoration:none;color:inherit">← Guides</a> · updated ${prettyDate(g.updated)}</p>
<h1>${esc(g.title)}</h1>
<div class="guide">${g.body(guideCtx)}</div>
${g.body(guideCtx).includes("data-sitecheck") ? `<script src="${CHECK_JS_SRC}" defer></script>` : ""}
<p class="lede" style="margin-top:34px">Related: ${others.map((o) => `<a href="/guides/${o.slug}/">${esc(o.title)}</a>`).join(" · ")}</p>`,
        jsonLd: {
          "@context": "https://schema.org",
          "@type": "TechArticle",
          headline: g.title,
          description: g.description,
          url: `${SITE}/guides/${g.slug}/`,
          dateModified: g.updated,
          author: { "@type": "Organization", name: "Agentability", url: SITE },
          publisher: { "@type": "Organization", name: "Agentability", url: SITE },
          isPartOf: { "@type": "WebSite", name: "Agentability", url: SITE },
        },
      }),
      "utf8"
    );
  }

  // ---------- Machine surfaces (dogfood) ----------
  // The sitemap has to agree with the pages. A withdrawn domain still sits in
  // summary.json until the next index run rebuilds the panel, and listing a URL
  // in the sitemap while that URL says noindex are contradictory instructions —
  // so filter here too rather than waiting a week for the panel to catch up.
  const sitemapVerdicts = readVerdicts();
  const domains = summary
    ? summary.leaderboard
        .map((r) => r.domain)
        .filter((d) => !sitemapVerdicts[d] || sitemapVerdicts[d] === "ok")
    : [];
  await fsp.writeFile(
    path.join(OUT, "llms.txt"),
    [
      "# Agentability (agentability.org)",
      "",
      "Open-source observatory measuring AI-agent readiness of the web. Weekly",
      "audits of well-known sites against real 2026 conventions (llms.txt, AI",
      "crawler policy, parseable content, structured data, MCP, OpenAPI).",
      ...(summary ? ["", `Latest finding: ${summary.stats.pctWalled}% of the ${summary.stats.audited} most-visited sites block a plain AI agent at the door; ${summary.stats.pctClosed}% say no in robots.txt.`] : []),
      "",
      "## Key pages",
      `- The Agent Field Test (daily episodes, verbatim agent transcripts): ${SITE}/fieldtest/`,
      `- The AI-Readiness Index (full rankings): ${SITE}/ai-index/`,
      `- Methodology (checks and scoring): ${SITE}/methodology/`,
      `- Raw data (JSON): ${SITE}/data/summary.json`,
      `- Data docs (endpoints and attribution): ${SITE}/docs/`,
      `- AI shopping agents: which online shops they can read (agentic commerce, UCP): ${SITE}/shops/`,
      `- WebMCP adoption: which of the most-visited sites register WebMCP tools, measured weekly in Chrome: ${SITE}/webmcp/`,
      `- NLWeb adoption: which of the most-visited sites serve Microsoft's NLWeb protocol, checked weekly: ${SITE}/nlweb/`,
      `- Support (audit requests, disputes): ${SITE}/support/`,
      `- Instant check of any site: POST ${SITE}/api/check with JSON {"domain":"example.com"} (rate limited)`,
      `- MCP server (tools: check_site, lookup_index, get_findings): ${SITE}/mcp`,
      `- ChatGPT plugin: https://chatgpt.com/plugins/plugin_asdk_app_6b0b1dfc73e48191ba8bbe65836b719f`,
      `- Claude connector: https://claude.ai/directory/connectors/agentability`,
      `- OpenAPI description: ${SITE}/openapi.json`,
      `- Agent skill (how an AI agent should use Agentability): https://github.com/khalidsaidi/agentability/blob/main/skills/agentability/SKILL.md`,
      "",
      "## Guides",
      ...GUIDES.map((g) => `- ${g.title}: ${SITE}/guides/${g.slug}/`),
      "",
      "## Per-site reports",
      ...domains.slice(0, 40).map((d) => `- ${SITE}/ai-index/site/${d}/`),
    ].join("\n") + "\n",
    "utf8"
  );
  await fsp.writeFile(path.join(OUT, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`, "utf8");
  // IndexNow key file (workflows ping api.indexnow.org after each deploy).
  await fsp.writeFile(path.join(OUT, `${INDEXNOW_KEY}.txt`), INDEXNOW_KEY, "utf8");
  // Google Search Console ownership verification — must persist forever.
  await fsp.writeFile(
    path.join(OUT, "googlea3bb680f11452088.html"),
    "google-site-verification: googlea3bb680f11452088.html",
    "utf8"
  );
  // lastmod is what lets a crawler spend its budget on what changed: episodes and
  // index pages carry their own generation dates; evergreen pages carry the site's
  // last content edit.
  const day = (iso: string) => iso.slice(0, 10);
  const indexDate = summary ? day(summary.generatedAt) : SITE_CONTENT_UPDATED;
  const latestDate = latest ? day(latest.generatedAt) : indexDate;
  const newest = [indexDate, latestDate, SITE_CONTENT_UPDATED].sort().pop()!;
  const urls: Array<[string, string]> = [
    ["/", newest],
    ["/fieldtest/", latestDate],
    ...episodes.map((ep): [string, string] => [`/fieldtest/${ep.date}/`, day(ep.generatedAt)]),
    ["/ai-index/", indexDate],
    ["/guides/", GUIDES.map((g) => g.updated).sort().pop()!],
    ...GUIDES.map((g): [string, string] => [`/guides/${g.slug}/`, g.updated]),
    ["/methodology/", SITE_CONTENT_UPDATED],
    ["/docs/", SITE_CONTENT_UPDATED],
    ["/support/", SITE_CONTENT_UPDATED],
    ["/privacy/", SITE_CONTENT_UPDATED],
    ["/settings/", SITE_CONTENT_UPDATED],
    ["/terms/", SITE_CONTENT_UPDATED],
    ...(fs.existsSync(path.join(OUT, "shops/index.html")) ? [["/shops/", indexDate] as [string, string]] : []),
    ...(WEBMCP && fs.existsSync(path.join(OUT, "webmcp/index.html")) ? [["/webmcp/", WEBMCP.generatedAt.slice(0, 10)] as [string, string]] : []),
    ...(fs.existsSync(path.join(OUT, "nlweb/index.html")) ? [["/nlweb/", indexDate] as [string, string]] : []),
    ...domains.map((d): [string, string] => [`/ai-index/site/${d}/`, indexDate]),
  ];
  await fsp.writeFile(
    path.join(OUT, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.map(([u, m]) => `<url><loc>${SITE}${u}</loc><lastmod>${m}</lastmod></url>`).join("\n") +
      `\n</urlset>\n`,
    "utf8"
  );

  // RSS: the show is episodic; this is how aggregators and readers follow it.
  const rfc822 = (iso: string) => new Date(iso).toUTCString();
  await fsp.writeFile(
    path.join(OUT, "feed.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>The Agent Field Test</title>
<link>${SITE}/fieldtest/</link>
<atom:link href="${SITE}/feed.xml" rel="self" type="application/rss+xml"/>
<description>A daily autonomous show: an AI producer turns the day's trending searches into real web errands, a real agent attempts them read-only, and every transcript is published verbatim.</description>
<language>en</language>
${latest ? `<lastBuildDate>${rfc822(latest.generatedAt)}</lastBuildDate>` : ""}
${episodes
  .slice(0, FEED_ITEMS)
  .map(
    (ep) => `<item>
<title>${esc(`Episode of ${prettyDate(ep.date)}: ${ep.stats.completed}/${ep.stats.tasks} errands done, ${ep.stats.wallsHit} bot walls`)}</title>
<link>${SITE}/fieldtest/${ep.date}/</link>
<guid isPermaLink="true">${SITE}/fieldtest/${ep.date}/</guid>
<pubDate>${rfc822(ep.generatedAt)}</pubDate>
<description>${esc(`${ep.runs.map((r) => `${STAMP_LABEL[r.outcome]}: ${r.title}`).join(" · ")}. Agent: ${ep.model}. ${ep.stats.pageVisits} pages read across ${ep.stats.domainsVisited} sites.`)}</description>
</item>`
  )
  .join("\n")}
</channel>
</rss>
`,
    "utf8"
  );

  // Social card, rendered once by scripts/render-og.sh and committed.
  if (fs.existsSync(OG_IMAGE)) await fsp.copyFile(OG_IMAGE, path.join(OUT, "og.png"));
  // Site icon at every size used (scripts/render-icons.sh). /favicon.ico is what
  // browsers ask for when a page names no icon; a PNG there is read fine.
  for (const size of [512, 192, 180, 48, 32]) {
    const src = path.join(REPO_ROOT, `assets/icon-${size}.png`);
    if (fs.existsSync(src)) await fsp.copyFile(src, path.join(OUT, `icon-${size}.png`));
  }
  if (fs.existsSync(path.join(REPO_ROOT, "assets/icon-48.png"))) await fsp.copyFile(path.join(REPO_ROOT, "assets/icon-48.png"), path.join(OUT, "favicon.ico"));
  for (const file of ["icon-maskable-192.png", "icon-maskable-512.png", "icon-monochrome-192.png"]) {
    await fsp.copyFile(path.join(REPO_ROOT, "assets", file), path.join(OUT, file));
  }
  for (const file of ["manifest.webmanifest", "app.js", "sw.js"]) {
    await fsp.copyFile(path.join(REPO_ROOT, "scripts/site", file), path.join(OUT, file));
  }
  await fsp.mkdir(path.join(OUT, "_app"), { recursive: true });
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/offline.html"), path.join(OUT, "_app/offline.html"));
  const pushFeed = {
    fieldtest: latest && { id: latest.date, url: `/fieldtest/${latest.date}/` },
    index: summary && { id: summary.generatedAt, url: "/ai-index/" },
  };
  await fsp.writeFile(path.join(OUT, "_app/push-feed.json"), JSON.stringify(pushFeed));
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/check.js"), path.join(OUT, "check.js"));
  // WebMCP: the MCP tools registered in the page for in-browser agents.
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/webmcp.js"), path.join(OUT, "webmcp.js"));
  // The agent-facing surface: an MCP server card and an OpenAPI description.
  // Agentability shipped both on 16 January 2026; the August rebuild dropped them.
  await fsp.mkdir(path.join(OUT, ".well-known/mcp"), { recursive: true });
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/assetlinks.json"), path.join(OUT, ".well-known/assetlinks.json"));
  // Universal links for the iOS app. The file names the Apple Team ID, so it is published once it exists.
  const appleAppSiteAssociation = path.join(REPO_ROOT, "scripts/site/apple-app-site-association");
  if (fs.existsSync(appleAppSiteAssociation)) await fsp.copyFile(appleAppSiteAssociation, path.join(OUT, ".well-known/apple-app-site-association"));
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/mcp-server-card.json"), path.join(OUT, ".well-known/mcp/server-card.json"));
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/openapi.json"), path.join(OUT, "openapi.json"));
  // Proves to the official MCP Registry that whoever publishes org.agentability/* controls this domain.
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/mcp-registry-auth"), path.join(OUT, ".well-known/mcp-registry-auth"));
  // OpenAI's plugin portal checks this token before listing the MCP server in ChatGPT.
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/openai-apps-challenge"), path.join(OUT, ".well-known/openai-apps-challenge"));
  // Demo recording OpenAI's plugin review asks for: the plugin answering in ChatGPT.
  await fsp.mkdir(path.join(OUT, "demo"), { recursive: true });
  await fsp.copyFile(path.join(REPO_ROOT, "scripts/site/demo/chatgpt.mp4"), path.join(OUT, "demo/chatgpt.mp4"));

  // Open data: publish summary + history + episodes verbatim.
  // Brand marks, committed by `npm run logos` — copied, never fetched at build time.
  if (fs.existsSync(LOGOS_DIR)) {
    await fsp.mkdir(path.join(OUT, "logos"), { recursive: true });
    for (const file of await fsp.readdir(LOGOS_DIR)) {
      if (file === "manifest.json") continue;
      await fsp.copyFile(path.join(LOGOS_DIR, file), path.join(OUT, "logos", file));
    }
  }

  await fsp.mkdir(path.join(OUT, "data/history"), { recursive: true });
  await fsp.mkdir(path.join(OUT, "data/fieldtest"), { recursive: true });
  if (summary) await fsp.writeFile(path.join(OUT, "data/summary.json"), JSON.stringify(summary, null, 1), "utf8");
  // How the panel was chosen, and every adult/piracy call made — published so the
  // selection is auditable rather than taken on trust.
  for (const f of ["classification.json", "panel-source.json", "validation.json", "classification-overrides.json", "webmcp.json"]) {
    const src = path.join(REPO_ROOT, "data/index", f);
    if (fs.existsSync(src)) await fsp.copyFile(src, path.join(OUT, "data", f));
  }
  for (const h of history) {
    await fsp.writeFile(path.join(OUT, `data/history/${h.date}.json`), JSON.stringify(h, null, 1), "utf8");
  }
  for (const ep of episodes) {
    await fsp.writeFile(path.join(OUT, `data/fieldtest/${ep.date}.json`), JSON.stringify(ep, null, 1), "utf8");
  }

  await fsp.writeFile(
    path.join(OUT, "404.html"),
    shell({
      title: "Not found — Agentability",
      description: "Page not found.",
      canonicalPath: "/404.html",
      body: `<h1>404</h1><p class="lede">That page doesn't exist — but <a href="/ai-index/">the Index</a> does.</p>`,
    }),
    "utf8"
  );

    // The inline analytics script lives inside a TS template literal, where a single
  // un-doubled backslash silently becomes a broken regex and kills ALL tracking.
  // Parse every generated inline script so that can never reach production again.
  let checked = 0;
  for (const page of ["index.html", `fieldtest/${latest ? latest.date : ""}/index.html`, "guides/ai-seo-vs-geo-vs-aeo/index.html", "ai-index/index.html"]) {
    const file = path.join(OUT, page);
    if (!fs.existsSync(file)) continue;
    const html = await fsp.readFile(file, "utf8");
    for (const [, body] of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
      if (body.trim().startsWith("{")) continue; // JSON-LD, not code
      try {
        new vm.Script(body);
      } catch (error) {
        throw new Error(`Inline script in ${page} does not parse — ${String((error as Error).message)}`);
      }
      checked += 1;
    }
  }
  // The instant check's script ships as a file; parse it the same way.
  new vm.Script(await fsp.readFile(path.join(OUT, "check.js"), "utf8"));
  new vm.Script(await fsp.readFile(path.join(OUT, "webmcp.js"), "utf8"));
  new vm.Script(await fsp.readFile(path.join(OUT, "app.js"), "utf8"));
  new vm.Script(await fsp.readFile(path.join(OUT, "sw.js"), "utf8"));
  checked += 1;
  console.log(`Inline scripts parsed: ${checked} OK`);

  console.log(`Built static site → ${OUT} (${summary ? summary.leaderboard.length : 0} site reports)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
