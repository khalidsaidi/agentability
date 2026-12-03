// Weekly WebMCP scan of the Index: which of the audited sites register WebMCP tools
// (https://webmachinelearning.github.io/webmcp/) on their homepage, and how they label them.
//
// WebMCP tools exist only after a page's JavaScript runs, so this is the one part of the
// Index measured in a real browser: Google Chrome with the WebMCP feature switched on,
// one homepage visit per site, 6 seconds after DOMContentLoaded. It is reported, never
// scored, because the instant check (and the rest of the Index) reads pages without a browser.
//
// Writes data/index/webmcp.json. Env: CHROME_PATH (default /usr/bin/google-chrome),
// WEBMCP_CONCURRENCY (default 4; 8 ran a 16 GB machine out of memory).
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";

const REPO_ROOT = path.resolve(__dirname, "..");
const SUMMARY_PATH = path.join(REPO_ROOT, "data/index/summary.json");
const OUT_PATH = path.join(REPO_ROOT, "data/index/webmcp.json");
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const CONCURRENCY = Number(process.env.WEBMCP_CONCURRENCY || 4);
const SETTLE_MS = 6000;
const SITE_BUDGET_MS = 70000;

export type WebMcpTool = { name: string; readOnly: boolean; consequential: boolean; untrusted: boolean };
export type WebMcpSite = {
  domain: string;
  outcome: "tools" | "none" | "walled" | "failed";
  status: number | null;
  tools: WebMcpTool[];
  error?: string;
};
export type WebMcpScan = { generatedAt: string; chrome: string; method: string; sites: WebMcpSite[] };

// Records every registration, including tools a page registers and then removes before we look.
const INIT = `(() => {
  window.__webmcp = [];
  const wrap = (mc) => {
    if (!mc || !mc.registerTool || mc.__agWrapped) return;
    const orig = mc.registerTool.bind(mc);
    mc.registerTool = function (t, o) {
      try { const a = (t && t.annotations) || {}; window.__webmcp.push({ name: String(t && t.name), readOnly: !!a.readOnlyHint, consequential: !!a.consequentialHint, untrusted: !!a.untrustedContentHint }); } catch (e) {}
      return orig(t, o);
    };
    mc.__agWrapped = true;
  };
  try { wrap(document.modelContext); } catch (e) {}
  try { wrap(navigator.modelContext); } catch (e) {}
})();`;

const WALL_STATUSES = new Set([401, 403, 405, 429, 503]);

async function probe(ctx: BrowserContext, domain: string): Promise<WebMcpSite> {
  const page = await ctx.newPage();
  let status: number | null = null;
  try {
    const res = await page.goto(`https://${domain}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
    status = res ? res.status() : null;
    if (status !== null && status >= 400) {
      return { domain, outcome: WALL_STATUSES.has(status) ? "walled" : "failed", status, tools: [] };
    }
    await page.waitForTimeout(SETTLE_MS);
    const found = await page.evaluate(async () => {
      const w = window as any;
      const mc = (document as any).modelContext || (navigator as any).modelContext;
      let live: Array<{ name: string; readOnly: boolean; consequential: boolean; untrusted: boolean }> = [];
      try {
        if (mc && mc.getTools) {
          live = (await mc.getTools()).map((t: any) => ({
            name: String(t.name),
            readOnly: !!(t.annotations && t.annotations.readOnlyHint),
            consequential: !!(t.annotations && t.annotations.consequentialHint),
            untrusted: !!(t.annotations && t.annotations.untrustedContentHint),
          }));
        }
      } catch {}
      return { api: !!mc, live, registered: (w.__webmcp || []) as typeof live };
    });
    // No modelContext on one page (an http redirect, an error page, a page that hides it) is that
    // site's result, not a broken browser; the self-test below catches a browser without WebMCP.
    if (!found.api) return { domain, outcome: "failed", status, tools: [], error: "no document.modelContext on this page" };
    const byName = new Map<string, WebMcpTool>();
    for (const t of [...found.registered, ...found.live]) byName.set(t.name, t); // live annotations win
    const tools = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    return { domain, outcome: tools.length ? "tools" : "none", status, tools };
  } catch (e) {
    const msg = (e as Error).message.split("\n")[0];
    return { domain, outcome: "failed", status, tools: [], error: msg.replace(/https?:\/\/\S+/g, "URL").slice(0, 120) };
  } finally {
    await page.close().catch(() => {});
  }
}

async function main() {
  process.on("unhandledRejection", (e) => console.error("ignored:", (e as Error)?.message));
  const summary = JSON.parse(fs.readFileSync(SUMMARY_PATH, "utf8")) as { leaderboard: Array<{ domain: string }> };
  const domains = summary.leaderboard.map((r) => r.domain);

  const browser: Browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--enable-features=WebMCP"] });
  const chrome = browser.version();
  const probeCtx = await browser.newContext();
  const baseUa = await (await probeCtx.newPage()).evaluate(() => navigator.userAgent);
  await probeCtx.close();
  const ctx = await browser.newContext({
    userAgent: `${baseUa.replace("HeadlessChrome", "Chrome")} AgentabilityBot/2.0 (+https://agentability.org/support/)`,
  });
  await ctx.addInitScript(INIT);

  // Fail loudly if the browser can't see WebMCP at all: a run of zeros would be a false finding.
  const self = await probe(ctx, "agentability.org");
  if (self.outcome !== "tools") throw new Error(`WebMCP self-test failed on agentability.org: ${JSON.stringify(self)}`);

  const results: WebMcpSite[] = [];
  const queue = [...domains];
  let done = 0;
  const timeout = (domain: string) =>
    new Promise<WebMcpSite>((r) => setTimeout(() => r({ domain, outcome: "failed", status: null, tools: [], error: "timeout" }), SITE_BUDGET_MS));
  async function worker() {
    while (queue.length) {
      const domain = queue.shift()!;
      const first = await Promise.race([probe(ctx, domain), timeout(domain)]);
      // One retry for timeouts and crashes, which a busy run produces and a quiet one doesn't.
      const r = first.outcome === "failed" && !first.status ? await Promise.race([probe(ctx, domain), timeout(domain)]) : first;
      results.push(r);
      if (++done % 100 === 0) console.log(`${done}/${domains.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await browser.close();

  results.sort((a, b) => domains.indexOf(a.domain) - domains.indexOf(b.domain));
  const scan: WebMcpScan = {
    generatedAt: new Date().toISOString(),
    chrome,
    method: "Google Chrome with the WebMCP feature on; homepage only; tools read 6 s after DOMContentLoaded via document.modelContext.getTools(), plus any registerTool() call seen before then.",
    sites: results,
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(scan, null, 1) + "\n");
  const n = (o: WebMcpSite["outcome"]) => results.filter((r) => r.outcome === o).length;
  console.log(`WebMCP scan: ${n("tools")} with tools, ${n("none")} without, ${n("walled")} walled, ${n("failed")} failed (Chrome ${chrome})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
