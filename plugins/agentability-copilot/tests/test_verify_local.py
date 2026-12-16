"""Tests for skills/make-site-agent-ready/scripts/verify_local.py.

    python3 -m unittest discover -s plugins/agentability-copilot/tests -v

Each test serves a small fixture site from memory with http.server and checks
the result. When the repository's own evaluator can be run (Node.js and tsx
installed with `npm ci`), every fixture is also scored by
scripts/lib/evaluate-site.ts and the two results must agree check by check.
"""

import contextlib
import importlib.util
import io
import json
import shutil
import subprocess
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
SCRIPT = HERE.parent / "skills" / "make-site-agent-ready" / "scripts" / "verify_local.py"
TSX = REPO / "node_modules" / ".bin" / "tsx"
EVALUATOR = REPO / "scripts" / "lib" / "evaluate-site.ts"
DOMAIN = "fixture.test"
PROD = f"https://{DOMAIN}"

spec = importlib.util.spec_from_file_location("verify_local", SCRIPT)
verify_local = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify_local)

WORDS = " ".join(["Acme makes scheduling software for dental clinics and their patients."] * 20)


def page(body, head=""):
    return f"<!doctype html><html><head><title>Acme</title>{head}</head><body>{body}</body></html>"


JSON_LD = ('<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization",'
           '"name":"Acme","url":"https://fixture.test/"}</script>')
LLMS = ("# Acme\n\n> Scheduling software for dental clinics.\n\n## Pages\n\n"
        "- [Pricing](https://fixture.test/pricing): plans and prices\n"
        "- [Docs](https://fixture.test/docs): API reference\n")
NAV = ('<a href="/pricing">Pricing</a> <a href="/contact">Contact</a> '
       '<a href="https://fixture.test/docs">Docs</a> <a href="/privacy">Privacy</a>')
SUBPAGES = {
    "/pricing": page("<h1>Pricing</h1><p>Starter is $19 per month.</p>"),
    "/contact": page("<h1>Contact us</h1><p>Write to hello@fixture.test.</p>"),
    "/docs": page("<h1>Documentation</h1><p>The API reference and SDK.</p>"),
    "/privacy": page("<h1>Privacy</h1><p>How we handle cookies.</p>"),
}
OPEN_ROBOTS = "User-agent: *\nAllow: /\n\nSitemap: https://fixture.test/sitemap.xml\n"
SITEMAP = ('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
           "<url><loc>https://fixture.test/</loc></url></urlset>")


def full_site(**overrides):
    site = {
        "/": page(f"<p>{WORDS}</p>{NAV}", JSON_LD),
        "/robots.txt": ("text/plain", OPEN_ROBOTS),
        "/llms.txt": ("text/plain", LLMS),
        "/sitemap.xml": ("application/xml", SITEMAP),
        **SUBPAGES,
    }
    site.update(overrides)
    return {k: v for k, v in site.items() if v is not None}


def robots_blocking(bots):
    return "".join(f"User-agent: {bot}\nDisallow: /\n\n" for bot in bots)


class Fixture:
    """Serves {path: body | (content_type, body) | (status, content_type, body[, headers])}.
    `fallback` is what every other path gets; None means 404."""

    def __init__(self, routes, fallback=None):
        routes, fb = dict(routes), fallback

        class Handler(BaseHTTPRequestHandler):
            def _send(self, entry):
                if entry is None:
                    entry = (404, "text/plain", "not found")
                if isinstance(entry, str):
                    entry = (200, "text/html; charset=utf-8", entry)
                if len(entry) == 2:
                    entry = (200,) + tuple(entry)
                status, content_type, body = entry[:3]
                extra = entry[3] if len(entry) > 3 else {}
                data = body.encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                for name, value in extra.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self._send(routes.get(self.path.split("?")[0], fb))

            def do_POST(self):  # the evaluator's NLWeb probe; never scored
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                self._send(None)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def reference_available():
    return TSX.exists() and EVALUATOR.exists() and shutil.which("node") is not None


class Reference(unittest.TestCase):
    @unittest.skipUnless(reference_available(), "run `npm ci` at the repository root to compare with the evaluator")
    def test_fixtures_are_compared_with_the_real_evaluator(self):
        self.assertTrue(EVALUATOR.exists())


