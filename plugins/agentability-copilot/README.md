# Agentability for GitHub Copilot

Find out why AI agents cannot use your website, and fix it in the site's own repository.

[Agentability](https://agentability.org) scores a public site from 0 to 100 on nine checks: an
`llms.txt`, what robots.txt tells AI crawlers, whether the homepage can be read without running
JavaScript, structured data, a sitemap, whether pricing, support, docs and legal pages can be
reached, and three optional bonuses. The hosted check tells you the score. This plugin does the
work that follows, in GitHub Copilot's agent mode in VS Code or in Copilot CLI.

## The skill: `make-site-agent-ready`

Open the repository that builds your site and ask, for example:

> Make this site usable by AI agents.

> Our Agentability score is 40. Find out why and fix what you can here.

The skill then:

1. Finds the deployed domain from the repository (a `CNAME` file, the framework's site setting,
   `package.json`, hosting files) and identifies the framework.
2. Measures the live site once with the hosted check.
3. Tells apart what the repository can fix from what it cannot. When the CDN, firewall or bot
   protection turns the checker away, it says so, names where such a rule usually lives, and
   leaves it to you.
4. Asks you before touching AI crawler rules, and tells you what each choice costs. Blocking
   crawlers is a legitimate position; the skill then optimises everything else.
5. Fixes each failed check where your framework serves it: Next.js, Astro, SvelteKit, Nuxt,
   Docusaurus, Vite, Angular, Hugo, Jekyll, Eleventy or a plain static site.
6. Verifies the local build with `scripts/verify_local.py` before you deploy, and tells you how to
   get a fresh score afterwards despite the 24-hour cache.

`verify_local.py` is a port of the open-source evaluator
([`scripts/lib/evaluate-site.ts`](https://github.com/khalidsaidi/agentability/blob/main/scripts/lib/evaluate-site.ts)).
It requests the same paths and applies the same pass conditions against a server on your machine:

```bash
python3 skills/make-site-agent-ready/scripts/verify_local.py http://localhost:3000 --production-origin https://example.com
```

It prints PASS or FAIL with the reason and the projected points for each check, and exits
non-zero when a check you asked for fails.

## What is in the plugin

| Part | What it is |
|---|---|
| `skills/make-site-agent-ready/SKILL.md` | The procedure. |
| `skills/make-site-agent-ready/references/` | The exact pass condition and fix for each check; where files go in each framework. |
| `skills/make-site-agent-ready/assets/` | Templates: `llms.txt`, two robots.txt blocks, JSON-LD, a sitemap, an MCP server card, how to publish an existing OpenAPI document. |
| `skills/make-site-agent-ready/scripts/verify_local.py` | The local verifier. |
| `mcp.json` | The hosted Agentability MCP server, `https://agentability.org/mcp`. Read-only, no account or key. |

The MCP server has three tools: `check_site` (a live check), `lookup_index` (a site's place in the
weekly Index of the most-visited sites) and `get_findings` (the Index's headline numbers). The
skill uses `check_site`.

There are no hooks, no agents and no background processes.

## Requirements

- A repository that builds a website deployed on a public domain.
- Python 3.8 or later for `verify_local.py`. It uses only the standard library.
- Whatever your site already needs to build and serve locally.

## What it never does

- It never changes which AI crawlers your robots.txt allows or blocks unless you decide it.
- It never adds structured data that misdescribes your business.
- It never publishes an MCP server card, an OpenAPI document or a UCP profile for something that
  does not exist, to collect bonus points.
- It never touches CDN, WAF, firewall or bot-protection settings, and never tries to get around
  them.
- It never deploys unless you ask.

## What leaves your machine

- **To agentability.org:** the public domain name you ask it to check, sent to
  `https://agentability.org/mcp`. Nothing else: no file, no code and no content from your
  repository. Agentability then requests public pages of that domain from its own servers, as any
  visitor could. Results are cached for 24 hours, and each client gets 10 checks an hour.
  [Privacy policy](https://agentability.org/privacy/).
- **`verify_local.py`** sends requests only to the address you give it, normally a server on your
  own machine. Two exceptions, both the evaluator's own behaviour: homepage links to another
  subdomain of your site are fetched where they point, and if your `llms.txt` names an
  `https://mcp.` host, that host is asked whether it answers. The script sends nothing to
  agentability.org.

## Tests

```bash
python3 -m unittest discover -s plugins/agentability-copilot/tests -v
```

The tests serve small fixture sites with `http.server` and check each result. After `npm ci` at
the repository root they also score every fixture with the real evaluator and require the two to
agree check by check; without Node.js that comparison is skipped and the rest still runs.

## Support and license

Questions and problems: [agentability.org/support](https://agentability.org/support/) or the
[issue tracker](https://github.com/khalidsaidi/agentability/issues). Apache License 2.0.
