---
name: make-site-agent-ready
description: Finds why AI agents cannot use the website built from this repository and fixes it here. Measures the deployed site with the Agentability check, repairs each failed check (llms.txt, robots.txt AI crawler rules, homepage readable without JavaScript, JSON-LD, sitemap, links to pricing, support, docs and legal) in the place the framework serves it from, and verifies against a local build before deploy. Use when asked to make a site agent-ready or AI-readable, raise its Agentability score, add llms.txt, or find out why AI assistants cannot read the site.
---

# Make this site usable by AI agents

The hosted `check_site` tool is the measuring instrument; the work is in this repository. Exact
pass conditions for the nine checks are in [references/checks.md](references/checks.md); where
each file must live per framework is in [references/frameworks.md](references/frameworks.md).

## When to use, and when not

Use it when the repository builds a website deployed on a public domain and the owner wants AI
agents to be able to read and use it. Do not use it, and say why, when:

- **Nothing is deployed publicly.** There is nothing to measure. Step 6 can still check a local
  build if the owner wants the files in place before launch.
- **The site is behind a login, a password or preview protection.** The check sends no
  credentials and scores a wall. No file in the repository changes that.
- **The repository is not the site** (a library, an API with no pages, a mobile app).

## Inputs

The deployed domain (step 1); the commands that build the site and serve the build locally; the
owner's decision on AI crawlers, only if robots.txt blocks any (step 4); Python 3.8 or later for
the verification script, which uses the standard library only.

## Procedure

### 1. Establish the target

Find the deployed domain from the repository, in the order under "Finding the deployed domain" in
[references/frameworks.md](references/frameworks.md): a `CNAME` file, the framework's site URL
setting, `homepage` in `package.json`, URLs the site publishes about itself, hosting files. Ask
the owner only when nothing identifies it or two candidates disagree. Identify the framework and
the hosting configuration from the same reference.

### 2. Measure once

Call `check_site` with the bare domain. Record the score, grade, `posture`, `paradox`, `checkedAt`,
`cached`, and for every check its `status`, `points` and `detail`.

Spend checks carefully. A result is cached for 24 hours per exact hostname, and each client gets
10 calls an hour; a call answered from the cache still uses one. Plan on two calls for the whole
task: this one, and one after deploy. Never call it to test an edit; step 6 does that. If the tool
is unavailable or rate limited, run `python3 scripts/verify_local.py https://DOMAIN` from this
skill's folder: the same rules, applied from this machine.

### 3. Rule out a block at the door before touching code