class Base(unittest.TestCase):
    def run_fixture(self, routes, fallback=None):
        """Score a fixture with the script and, when possible, with the real evaluator."""
        fixture = Fixture(routes, fallback)
        self.addCleanup(fixture.close)
        result = verify_local.evaluate(fixture.url, PROD)
        self.assertNotIn("error", result)
        if reference_available():
            out = subprocess.run(
                [str(TSX), str(HERE / "reference_evaluator.ts"), DOMAIN, fixture.url],
                cwd=REPO, capture_output=True, text=True, timeout=120, check=True)
            ref = json.loads(out.stdout)
            mine = [(c["id"], c["status"], c["points"]) for c in result["checks"]]
            theirs = [(c["id"], c["status"], c["points"]) for c in ref["checks"]]
            self.assertEqual(mine, theirs, "differs from scripts/lib/evaluate-site.ts")
            for key in ("score", "grade", "posture", "paradox", "robotsReadable", "robots"):
                self.assertEqual(result[key], ref[key], f"{key} differs from the evaluator")
        return result, fixture

    def check(self, result, cid):
        return next(c for c in result["checks"] if c["id"] == cid)

    def assertCheck(self, result, cid, status, points):
        c = self.check(result, cid)
        self.assertEqual((c["status"], c["points"]), (status, points), c["detail"])


class FullSite(Base):
    def test_every_core_check_passes(self):
        result, _ = self.run_fixture(full_site())
        for cid, points in (("A1", 15), ("A2", 15), ("A3", 25), ("A4", 15), ("A5", 10), ("A6", 20)):
            self.assertCheck(result, cid, "pass", points)
        for cid in ("B1", "B2", "B3"):
            self.assertCheck(result, cid, "skip", 0)
        self.assertEqual((result["score"], result["grade"], result["posture"]), (100, "A", "open"))
        self.assertFalse(result["paradox"])

    def test_bonus_files_pass_and_total_is_capped_at_100(self):
        result, _ = self.run_fixture(full_site(**{
            "/.well-known/mcp/server-card.json": ("application/json", '{"name":"acme"}'),
            "/openapi.json": ("application/json", '{"openapi":"3.1.0","info":{"title":"Acme","version":"1"},"paths":{}}'),
            "/.well-known/ucp": ("application/json", '{"ucp":{"version":"2026-01-11","services":{}}}'),
        }))
        for cid in ("B1", "B2", "B3"):
            self.assertCheck(result, cid, "pass", 5)
        self.assertEqual(result["score"], 100)

    def test_old_mcp_path_and_json_that_is_not_openapi(self):
        result, _ = self.run_fixture(full_site(**{
            "/.well-known/mcp.json": ("application/json", '{"name":"acme"}'),
            "/.well-known/openapi.json": ("application/json", '{"title":"not a spec"}'),
            "/.well-known/ucp.json": ("application/json", '{"version":"1"}'),
        }))
        self.assertCheck(result, "B1", "pass", 5)
        self.assertCheck(result, "B2", "skip", 0)
        self.assertCheck(result, "B3", "skip", 0)


class BareAndSpa(Base):
    def test_bare_site(self):
        sixty = " ".join(["word"] * 60)
        result, _ = self.run_fixture({"/": page(f"<p>{sixty}</p>")})
        self.assertCheck(result, "A1", "fail", 0)
        self.assertCheck(result, "A2", "pass", 15)  # no robots.txt is scored as no rules
        self.assertFalse(result["robotsReadable"])
        self.assertCheck(result, "A3", "warn", 12)
        self.assertCheck(result, "A4", "fail", 0)
        self.assertCheck(result, "A5", "fail", 0)
        self.assertCheck(result, "A6", "fail", 0)
        self.assertEqual((result["score"], result["grade"]), (27, "F"))

    def test_spa_fallback_serves_index_html_for_every_path(self):
        shell = page('<div id="root"></div><script src="/assets/app.js"></script>')
        result, _ = self.run_fixture({"/": shell}, fallback=(200, "text/html; charset=utf-8", shell))
        self.assertCheck(result, "A1", "fail", 0)
        self.assertTrue(any("served as HTML" in n and n.startswith("A1") for n in result["notes"]))
        self.assertFalse(result["robotsReadable"])
        self.assertIn("a web page was served in its place", self.check(result, "A2")["detail"])
        self.assertCheck(result, "A3", "fail", 0)
        self.assertCheck(result, "A5", "pass", 10)  # the evaluator accepts any body containing "<"
        self.assertTrue(any(n.startswith("A5") and "fallback page" in n for n in result["notes"]))
        for cid in ("B1", "B2", "B3"):
            self.assertCheck(result, cid, "skip", 0)

    def test_content_only_after_client_side_rendering(self):
        shell = page('<div id="app"></div><script>render({"@type":"Organization"})</script>')
        result, _ = self.run_fixture(full_site(**{"/": shell}))
        self.assertCheck(result, "A3", "fail", 0)
        self.assertCheck(result, "A4", "fail", 0)
        self.assertCheck(result, "A6", "fail", 0)
        self.assertIn("no readable page", self.check(result, "A6")["detail"])


