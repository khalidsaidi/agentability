# The nine checks: exact pass conditions and the fix for each

Every rule below is taken from the evaluator, `scripts/lib/evaluate-site.ts` in
[khalidsaidi/agentability](https://github.com/khalidsaidi/agentability/blob/main/scripts/lib/evaluate-site.ts).
`scripts/verify_local.py` applies the same rules.

## How the evaluator requests a site

- Plain HTTP GET with the user agent `AgentabilityBot/2.0 (+https://agentability.org/methodology)`.
  It runs no JavaScript and sends no login.
- It follows up to 12 redirects and keeps cookies between them, waits 15 seconds per request and
  reads the first 2 MB of a body.
- It requests `https://<domain>` and tries `https://www.<domain>` only when the bare host gives no
  answer at all.
- Paths requested on every check: `/`, `/robots.txt`, `/llms.txt`, `/sitemap.xml`,
  `/.well-known/mcp.json`, `/.well-known/mcp/server-card.json`, `/.well-known/openapi.json`,
  `/openapi.json`, `/.well-known/ucp`, `/.well-known/ucp.json`, plus up to four pages linked from
  the homepage (A6).

## Score, grade and labels

| Result | Rule |
|---|---|
| Score | Sum of the points below, capped at 100. A1 to A6 add up to 100; B1 to B3 add 5 each. |
| Grade | A from 85, B from 70, C from 55, D from 40, F below. |
| Posture | `open`: no crawler blocked. `selective`: 1 to 5 of the 8 blocked. `closed`: 6 or more blocked (two-thirds of the list, rounded up). |
| "Closed by policy" | Replaces the letter grade whenever the posture is `closed`, whatever the score. |
| Paradox flag | `llms.txt` earns its full 15 points and robots.txt blocks 2 or more of the 8. A label only; no points. |

## Core checks

| Check | Points | Passes when | Partial credit |
|---|---|---|---|
| A1 `llms.txt` | 15 | `/llms.txt` answers 2xx, its `Content-Type` does not contain `html`, and the trimmed body is longer than 100 characters and contains `http://` or `https://`. | 7 when the file is there but is 100 characters or fewer, or has no link. |
| A2 crawler policy | 15 | robots.txt blocks none of the eight user agents (posture `open`). | 8 when `selective`. 0 when `closed`. |
| A3 readable homepage | 25 | The homepage answers 2xx, is not a bot wall, and yields at least 150 words of visible text. | 12 for 50 to 149 words. |
| A4 structured data | 15 | The homepage HTML has a `<script type="application/ld+json">` block whose content parses as JSON. | 7 when such blocks exist and none parses. |
| A5 sitemap | 10 | A readable robots.txt has a `Sitemap:` line, or `/sitemap.xml` answers 2xx with a body containing `<`. | None. |
| A6 everyday tasks | 20 | 5 points for each of pricing, support/contact, docs/api and legal/privacy reached from the homepage. Three or four is a pass, two a warning. | Per task. |

### A1: llms.txt

Fix: create the file from `assets/llms.txt` where the framework serves static files
([frameworks.md](frameworks.md)). Write it from the site's real pages: read the routes or content
folder, and list the pages an agent is most often sent to find, each with an absolute URL and one
line saying what is there. Do not list pages that do not exist.

Confirm it is served as text: `curl -sI http://localhost:PORT/llms.txt` must show status 200 and a
`Content-Type` such as `text/plain` or `text/markdown`. `text/html` means the request fell through
to a page.

### A2: AI crawler policy

The eight user agents, exactly as the evaluator matches them (case does not matter):

| Collect pages for training or search | Fetch a page when a person asks an assistant |
|---|---|
| `GPTBot`, `ClaudeBot`, `PerplexityBot`, `Google-Extended`, `CCBot` | `Claude-User`, `ChatGPT-User`, `Perplexity-User` |

How robots.txt is read:

- For each user agent, the groups that name it exactly apply. Only when none does, the `*` groups
  apply. A name with a version or a pattern (`GPTBot/1.0`, `*bot*`) matches nothing.
- **Blocked** means the applicable groups contain `Disallow: /` exactly and no `Allow: /` (or empty
  `Allow:`). `Disallow: /private/` is "partial" and is not counted as blocked.
- A robots.txt that answers a non-2xx status, starts with `<!doctype` or `<html`, or contains a
  bot-wall marker (see A3) is unreadable. That is scored as no rules, 15 points, but reported as
  "policy unknown", and its `Sitemap:` lines are not read.

Changing who is blocked is the owner's decision, never the assistant's. See step 4 of the skill.
`assets/robots-allow-ai.txt` and `assets/robots-block-training-only.txt` are the two blocks to
offer. When a framework or plugin generates robots.txt, change its configuration, not a static
file it will overwrite ([frameworks.md](frameworks.md)).

Ceilings when the owner keeps a block: `closed` gives 0 for A2, so the core checks reach 85 at
most and the grade reads "Closed by policy" at any score. `selective` gives 8, so the core checks
reach 93.

### A3: homepage readable without a browser

Words are counted after removing `<script>`, `<style>` and `<noscript>` elements, then all tags and
entities. Text inside `<noscript>` does not count, so a noscript fallback does not help.

The check reports a **wall** ("A bot challenge page blocks plain fetches") in two cases:

1. The homepage's final status is anything other than 2xx: 401, 403, 429, 503, and also 404 or 500.
   A6's detail then reads "The homepage itself returned STATUS".
2. The status is 2xx and the HTML contains, in any letter case, one of: `just a moment`,
   `enable javascript and cookies`, `checking your browser`, `cf-challenge`, `attention required`.

When there is no HTTP answer at all (DNS failure, TLS error, timeout, connection refused, more than
12 redirects), there is no score: `check_site` returns an "unreachable" error with the reason.

Decide which side the problem is on:

| What you see | Cause | Whose fix |
|---|---|---|
| The local build passes A3 with `verify_local.py`; the deployed site is a wall | CDN, WAF or bot protection | The owner's, outside the repository (step 3 of the skill) |
| The wall is case 2 and the phrase is in the site's own homepage copy, for example a heading "Attention required" | The site's wording matches a marker | Repository: reword it |
| 2xx, no wall, under 150 words; the HTML is an empty `<div id="root">` plus scripts | Content is rendered in the browser | Repository: prerender or server-render the homepage ([frameworks.md](frameworks.md)) |
| 2xx, no wall, under 150 words, server-rendered | The homepage has little text | Owner: this is a content decision. Say so; do not pad the page. |

### A4: structured data

The evaluator reads the HTML it was sent. JSON-LD injected by client-side JavaScript or a tag
manager is not there. It tries each block in order and accepts the first that parses, so one
broken block is harmless when another is valid; trailing commas, comments and `NaN` break a block.

The evaluator checks only that the JSON parses. This skill holds a higher bar: use real schema.org
types and properties, and describe the site truthfully. Start from
`assets/organization-jsonld.html`, take every value from the site's own content, and remove what
you cannot fill. Put it in the homepage's server-rendered `<head>`.

Confirm: `curl -s http://localhost:PORT/ | grep -c 'application/ld+json'` prints 1 or more.

### A5: sitemap

Either condition is enough. The evaluator does not fetch a sitemap that robots.txt declares, and
it accepts any `/sitemap.xml` body containing `<`, including an HTML fallback page. Both are gaps
in the check, not goals: `verify_local.py` prints a NOTE for a declared sitemap that does not
answer and for a `/sitemap.xml` served as HTML. Fix both.

Fix: turn on the framework's sitemap generator ([frameworks.md](frameworks.md)); use
`assets/sitemap.xml` only when there is none. Then add `Sitemap: https://DOMAIN/PATH` to
robots.txt with the path the generator really writes, which is not always `/sitemap.xml`.

### A6: pricing, support, docs and legal reachable from the homepage

For each of the four tasks the evaluator nominates one link from the homepage, fetches it, and
credits it only if the page reads as that task.

Which links can be nominated:

- Only `href="..."` values present in the homepage HTML, on the same registrable domain
  (`docs.example.com` counts for `example.com`). Links added by JavaScript do not exist.
- Not `#`, `mailto:`, `tel:` or `javascript:` links, and not files ending in `.js`, `.css`, `.json`,
  `.xml`, `.pdf`, an image, font, video or zip extension.
- Not "article-shaped" URLs: four or more path segments, a segment longer than 40 characters, or
  a `/2026/10/` style date.
- A task word must be a whole piece of the URL (a path segment, a hostname label or a query
  piece). Words longer than five letters may also be one hyphen-separated part of a piece, or its
  beginning. So `/api` and `/api-docs` match docs; `/rapid` does not.
- Among candidates, a URL whose last segment is the word wins, then the shallowest and shortest.
- If the chosen URL's last segment belongs to another task (`/help/terms` is legal, not support),
  the task is not credited.
- With no URL candidate, link text containing a task word longer than five letters is credited
  without a fetch.

Words, English forms (the full multilingual lists are `TASK_WORDS` in `scripts/verify_local.py`):

| Task | URL words | The page must contain (or its `<title>` must contain the matched word) |
|---|---|---|
| pricing | `pricing`, `prices`, `price`, `plans`, `rates`, `fees` | a currency sign, `price`, `pricing`, `plan`, `per month`, `/mo`, `free tier` |
| support/contact | `contact`, `contacts`, `support`, `help`, `helpdesk`, `assistance`, `customer-service` | `contact`, `help center`, `customer service`, `email`, an email address, `phone`, a phone number, `live chat`, `support ticket` |
| docs/api | `docs`, `doc`, `documentation`, `developer`, `developers`, `api`, `apis`, `api-docs`, `devcenter` | `api`, `endpoint`, `documentation`, `developer`, `sdk`, `reference`, `authentication` |
| legal/privacy | `privacy`, `privacy-policy`, `terms`, `tos`, `legal`, `impressum` | `privacy`, `cookie`, `terms`, `gdpr` |

What the fetched page's status does: 401, 403, 429, 451, 5xx or no answer means credited as
"content unverified". Any other 4xx, such as 404, means not credited. Anything else is judged on the first 20,000
characters of its text.

Fix: find the pages that already exist (routes, content folder, the site's navigation component)
and make sure the homepage HTML links each one with a plain `<a href>`, usually in the footer
component. If the navigation is built in the browser, move those links into server-rendered
markup. If a task has no page, for example a site with nothing to sell has no pricing, leave it:
three of four passes. Do not create a hollow page to collect 5 points.

## Bonus checks

A bonus is worth publishing only when the thing exists. All three report `skip`, not `fail`, when
absent, and a site can reach 100 without them.

| Check | Points | Passes when | Fix, only if the thing exists |
|---|---|---|---|
| B1 MCP server | +5 | `/.well-known/mcp/server-card.json` or `/.well-known/mcp.json` answers 2xx with a body starting `{`. Or `llms.txt` contains an `https://mcp.SOMETHING` URL and that host serves a server card or answers 200, 401, 403, 405 or 406. | The site runs an MCP server: fill `assets/mcp-server-card.json` from the real server and serve it at `/.well-known/mcp/server-card.json`. |
| B2 OpenAPI | +5 | `/.well-known/openapi.json` or `/openapi.json` answers 2xx with JSON whose top level has `openapi` or `swagger`. | The site has a public API with a spec: see `assets/openapi-pointer.md`. |
| B3 UCP profile | +5 | `/.well-known/ucp` or `/.well-known/ucp.json` answers 2xx with JSON whose top level has `ucp`. | A shop whose commerce platform issues the profile. Shopify serves it for its merchants. Never write one by hand. |