If A3's detail is "A bot challenge page blocks plain fetches", the homepage answered the checker
with a non-2xx status (A6's detail names it, typically 401, 403 or 429) or with a challenge page.
A4 and A6 then read zero only because no page arrived; they say nothing about the code.

Build and serve the site locally and run step 6's script. If A3 passes locally, the block is in
front of the site, not in it. Tell the owner exactly that:

- The cause is the CDN, firewall or bot protection, which this repository does not control.
- Where to look: Cloudflare (Bot Fight Mode, "Block AI bots", WAF custom rules), Vercel (Firewall
  rules, Attack Challenge Mode, Deployment Protection), Netlify, AWS WAF, Akamai or Fastly bot
  rules, a CMS security plugin.
- The checker's user agent is `AgentabilityBot/2.0 (+https://agentability.org/methodology)` and it
  calls from a cloud address. The owner decides whether to let such requests through.

Do not change those settings, disguise requests or look for a way around the block. Continue with
the checks the repository controls, and state that A3 (25 points) and everything read from the
homepage stay at zero until the owner changes the rule. Two repository-side causes give the same
message (a homepage that really returns an error; site copy containing a challenge phrase such as
"Attention required"): see A3 in [references/checks.md](references/checks.md).

### 4. Ask the owner about AI crawlers; do not decide for them

If A2 did not pass, robots.txt blocks at least one of the eight crawler user agents. Show the
owner which, and where the rule comes from (a static file, a framework generator, a CMS or
security plugin). Then put the choice to them with its cost:

| Choice | Effect on the result |
|---|---|
| Allow all eight | A2 earns 15. Their operators may fetch the site, some of them to train models. |
| Block the five that collect for training or search, allow the three that fetch for a person | "Selective": A2 earns 8, so the core checks reach 93 at most. |
| Keep six or more blocked | "Closed by policy" replaces the grade at any score. A2 earns 0, so the core checks reach 85 at most. |

A full `llms.txt` together with two or more of the eight blocked also sets the "paradox" flag: no
points lost, but the report says the site invites AI readers and refuses them at once.

Change crawler rules only after the owner answers, and only to what they chose. If they keep a
block, leave robots.txt alone, pass `--skip A2` in step 6 and optimise the rest. Blocking is a
legitimate position; report the ceiling and move on.

### 5. Fix each failed check where the framework serves it

Work in descending order of points lost. Apply each failed check's recipe from
[references/checks.md](references/checks.md), placed per [references/frameworks.md](references/frameworks.md).

| Check | Fix in this repository | Template |
|---|---|---|
| A3, 25 | Make the homepage's main text part of the HTML the server sends: at least 150 words outside `<script>`, `<style>` and `<noscript>`. | none |
| A6, 20 | Plain `<a href>` links in the homepage HTML to the pricing, support, docs and legal pages that exist. | none |
| A1, 15 | `/llms.txt`, written from the site's real pages. | `assets/llms.txt` |
| A2, 15 | Only what the owner chose in step 4. | `assets/robots-allow-ai.txt`, `assets/robots-block-training-only.txt` |
| A4, 15 | Truthful schema.org JSON-LD in the homepage's server-rendered `<head>`. | `assets/organization-jsonld.html` |
| A5, 10 | A real sitemap and a `Sitemap:` line in robots.txt naming the path it is really served at. | `assets/sitemap.xml` |
| B1, B2, B3, +5 each | Only when the site already runs an MCP server, has a public API with an OpenAPI document, or its shop platform issues a UCP profile. Otherwise leave them as `skip`. | `assets/mcp-server-card.json`, `assets/openapi-pointer.md` |

Before creating a file, check whether the framework or a plugin already generates it, and change
that configuration instead. Fill every template placeholder with facts from this site and delete
what you cannot fill.

### 6. Verification gate: the local build must pass

Do not say the work is done or suggest deploying until this passes. Build the site, serve the
production build (a dev server can differ from it), then run from this skill's folder:

```bash
python3 scripts/verify_local.py http://localhost:PORT --production-origin https://DOMAIN
```

It requests the same paths as the evaluator, applies the same pass conditions and prints PASS or
FAIL with the reason and the projected points for each check. The gate is exit status 0, and
every `NOTE` line either fixed or explained to the owner. Use `--skip` only for a check the owner
has decided not to fix (A2 after step 4, or a homepage content decision) and name each skipped
check in the final report. Add a bonus check you published with `--checks A1,A2,A3,A4,A5,A6,B2`.
A local pass cannot prove the deployed site lets the checker in: a local server has no CDN or
firewall in front of it.

### 7. After deploy: measure again

Deploying is the owner's step unless they ask you to do it. Once the change is live:

1. Run `python3 scripts/verify_local.py https://DOMAIN`. It has no cache and no hourly limit.
   If it fails where the local build passed, use the failures table.
2. Call `check_site` once. If the result has `cached: true` and a `checkedAt` earlier than the
   deploy, it is the old reading; the new score appears 24 hours after that `checkedAt`.
3. For a fresh hosted reading sooner: the cache is keyed by exact hostname, so `www.DOMAIN` and
   `DOMAIN` are separate entries. When one redirects to the other, checking the one not yet used
   measures the same site. A preview hostname is a different deployment, often protected; its
   score is not the production score.

Report the score before and after, each check's points, the files changed, what was skipped and
why, and what only the owner can change.

## Failures

| Symptom | Cause | Fix |
|---|---|---|
| The file is in the repository, but its URL returns 404 | It is in the wrong folder for the framework, or the build leaves it out (dot folders, missing passthrough). | Move it to the static folder in [references/frameworks.md](references/frameworks.md); list the build output to confirm it is there. |
| The URL returns 200 but the check still fails; `curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://DOMAIN/llms.txt` prints `200 text/html` | The host rewrites unknown paths to `index.html`. The file is missing from the build output and the fallback page answered. | Fix the placement as above. The evaluator ignores an `llms.txt` served as HTML and treats an HTML robots.txt as unreadable. |
| robots.txt edits do not show in the served file | The framework, a plugin or the CMS generates robots.txt and replaces the static one. | Remove the static file and set the rules in the generator's configuration. |
| JSON-LD shows in browser dev tools, A4 fails | It is injected by client-side JavaScript or a tag manager. The evaluator reads the fetched HTML and runs no JavaScript. | Render it on the server. `curl -s https://DOMAIN/ \| grep -c 'application/ld+json'` must print 1 or more. |
| A5 passes, with a NOTE that the declared sitemap does not answer | robots.txt names a sitemap path the generator does not write. | Point the `Sitemap:` line at the real path, for example `/sitemap-index.xml`. |
| A6 misses a page that is linked | The link is added by JavaScript, is a deep or dated URL, or the page does not read as that task. | See the nomination rules under A6 in [references/checks.md](references/checks.md). |
| Everything is deployed, the hosted score has not moved | The 24-hour cache. | Step 7. Do not call `check_site` repeatedly. |

## Never

- Never change which crawlers robots.txt allows or blocks without the owner's explicit decision.
- Never add structured data that misdescribes the business or invents ratings, reviews, prices,
  addresses or contact details.
- Never publish an MCP server card, OpenAPI document or UCP profile for something that does not
  exist, or create an empty pricing, docs or support page, to gain points.
- Never touch CDN, WAF, firewall or bot-protection settings, and never try to bypass them.
- Never serve different content to the checker's user agent than to other visitors.
- Never report a score you did not measure. Say which numbers come from `check_site` and which
  are projections from `verify_local.py`.