class LlmsTxt(Base):
    def test_thin_llms_txt_gets_half(self):
        result, _ = self.run_fixture(full_site(**{"/llms.txt": ("text/plain", "# Acme\nhttps://fixture.test/")}))
        self.assertCheck(result, "A1", "warn", 7)

    def test_long_llms_txt_without_links_gets_half(self):
        result, _ = self.run_fixture(full_site(**{"/llms.txt": ("text/plain", "Acme sells things. " * 20)}))
        self.assertCheck(result, "A1", "warn", 7)

    def test_llms_txt_as_markdown_content_type_passes(self):
        result, _ = self.run_fixture(full_site(**{"/llms.txt": ("text/markdown; charset=utf-8", LLMS)}))
        self.assertCheck(result, "A1", "pass", 15)

    def test_llms_txt_served_as_html_is_ignored(self):
        result, _ = self.run_fixture(full_site(**{"/llms.txt": ("text/html", LLMS)}))
        self.assertCheck(result, "A1", "fail", 0)


class Robots(Base):
    def test_six_of_eight_blocked_is_closed_by_policy(self):
        bots = verify_local.AI_BOTS[:6]
        result, _ = self.run_fixture(full_site(**{"/robots.txt": ("text/plain", robots_blocking(bots))}))
        self.assertCheck(result, "A2", "fail", 0)
        self.assertEqual((result["posture"], result["grade"]), ("closed", "Closed by policy"))
        self.assertTrue(result["paradox"])
        self.assertEqual(result["score"], 85)  # everything but A2's 15 points
        self.assertCheck(result, "A5", "pass", 10)

    def test_five_blocked_is_selective(self):
        bots = verify_local.AI_BOTS[:5]
        result, _ = self.run_fixture(full_site(**{"/robots.txt": ("text/plain", robots_blocking(bots))}))
        self.assertCheck(result, "A2", "warn", 8)
        self.assertEqual(result["posture"], "selective")
        self.assertTrue(result["paradox"])

    def test_one_blocked_is_selective_without_paradox(self):
        result, _ = self.run_fixture(full_site(**{"/robots.txt": ("text/plain", robots_blocking(["CCBot"]))}))
        self.assertCheck(result, "A2", "warn", 8)
        self.assertFalse(result["paradox"])

    def test_two_blocked_without_llms_txt_is_not_a_paradox(self):
        result, _ = self.run_fixture(full_site(**{
            "/robots.txt": ("text/plain", robots_blocking(["CCBot", "GPTBot"])), "/llms.txt": None}))
        self.assertFalse(result["paradox"])

    def test_wildcard_disallow_blocks_all_but_named_groups(self):
        robots = "User-agent: *\nDisallow: /\n\nUser-agent: ChatGPT-User\nUser-agent: Claude-User\nAllow: /\n"
        result, _ = self.run_fixture(full_site(**{"/robots.txt": ("text/plain", robots)}))
        blocked = [p["bot"] for p in result["robots"] if p["policy"] == "blocked"]
        self.assertEqual(len(blocked), 6)
        self.assertNotIn("Claude-User", blocked)
        self.assertEqual(result["posture"], "closed")

    def test_partial_disallow_is_not_blocked(self):
        robots = "User-agent: GPTBot\nDisallow: /private/\n\nUser-agent: *\nDisallow:\n"
        result, _ = self.run_fixture(full_site(**{"/robots.txt": ("text/plain", robots)}))
        self.assertEqual(result["robots"][0], {"bot": "GPTBot", "policy": "partial"})
        self.assertCheck(result, "A2", "pass", 15)

    def test_parse_robots_details(self):
        policies, sitemaps = verify_local.parse_robots(
            "# comment\nUSER-AGENT: gptbot # inline\nDisallow: /\nAllow: /\n"
            "User-agent: ClaudeBot\nDisallow: / \nsitemap: https://a.test/s.xml\n")
        by_bot = {p["bot"]: p["policy"] for p in policies}
        self.assertEqual(by_bot["GPTBot"], "allowed")   # Allow: / overrides Disallow: /
        self.assertEqual(by_bot["ClaudeBot"], "blocked")
        self.assertEqual(by_bot["CCBot"], "allowed")
        self.assertEqual(sitemaps, ["https://a.test/s.xml"])
        self.assertEqual(verify_local.CLOSED_AT, 6)


