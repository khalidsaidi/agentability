// Run: npx tsx test/nlweb.test.ts  (from functions/). Exits non-zero on any miss.
// NLWeb detection: only MCP tools/list is ever sent, and only JSON-RPC that names NLWeb's tools counts.

import { configureFetch, detectNlweb, isSchemaMap, nlwebSchemamaps, parseMcpToolNames, verifiedSchemamaps } from "../../scripts/lib/evaluate-site";

let failed = 0;
const ok = (name: string, pass: boolean, extra = "") => {
  if (!pass) failed += 1;
  console.log(`  ${pass ? "ok  " : "FAIL"}  ${name}${extra ? `  (${extra})` : ""}`);
};

type Reply = { status: number; body: string; type?: string; location?: string };
const tools = (...names: string[]) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: names.map((name) => ({ name })) } });
const html = (status = 200): Reply => ({ status, body: "<!doctype html><title>Page</title>", type: "text/html; charset=utf-8" });
const json = (body: string, status = 200): Reply => ({ status, body, type: "application/json" });

// Every request the detector makes, so the test can prove it never sends a real query.
let sent: Array<{ url: string; method: string; body: string }> = [];
function serve(routes: Record<string, Reply>) {
  sent = [];
  configureFetch((async (input: any, init: any = {}) => {
    const url = String(input);
    sent.push({ url, method: init.method ?? "GET", body: String(init.body ?? "") });
    const r = routes[new URL(url).pathname] ?? html(404);
    return new Response(r.body, { status: r.status, headers: { "content-type": r.type ?? "text/plain", ...(r.location ? { location: r.location } : {}) } });
  }) as typeof fetch);
}

async function main() {
  console.log("parseMcpToolNames");
  ok("plain JSON-RPC", JSON.stringify(parseMcpToolNames(tools("ask", "who"))) === '["ask","who"]');
  ok("server-sent events", JSON.stringify(parseMcpToolNames(`event: message\ndata: ${tools("ask")}\n\n`)) === '["ask"]');
  ok("HTML is not tools", parseMcpToolNames("<!doctype html><p>hi") === null);
  ok("JSON-RPC error is not tools", parseMcpToolNames('{"jsonrpc":"2.0","id":1,"error":{"code":-32601}}') === null);

  console.log("nlwebSchemamaps (robots.txt discovery, spec)");
  ok("reads schemamap lines, any case", JSON.stringify(nlwebSchemamaps("User-agent: *\nSitemap: https://e.com/s.xml\nschemamap: https://e.com/schemamap.xml\nSchemaMap: https://e.com/b.xml")) === '["https://e.com/schemamap.xml","https://e.com/b.xml"]');
  ok("ignores a relative URL", nlwebSchemamaps("schemamap: /schemamap.xml").length === 0);
  ok("none in an ordinary robots.txt", nlwebSchemamaps("User-agent: *\nDisallow: /x\nSitemap: https://e.com/s.xml").length === 0);

  console.log("Schema Map verification (SCHEMA_SPEC.md 4.2)");
  const schemaMapXml = '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:sf="http://schema.org/schemas/schemafeed/0.1"><url><loc>https://e.com/feed.jsonl</loc></url></urlset>';
  const sitemapIndexXml = '<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://e.com/a.xml</loc></sitemap></sitemapindex>';
  ok("a real Schema Map", isSchemaMap(schemaMapXml));
  ok("an ordinary sitemap index is not one", !isSchemaMap(sitemapIndexXml));
  serve({ "/schemamap.xml": { status: 200, body: schemaMapXml, type: "application/xml" }, "/sitemap.xml": { status: 200, body: sitemapIndexXml, type: "application/xml" } });
  ok("a schemamap line pointing at a Schema Map counts", (await verifiedSchemamaps(["https://e.com/schemamap.xml"])).length === 1);
  ok("a schemamap line pointing at a sitemap does not", (await verifiedSchemamaps(["https://e.com/sitemap.xml"])).length === 0);
  ok("verification costs one request", sent.length === 2 /* one per call above */);

  console.log("detectNlweb");
  serve({ "/_api/nlweb/mcp": json(tools("ask")) });
  let r = await detectNlweb("https://wix-site.example");
  ok("Wix NLWeb path with an ask tool", r?.url === "https://wix-site.example/_api/nlweb/mcp", JSON.stringify(r));

  serve({ "/mcp": json(tools("ask", "list_sites", "who")) });
  r = await detectNlweb("https://ref.example");
  ok("reference server at /mcp", r?.url === "https://ref.example/mcp");

  serve({ "/mcp": json(tools("ask", "await")) });
  r = await detectNlweb("https://spec.example");
  ok("spec v0.55 server (ask + await) at /mcp", r?.url === "https://spec.example/mcp");

  serve({ "/mcp": json(tools("ask")) });
  ok("an unrelated MCP server with only an ask tool is not NLWeb", (await detectNlweb("https://other.example")) === null);

  serve({ "/mcp": json(tools("check_site", "lookup_index")) });
  ok("an ordinary MCP server is not NLWeb", (await detectNlweb("https://mcp.example")) === null);

  serve({ "/_api/nlweb/mcp": html(200), "/mcp": html(200) });
  ok("a site that serves HTML for every path is not NLWeb", (await detectNlweb("https://spa.example")) === null);

  serve({ "/_api/mcp": json(tools("WixREADME", "ask")) });
  ok("Wix's generic /_api/mcp (on every Wix site) is not NLWeb", (await detectNlweb("https://plain-wix.example")) === null);

  serve({ "/_api/nlweb/mcp": json(tools("ask"), 500) });
  ok("an error status is not NLWeb", (await detectNlweb("https://broken.example")) === null);

  serve({ "/mcp": { status: 308, body: "", location: "https://www.ref.example/mcp" }, "/www-mcp": json(tools("ask", "who")) });
  // Route the redirected host to the same table: the path is what matters here.
  configureFetch((async (input: any, init: any = {}) => {
    const u = new URL(String(input));
    sent.push({ url: u.toString(), method: init.method ?? "GET", body: String(init.body ?? "") });
    if (u.hostname === "ref.example" && u.pathname === "/mcp") return new Response("", { status: 308, headers: { location: "https://www.ref.example/mcp" } });
    if (u.hostname === "www.ref.example" && u.pathname === "/mcp") return new Response(tools("ask", "who"), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("nope", { status: 404, headers: { "content-type": "text/html" } });
  }) as typeof fetch);
  r = await detectNlweb("https://ref.example");
  ok("follows a 308 to the www host", r?.url === "https://www.ref.example/mcp");

  console.log("what it sends");
  serve({});
  await detectNlweb("https://quiet.example");
  ok("at most two requests", sent.length === 2, String(sent.length));
  ok("only POSTs", sent.every((x) => x.method === "POST"));
  ok("only tools/list, never an /ask query", sent.every((x) => JSON.parse(x.body).method === "tools/list" && !/\/ask/.test(x.url)));

  console.log(failed ? `\n${failed} FAILED` : "\nall passed");
  process.exit(failed ? 1 : 0);
}

main();
