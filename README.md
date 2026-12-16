# Agentability

**We send AI agents to use the real web. Then we publish everything.**

Two fully autonomous productions:

1. **The Agent Field Test** (daily) — an AI producer reads what the world is
   searching that morning and turns it into ten real errands: what time is
   kick-off and on which channel, what magnitude was the quake, what does it
   cost, what actually happened. A real agent attempts them with read-only web
   access. Transcripts are published verbatim: wins, honest give-ups, bot walls,
   what it cost in tokens.
2. **The AI-Readiness Index** — the most-visited sites on the web (derived from
   Google's Chrome usage data crossed with Tranco, not hand-picked) audited weekly against the
   conventions real AI agents rely on in 2026, with grades, postures, and open data.

Live: https://agentability.org · Field Test: https://agentability.org/fieldtest/ ·
Index: https://agentability.org/ai-index/ · Methodology: https://agentability.org/methodology/ ·
Data: https://agentability.org/data/summary.json

Use it inside your AI assistant: [ChatGPT plugin](https://chatgpt.com/plugins/plugin_asdk_app_6b0b1dfc73e48191ba8bbe65836b719f) ·
[Claude connector](https://claude.ai/directory/connectors/agentability) · MCP server `https://agentability.org/mcp` ·
`npx agentability <domain>`

## The Field Test rules

- **Autonomous end to end**: the producer reads Google Trends and the day's news,
  then invents each episode's tasks (avoiding recent topics); the agent attempts
  them. No human writes, selects, or edits an episode.
- **Read-only by construction**: the agent's only tool is a plain HTTP GET — no
  JavaScript, no logins, no forms, no purchases.
- **Hard limits**: ≤14 page visits per task, a fixed token budget per episode,
  model named on every page. (We pay for the API calls for fun.)
- **Verbatim or nothing**: no retries, no editing, no cherry-picking; raw episode
  JSON is open data under `/data/fieldtest/`.

## The Index rubric (all real 2026 conventions — nothing invented)

| Check | Convention | Points |
|---|---|---|
| A1 | `llms.txt` present and substantive (llmstxt.org) | 15 |
| A2 | robots.txt policy toward GPTBot, ClaudeBot, PerplexityBot, Google-Extended, CCBot, Claude-User, ChatGPT-User, Perplexity-User | 15 |
| A3 | Homepage readable from a plain fetch (no JS wall / bot challenge) | 25 |
| A4 | Valid JSON-LD on the homepage (schema.org structured data) | 15 |
| A5 | Sitemap named in robots.txt or served at `/sitemap.xml` | 10 |
| A6 | Pricing / support / docs / legal reachable from the homepage (5 each) | 20 |
| B1 | MCP server advertised: a server card at `/.well-known/mcp/server-card.json` or `/.well-known/mcp.json`, or a dedicated `mcp.` host named in `llms.txt` that answers | +5 bonus |
| B2 | OpenAPI document published at `/.well-known/openapi.json` or `/openapi.json` | +5 bonus |
| B3 | UCP commerce profile published at `/.well-known/ucp` or `/.well-known/ucp.json` | +5 bonus |

The total is capped at 100.

Sites whose robots.txt blocks at least two-thirds of those AI crawlers and
fetchers are labeled **“Closed by policy”** — refusing agents is a stance, and
we report it as one. Sites that publish `llms.txt` *while blocking two or more
of them* get the **paradox** flag. Weekly history
in `data/index/history/` is an adoption time series for the agentic web.

## MCP server

`https://agentability.org/mcp` — Streamable HTTP (stateless, JSON-RPC over POST), no key or
account needed, all tools read-only. Listed in the official MCP Registry as
`org.agentability/agentability`.

| Tool | What it does |
|---|---|
| `check_site` | Runs a live check of a public website and returns a 0-100 score and each check's result. Cached for 24 hours; 10 checks per hour per client. |
| `lookup_index` | Returns a site's score, grade, rank and AI-crawler posture from the weekly Index, with a link to its public report. |
| `get_findings` | Returns the Index's headline numbers: sites audited, the share that block an agent at the door or in robots.txt, the average score. |

For GitHub Copilot there is a plugin, [`plugins/agentability-copilot`](plugins/agentability-copilot/), whose skill fixes a failing site in its own repository:
it measures with `check_site`, repairs each failed check where the framework serves it, and verifies the local build before deploy.

## Architecture: ~$0/month, no servers

- `scripts/lib/evaluate-site.ts` — the Index evaluator (~300 lines, zero runtime deps)
- `scripts/lib/field-agent.ts` + `scripts/lib/episode-producer.ts` — the Field Test agent and its AI producer
- `scripts/run-ai-index.ts` / `scripts/run-fieldtest.ts` — batch runners; write `data/`
- `scripts/build-site.ts` — generates the entire static site into `dist-static/`
- `.github/workflows/` — crons in public-repo CI (free): `ai-index` (weekly, Mon), `fieldtest` (daily), `deploy` (on push)
- Firebase **Hosting only** (free tier; the project deliberately runs without billing)
- The Field Test's API calls are the only running cost — we pay for those for fun

## Run it yourself

```bash
npm ci
npm run index                       # audit every domain in data/index/domains.txt
DEEPSEEK_API_KEY=... npm run fieldtest    # run an episode
npm run logos                       # cache each brand's own favicon into data/logos/
npm run build                       # build the site into dist-static/
```

Add a site to the panel: PR a line into `data/index/domains.txt`, or open an
[audit request issue](https://github.com/khalidsaidi/agentability/issues/new?title=Audit%20request:%20yourdomain.com&labels=audit-request).
Dispute a check or a transcript: open an issue — everything is versioned in public.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