class Homepage(Base):
    def test_invalid_json_ld_gets_half(self):
        bad = '<script type="application/ld+json">{"@type": "Organization",}</script>'
        result, _ = self.run_fixture(full_site(**{"/": page(f"<p>{WORDS}</p>{NAV}", bad)}))
        self.assertCheck(result, "A4", "warn", 7)

    def test_one_valid_block_after_an_invalid_one_passes(self):
        head = '<script type="application/ld+json">{oops}</script>' + JSON_LD
        result, _ = self.run_fixture(full_site(**{"/": page(f"<p>{WORDS}</p>{NAV}", head)}))
        self.assertCheck(result, "A4", "pass", 15)

    def test_nan_is_not_json(self):
        bad = '<script type="application/ld+json">{"ratingValue": NaN}</script>'
        result, _ = self.run_fixture(full_site(**{"/": page(f"<p>{WORDS}</p>{NAV}", bad)}))
        self.assertCheck(result, "A4", "warn", 7)

    def test_homepage_403_is_a_wall(self):
        result, _ = self.run_fixture(full_site(**{"/": (403, "text/html", page("<h1>Forbidden</h1>"))}))
        self.assertCheck(result, "A3", "fail", 0)
        self.assertEqual(self.check(result, "A3")["detail"], verify_local.WALL_DETAIL)
        self.assertCheck(result, "A6", "fail", 0)
        self.assertIn("returned 403", self.check(result, "A6")["detail"])

    def test_challenge_page_with_status_200_is_a_wall(self):
        challenge = page(f"<h1>Just a moment...</h1><p>{WORDS}</p>")
        result, _ = self.run_fixture(full_site(**{"/": challenge}))
        self.assertCheck(result, "A3", "fail", 0)
        self.assertEqual(self.check(result, "A3")["detail"], verify_local.WALL_DETAIL)

    def test_redirect_is_followed(self):
        site = full_site()
        site["/home"] = site["/"]
        site["/"] = (302, "text/html", "", {"Location": "/home", "Set-Cookie": "region=eu; Path=/"})
        result, _ = self.run_fixture(site)
        self.assertCheck(result, "A3", "pass", 25)
        self.assertCheck(result, "A4", "pass", 15)

    def test_redirect_without_a_location_is_a_wall(self):
        result, _ = self.run_fixture(full_site(**{"/": (302, "text/html", "")}))
        self.assertCheck(result, "A3", "fail", 0)


class Sitemap(Base):
    def test_declared_in_robots_only(self):
        result, _ = self.run_fixture(full_site(**{"/sitemap.xml": None}))
        self.assertCheck(result, "A5", "pass", 10)  # the declaration is not fetched by the evaluator
        self.assertTrue(any(n.startswith("A5") and "gets nothing" in n for n in result["notes"]))

    def test_served_but_not_declared(self):
        result, _ = self.run_fixture(full_site(**{"/robots.txt": ("text/plain", "User-agent: *\nAllow: /\n")}))
        self.assertCheck(result, "A5", "pass", 10)

    def test_neither(self):
        result, _ = self.run_fixture(full_site(**{
            "/robots.txt": ("text/plain", "User-agent: *\nAllow: /\n"), "/sitemap.xml": None}))
        self.assertCheck(result, "A5", "fail", 0)


class Tasks(Base):
    def home(self, links):
        return page(f"<p>{WORDS}</p>{links}", JSON_LD)

    def test_third_party_hosts_assets_and_articles_do_not_count(self):
        links = ('<link href="https://fonts.googleapis.com/css2?family=Inter">'
                 '<a href="/api/bundle.min.js">bundle</a>'
                 '<a href="/blog/2026/10/our-new-pricing-plans-explained">News</a>'
                 '<a href="https://docs.example.org/">Docs</a>')
        result, _ = self.run_fixture(full_site(**{"/": self.home(links)}))
        self.assertCheck(result, "A6", "fail", 0)

    def test_missing_page_is_not_credited(self):
        links = '<a href="/pricing">Pricing</a><a href="/kontakt">Kontakt</a><a href="/privacy">Privacy</a>'
        result, _ = self.run_fixture(full_site(**{"/": self.home(links)}))
        self.assertCheck(result, "A6", "warn", 10)
        self.assertIn("support/contact (/kontakt)", self.check(result, "A6")["detail"])

    def test_page_that_does_not_read_as_pricing_is_rejected(self):
        links = '<a href="/plans">Plans</a>'
        result, _ = self.run_fixture(full_site(**{
            "/": self.home(links), "/plans": page("<h1>Floor layouts</h1><p>Open and closed offices.</p>")}))
        self.assertCheck(result, "A6", "fail", 0)

    def test_title_echoing_the_word_confirms(self):
        links = '<a href="/yhteystiedot">Ota yhteytta</a>'
        result, _ = self.run_fixture(full_site(**{
            "/": self.home(links),
            "/yhteystiedot": "<html><head><title>Yhteystiedot | Acme</title></head><body>Tervetuloa</body></html>"}))
        self.assertCheck(result, "A6", "fail", 5)

    def test_link_owned_by_another_category(self):
        links = '<a href="/help/terms">Terms</a>'
        result, _ = self.run_fixture(full_site(**{
            "/": self.home(links), "/help/terms": page("<h1>Terms</h1><p>Terms of service. Contact us.</p>")}))
        self.assertCheck(result, "A6", "fail", 5)
        detail = self.check(result, "A6")["detail"]
        self.assertIn("Reached from homepage: legal/privacy (/help/terms).", detail)
        self.assertIn("support/contact (/help/terms)", detail)

    def test_blocked_link_counts_unverified(self):
        links = '<a href="/pricing">Pricing</a><a href="/support">Support</a>'
        result, _ = self.run_fixture(full_site(**{
            "/": self.home(links), "/support": (403, "text/html", "no")}))
        self.assertCheck(result, "A6", "warn", 10)

    def test_link_text_fallback_needs_a_long_word(self):
        links = '<a href="/p?id=7">Documentation</a><a href="/p?id=8">Help</a>'
        result, _ = self.run_fixture(full_site(**{"/": self.home(links)}))
        self.assertCheck(result, "A6", "fail", 5)
        self.assertIn("docs/api", self.check(result, "A6")["detail"])

    def test_subdomain_links_are_the_sites_own(self):
        self.assertEqual(verify_local.root_domain("help.shop.example.co.uk"), "example.co.uk")
        self.assertEqual(verify_local.root_domain("www.Example.com"), "example.com")
        self.assertEqual(verify_local.root_domain("docs.example.com"), "example.com")

    def test_three_of_four_passes(self):
        links = '<a href="/pricing">Pricing</a><a href="/contact">Contact</a><a href="/privacy">Privacy</a>'
        result, _ = self.run_fixture(full_site(**{"/": self.home(links)}))
        self.assertCheck(result, "A6", "pass", 15)
        self.assertEqual(result["score"], 95)


class BundledAssets(Base):
    """The templates in assets/ must satisfy the checks they are offered for."""

    ASSETS = SCRIPT.parents[1] / "assets"

    def asset(self, name):
        return (self.ASSETS / name).read_text(encoding="utf-8").replace("example.com", DOMAIN)

    def site(self, robots):
        head = self.asset("organization-jsonld.html")
        return full_site(**{
            "/": page(f"<p>{WORDS}</p>{NAV}", head),
            "/llms.txt": ("text/plain", self.asset("llms.txt")),
            "/robots.txt": ("text/plain", "User-agent: *\nDisallow: /\n\n" + self.asset(robots)),
            "/sitemap.xml": ("application/xml", self.asset("sitemap.xml")),
            "/.well-known/mcp/server-card.json": ("application/json", self.asset("mcp-server-card.json")),
        })

    def test_templates_pass_with_the_allow_block(self):
        result, _ = self.run_fixture(self.site("robots-allow-ai.txt"))
        for cid, points in (("A1", 15), ("A2", 15), ("A4", 15), ("A5", 10), ("B1", 5)):
            self.assertCheck(result, cid, "pass", points)
        self.assertEqual(result["posture"], "open")
        self.assertEqual(result["notes"], [])

    def test_training_only_block_is_selective_with_five_blocked(self):
        result, _ = self.run_fixture(self.site("robots-block-training-only.txt"))
        blocked = [p["bot"] for p in result["robots"] if p["policy"] == "blocked"]
        self.assertEqual(blocked, ["GPTBot", "ClaudeBot", "PerplexityBot", "Google-Extended", "CCBot"])
        self.assertCheck(result, "A2", "warn", 8)
        self.assertEqual(result["posture"], "selective")
        self.assertTrue(result["paradox"])

    def test_json_assets_parse(self):
        json.loads(self.asset("mcp-server-card.json"))
        block = self.asset("organization-jsonld.html")
        data = json.loads(block[block.index("<script"):].split(">", 1)[1].rsplit("</script>", 1)[0])
        self.assertEqual(data["@context"], "https://schema.org")


class CommandLine(unittest.TestCase):
    def run_cli(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = verify_local.main(list(args))
        return code, out.getvalue()

    def serve(self, routes, fallback=None):
        fixture = Fixture(routes, fallback)
        self.addCleanup(fixture.close)
        return fixture.url

    def test_exit_zero_and_report_when_everything_passes(self):
        code, out = self.run_cli(self.serve(full_site()), "--production-origin", PROD)
        self.assertEqual(code, 0, out)
        self.assertIn("A1  PASS  15/15", out)
        self.assertIn("Projected score: 100/100, grade A, posture open", out)
        self.assertIn("RESULT: PASS (A1, A2, A3, A4, A5, A6)", out)

    def test_exit_one_names_the_failed_checks(self):
        url = self.serve(full_site(**{"/llms.txt": None, "/robots.txt": ("text/plain", robots_blocking(["GPTBot"]))}))
        code, out = self.run_cli(url, "--production-origin", PROD)
        self.assertEqual(code, 1)
        self.assertIn("RESULT: FAIL (A1, A2)", out)
        self.assertIn("A1  FAIL   0/15", out)

    def test_skip_leaves_a_check_out_of_the_gate(self):
        url = self.serve(full_site(**{"/robots.txt": ("text/plain", robots_blocking(verify_local.AI_BOTS))}))
        code, out = self.run_cli(url, "--production-origin", PROD, "--skip", "A2")
        self.assertEqual(code, 0, out)
        self.assertIn("(not gated)", out)
        self.assertIn("grade Closed by policy", out)
        self.assertIn("8 of 8 crawlers blocked", out)

    def test_bonus_check_can_be_gated(self):
        code, out = self.run_cli(self.serve(full_site()), "--production-origin", PROD, "--checks", "A1,B2")
        self.assertEqual(code, 1)
        self.assertIn("RESULT: FAIL (B2)", out)

    def test_json_output(self):
        code, out = self.run_cli(self.serve(full_site()), "--production-origin", PROD, "--json")
        data = json.loads(out)
        self.assertEqual((code, data["score"], data["failed"]), (0, 100, []))

    def test_unreachable_server_exits_two(self):
        code, out = self.run_cli("http://127.0.0.1:9")
        self.assertEqual(code, 2)
        self.assertIn("homepage unreachable", out)

    def test_without_production_origin_relative_links_work(self):
        home = page(f"<p>{WORDS}</p>" + NAV.replace("https://fixture.test/docs", "/docs"), JSON_LD)
        code, out = self.run_cli(self.serve(full_site(**{"/": home})))
        self.assertEqual(code, 0, out)

    def test_script_runs_as_a_program(self):
        done = subprocess.run(["python3", str(SCRIPT), self.serve(full_site()), "--production-origin", PROD],
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)


if __name__ == "__main__":
    unittest.main()
