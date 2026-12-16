#!/usr/bin/env python3
"""Apply the Agentability checks to a site you are serving locally.

    python3 verify_local.py http://localhost:3000
    python3 verify_local.py http://localhost:4321 --production-origin https://example.com
    python3 verify_local.py http://localhost:8080 --skip A2 --checks A1,A4,A5,A6

Standard library only (Python 3.8+). It requests the same paths as the
Agentability evaluator and applies the same pass conditions, so a result here
predicts what `check_site` will report once the same files are deployed.

This is a port of scripts/lib/evaluate-site.ts in
https://github.com/khalidsaidi/agentability. Each function names the lines it
mirrors (line numbers as of plugin version 1.1.0):

    http_get            get()                 lines 126-174
    strip_to_text       stripToText()         lines 176-185
    looks_like_bot_wall looksLikeBotWall()    lines 195-204
    parse_robots        parseRobots()         lines 206-251
    grade_for           gradeFor()            lines 287-294
    evaluate            evaluateSite()        lines 398-969
      A1 439-454, A2 456-477, A3 479-493, A4 495-518, A5 520-529,
      A6 531-815, B1 817-876, B2 878-900, B3 902-945, total 948-949
    root_domain         rootDomain()          scripts/lib/domains.ts lines 4-9

Where this script departs from the evaluator, on purpose:

  * The evaluator always requests https://<domain>. This script requests the
    base URL you give it. With --production-origin, homepage links are read as
    the evaluator would read them on the deployed site, and links to that
    origin are fetched from the local server instead.
  * NLWeb detection is left out. The evaluator reports it and never scores it.
  * Lines marked NOTE are extra observations. They never change the points.

A local server has no CDN, WAF or bot protection in front of it. A pass for A3
here says the HTML is readable; it cannot say the deployed site lets a plain
request through.

Exit status: 0 when every targeted check passes, 1 when one does not, 2 when
the homepage could not be fetched or the arguments are wrong.
"""

from __future__ import annotations

import argparse
import gzip
import json
import re
import socket
import ssl
import sys
import urllib.error
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote, urljoin, urlsplit

# evaluate-site.ts lines 68-71, 102
UA = "AgentabilityBot/2.0 (+https://agentability.org/methodology)"
FETCH_TIMEOUT_S = 15
MAX_REDIRECTS = 12
MAX_BODY_BYTES = 2 * 1024 * 1024

# evaluate-site.ts lines 80-87
AI_BOTS = [
    "GPTBot", "ClaudeBot", "PerplexityBot", "Google-Extended", "CCBot",
    "Claude-User", "ChatGPT-User", "Perplexity-User",
]
CLOSED_AT = -(-(len(AI_BOTS) * 2) // 3)  # Math.ceil(n * 2 / 3): 6 of 8

# evaluate-site.ts line 190
WALL_DETAIL = "A bot challenge page blocks plain fetches — agents see a wall, not your content."

# JavaScript's \s and String.prototype.trim() whitespace. Python's \s differs
# slightly (it has \x1c-\x1f and \x85, and lacks ﻿).
_WS = "\t\n\x0b\x0c\r    -     　﻿"
_WS_CHARS = (
    "\t\n\x0b\x0c\r          "
    "        　﻿"
)
# JavaScript's \b is ASCII-only; Python's is Unicode-aware. These lookarounds
# are \b written out for the positions where the pattern has a word character.
_B_BEFORE = r"(?<![A-Za-z0-9_])"
_B_AFTER = r"(?![A-Za-z0-9_])"


def js_trim(value: str) -> str:
    return value.strip(_WS_CHARS)


# ---------------------------------------------------------------- fetching

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # follow redirects by hand
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


class Fetched:
    def __init__(self, status=0, text="", content_type="", reason=None):
        self.status = status
        self.ok = 200 <= status <= 299
        self.text = text
        self.content_type = content_type
        self.reason = reason


def _read_capped(response) -> bytes:
    encoding = (response.headers.get("Content-Encoding") or "").lower()
    raw = response.read(MAX_BODY_BYTES + 1)
    try:
        if "gzip" in encoding:
            raw = zlib.decompressobj(16 + zlib.MAX_WBITS).decompress(raw, MAX_BODY_BYTES)
        elif "deflate" in encoding:
            try:
                raw = zlib.decompressobj().decompress(raw, MAX_BODY_BYTES)
            except zlib.error:
                raw = zlib.decompressobj(-zlib.MAX_WBITS).decompress(raw, MAX_BODY_BYTES)
    except (zlib.error, gzip.BadGzipFile):
        pass
    return raw[:MAX_BODY_BYTES]


def http_get(url: str, accept: str = "*/*") -> Fetched:
    """Mirror of get(), lines 126-174: the evaluator's user agent, redirects
    followed by hand with cookies carried forward, at most 12 hops, 15 seconds,
    the first 2 MB of the body. Status 0 means no HTTP answer at all."""
    target = url
    jar = {}
    try:
        response = None
        for hop in range(MAX_REDIRECTS + 1):
            headers = {
                "User-Agent": UA,
                "Accept": accept,
                # Node's fetch adds these to every request.
                "Accept-Encoding": "gzip, deflate",
                "Accept-Language": "*",
                "Sec-Fetch-Mode": "cors",
            }
            if jar:
                headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in jar.items())
            request = urllib.request.Request(target, headers=headers, method="GET")
            try:
                response = _OPENER.open(request, timeout=FETCH_TIMEOUT_S)
            except urllib.error.HTTPError as error:
                response = error  # any non-2xx answer, 3xx included
            for set_cookie in response.headers.get_all("Set-Cookie") or []:
                m = re.match(r"([^=]+)=([^;]*)", set_cookie)
                if m:
                    jar[m.group(1)] = m.group(2)
            status = response.status if hasattr(response, "status") else response.code
            location = response.headers.get("Location")
            if 300 <= status < 400 and location:
                if hop == MAX_REDIRECTS:
                    response.close()
                    return Fetched(reason="redirect-loop")
                response.close()
                target = urljoin(target, location)
                continue
            break
        content_type = response.headers.get("Content-Type") or ""
        body = _read_capped(response)
        response.close()
        text = body.decode("utf-8", "replace")
        if text.startswith("﻿"):
            text = text[1:]  # TextDecoder drops a leading byte-order mark
        return Fetched(status, text, content_type)
    except Exception as error:  # noqa: BLE001 - every failure is "no answer"
        cause = getattr(error, "reason", error)
        if isinstance(cause, socket.gaierror):
            reason = "offline"
        elif isinstance(cause, ssl.SSLError):
            reason = "tls"
        elif isinstance(cause, (socket.timeout, TimeoutError)):
            reason = "timeout"
        else:
            reason = "refused"
        return Fetched(reason=reason)


# ------------------------------------------------------------ text helpers

def strip_to_text(html: str) -> str:
    """Mirror of stripToText(), lines 176-185."""
    out = re.sub(r"<script[\s\S]*?</script>", " ", html, flags=re.I)
    out = re.sub(r"<style[\s\S]*?</style>", " ", out, flags=re.I)
    out = re.sub(r"<noscript[\s\S]*?</noscript>", " ", out, flags=re.I)
    out = re.sub(r"<[^>]+>", " ", out)
    out = re.sub(r"&[a-z#0-9]+;", " ", out, flags=re.I)
    out = re.sub(f"[{_WS}]+", " ", out)
    return js_trim(out)


def looks_like_bot_wall(html: str) -> bool:
    """Mirror of looksLikeBotWall(), lines 195-204."""
    h = html.lower()
    return any(marker in h for marker in (
        "just a moment",
        "enable javascript and cookies",
        "checking your browser",
        "cf-challenge",
        "attention required",
    ))


def parse_robots(robots_txt: str):
    """Mirror of parseRobots(), lines 206-251. For each crawler the most
    specific user-agent group applies (an exact name beats *), and only a
    Disallow of exactly "/" counts as blocked."""
    lines = [js_trim(re.sub(r"#.*$", "", line)) for line in re.split(r"\r?\n", robots_txt)]
    groups = []
    current = None
    last_was_agent = False
    sitemaps = []
    for line in lines:
        raw_key, sep, rest = line.partition(":")
        if not sep:
            continue
        key = js_trim(raw_key).lower()
        value = js_trim(rest)
        if key == "sitemap" and value:
            sitemaps.append(value)
        if key == "user-agent":
            if current is None or not last_was_agent:
                current = {"agents": [], "disallow": [], "allow": []}
                groups.append(current)
            current["agents"].append(value.lower())
            last_was_agent = True
        elif current is not None and key in ("disallow", "allow"):
            current[key].append(value)
            last_was_agent = False
        else:
            last_was_agent = False

    policies = []
    for bot in AI_BOTS:
        lower = bot.lower()
        specific = [g for g in groups if lower in g["agents"]]
        wildcard = [g for g in groups if "*" in g["agents"]]
        applicable = specific or wildcard
        if not applicable:
            policies.append({"bot": bot, "policy": "allowed"})
            continue
        disallows = [d for g in applicable for d in g["disallow"]]
        allows_root = any(a in ("/", "") for g in applicable for a in g["allow"])
        blocks_root = "/" in disallows
        if blocks_root and not allows_root:
            policy = "blocked"
        elif any(d and d != "/" for d in disallows):
            policy = "partial"
        else:
            policy = "allowed"
        policies.append({"bot": bot, "policy": policy})
    return policies, sitemaps


def grade_for(score: int, posture: str) -> str:
    """Mirror of gradeFor(), lines 287-294."""
    if posture == "closed":
        return "Closed by policy"
    for floor, grade in ((85, "A"), (70, "B"), (55, "C"), (40, "D")):
        if score >= floor:
            return grade
    return "F"


_TWO_PART_TLD = re.compile(r"\.(co|com|org|net|gov|ac|edu)\.[a-z]{2}$")


def root_domain(host: str) -> str:
    """Mirror of rootDomain(), scripts/lib/domains.ts lines 4-9."""
    h = re.sub(r"^https?://", "", host.lower()).split("/")[0].split("?")[0]
    h = re.sub(r"^www\.", "", h)
    parts = h.split(".")
    return ".".join(parts[-(3 if _TWO_PART_TLD.search(h) else 2):])


def _strict_json(text: str):
    """JSON.parse: unlike json.loads, it rejects NaN and Infinity."""
    def refuse(name):
        raise ValueError(f"{name} is not JSON")
    return json.loads(text, parse_constant=refuse)


class _Url:
    """The parts of a WHATWG URL that A6 reads: hostname, pathname, search."""

    def __init__(self, raw: str, base: str):
        cleaned = re.sub(r"[\t\n\r]", "", raw.strip("".join(map(chr, range(0x21)))))
        joined = urljoin(base, cleaned.replace("\\", "/"))
        parts = urlsplit(joined)
        self.scheme = parts.scheme.lower()
        self.hostname = (parts.hostname or "").lower()
        self.netloc = parts.netloc.lower()
        _ = parts.port  # raises ValueError on a malformed port, as new URL() throws
        segments = []
        for seg in parts.path.split("/"):
            if seg == "..":
                if len(segments) > 1:
                    segments.pop()
            elif seg != ".":
                segments.append(seg)
        path = "/".join(segments)
        if not path.startswith("/"):
            path = "/" + path
        self.pathname = quote(path, safe="/%:@!$&'()*+,;=~-._")
        self.search = "?" + quote(parts.query, safe="/%:@!$&'()*+,;=~-._?") if parts.query else ""
        self.href = f"{self.scheme}://{self.netloc}{self.pathname}{self.search}"


# evaluate-site.ts lines 543-574
TASK_WORDS = [
    ("pricing", [
        "pricing", "prices", "price", "plans", "tarif", "tarifs", "tarife", "preise", "preis",
        "precios", "precio", "prezzi", "prezzo", "priser", "prijzen", "cennik", "abonnements",
        "abonnemang", "hinnasto", "hinnat", "priser", "precos",
        "rates", "fees", "taxas", "tarifas", "tasas", "taux", "tassi"]),
    ("support/contact", [
        "contact", "contacts", "support", "help", "helpdesk", "kontakt", "kontakta", "contacto",
        "contatti", "contato", "kontakty", "assistance", "assistenza", "ayuda", "hilfe", "hjalp",
        "customer-service", "kundservice", "kundtjanst", "iletisim", "yhteystiedot", "yhteystieto",
        "asiakaspalvelu", "kundeservice", "obsluga-klienta", "atendimento", "servicio-al-cliente"]),
    ("docs/api", [
        "docs", "doc", "documentation", "documentatie", "dokumentation", "developer", "developers",
        "api", "apis", "api-docs", "devcenter", "utvecklare", "entwickler"]),
    ("legal/privacy", [
        "privacy", "privacidad", "privacidade", "privacy-policy", "integritetspolicy", "integritet",
        "terms", "tos", "legal", "impressum", "datenschutz", "mentions-legales", "villkor", "vilkar",
        "allmanna-villkor", "privatlivspolitik", "cgu", "cgv", "termini", "terminos", "regulamin",
        "voorwaarden", "kvkk", "tietosuoja", "kayttoehdot", "personvern", "privatliv"]),
]

# evaluate-site.ts lines 704-717
CONFIRM = {
    "pricing": re.compile(
        r"(\$|€|£|¥|" + _B_BEFORE + r"price|" + _B_BEFORE + r"pricing|" + _B_BEFORE + r"plans?" + _B_AFTER
        + r"|per month|/mo" + _B_AFTER + r"|kostenlos|preis|tarif|precio|prezzo|kr" + _B_AFTER
        + r"|gratis|free tier|abonnement)", re.I),
    "support/contact": re.compile(
        r"(contact ?(us|form)?|kontakt|contacto|contatta|yhteystiedot|help ?cent|helpdesk"
        r"|customer (service|support|care)|kundtjanst|asiakaspalvelu|service ?client|e-?mail"
        r"|@[a-z0-9.-]+\.[a-z]{2,}|telefon|phone|\+[0-9][0-9 ()-]{6,}|live ?chat|raise a ticket"
        r"|support ?ticket)", re.I),
    "docs/api": re.compile(
        r"(api|endpoint|documentation|documentación|developer|sdk|reference|authentication|curl |http request)",
        re.I),
    "legal/privacy": re.compile(
        r"(privacy|privacidad|privacidade|cookie|terms|términos|terminos|condiciones|condições|gdpr"
        r"|datenschutz|impressum|personuppgift|tietosuoja|käyttöehdot|rgpd|mentions légales"
        r"|processing of personal)", re.I),
}

_ASSET_EXT = re.compile(
    r"\.(js|mjs|css|json|xml|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|pdf|zip|mp4|webm)(\?|$)", re.I)
BLOCKED_STATUSES = {401, 403, 429, 451}   # line 760
MCP_ALIVE = {200, 401, 403, 405, 406}     # line 825


def _path_segments(url: str):
    return [s for s in urlsplit(url).path.split("/") if s]


def _looks_editorial(url: str) -> bool:  # lines 607-615
    path = urlsplit(url).path
    segs = [s for s in path.split("/") if s]
    return len(segs) >= 4 or any(len(s) > 40 for s in segs) or bool(re.search(r"/(19|20)\d\d/\d\d?/", path))


def _depth(url: str):  # lines 616-623
    path = urlsplit(url).path
    return (len([s for s in path.split("/") if s]), len(path))


def _bits_match(words, bits, both_ways: bool) -> bool:
    for w in words:
        for b in bits:
            if b == w:
                return True
            if len(w) > 4 and (b.startswith(w) or (both_ways and w.startswith(b))):
                return True
    return False


# ------------------------------------------------------------- the checks

def evaluate(base_url: str, production_origin: str | None = None):
    """Mirror of evaluateSite(), lines 398-969. Returns a dict with the nine
    checks, or {"error": ...} when the homepage gives no HTTP answer."""
    base = base_url.rstrip("/")
    notes = []

    # Lines 405-410: fall back to the www host when the bare one gives no answer.
    first = http_get(f"{base}/", "text/html")
    host = urlsplit(base).hostname or ""
    if first.status == 0 and "." in host and not host.startswith("www.") and not re.fullmatch(r"[\d.]+", host):
        www = base.replace("://", "://www.", 1)
        if http_get(f"{www}/", "text/html").status != 0:
            base = www

    # The origin the homepage's links are read against (see the module docstring).
    origin = (production_origin or base).rstrip("/")
    origin_host = (urlsplit(origin).hostname or "").lower()
    twin = origin_host[4:] if origin_host.startswith("www.") else f"www.{origin_host}"

    def local(url: str) -> str:
        """Fetch links to the production origin from the local server."""
        if not production_origin:
            return url
        parts = urlsplit(url)
        if (parts.hostname or "").lower() in (origin_host, twin):
            return base + (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
        return url

    # Lines 417-431: everything needed up front, in parallel.
    wanted = [
        ("/", "text/html"),
        ("/robots.txt", "text/plain"),
        ("/llms.txt", "text/plain"),
        ("/sitemap.xml", "application/xml"),
        ("/.well-known/mcp.json", "application/json"),
        ("/.well-known/mcp/server-card.json", "application/json"),
        ("/.well-known/openapi.json", "application/json"),
        ("/openapi.json", "application/json"),
        ("/.well-known/ucp", "application/json"),
        ("/.well-known/ucp.json", "application/json"),
    ]
    with ThreadPoolExecutor(max_workers=len(wanted)) as pool:
        fetched = list(pool.map(lambda w: http_get(base + w[0], w[1]), wanted))
    (home, robots, llms, sitemap_direct, mcp_well_known, mcp_server_card,
     openapi_well_known, openapi_root, ucp_well_known, ucp_json) = fetched

    if home.status == 0:  # lines 433-437
        return {"base": base, "error": f"homepage unreachable ({home.reason or 'refused'})"}

    checks = []

    def add(cid, title, status, points, max_points, detail):
        checks.append({"id": cid, "title": title, "status": status, "points": points,
                       "maxPoints": max_points, "detail": detail})

    # --- A1: llms.txt, 15 points (lines 439-454)
    llms_body = js_trim(llms.text) if llms.ok and "html" not in llms.content_type else ""
    llms_substantive = len(llms_body) > 100 and bool(re.search(r"https?://", llms_body))
    llms_txt = bool(llms_body) and llms_substantive
    add("A1", "llms.txt for AI readers",
        "pass" if llms_txt else "warn" if llms_body else "fail",
        15 if llms_txt else 7 if llms_body else 0, 15,
        f"Present with {len(llms_body)} chars and links." if llms_txt
        else "Present but thin (no links or under 100 chars)." if llms_body
        else "No /llms.txt found — AI readers get no curated entry point.")
    if llms.ok and "html" in llms.content_type:
        notes.append(f"A1: /llms.txt answered {llms.status} with Content-Type \"{llms.content_type}\". "
                     "The evaluator ignores an llms.txt served as HTML; this is usually a "
                     "single-page-app fallback serving index.html for a file that is not there.")
    elif not llms.ok:
        notes.append(f"A1: /llms.txt answered HTTP {llms.status or 'no answer'}.")

    # --- A2: AI crawler policy, 15 points (lines 456-477)
    robots_readable = (robots.ok
                       and not re.match(f"^[{_WS}]*(<!doctype|<html)", robots.text, re.I)
                       and not looks_like_bot_wall(robots.text))
    if robots_readable:
        policies, sitemaps = parse_robots(robots.text)
    else:
        policies, sitemaps = [{"bot": bot, "policy": "allowed"} for bot in AI_BOTS], []
    blocked = [p for p in policies if p["policy"] == "blocked"]
    posture = "closed" if len(blocked) >= CLOSED_AT else "selective" if blocked else "open"
    if not robots_readable:
        why = "a web page was served in its place" if robots.ok else f"HTTP {robots.status or 'no answer'}"
        a2_detail = (f"robots.txt could not be read ({why}), so the site's AI policy is unknown. "
                     "Scored as no rules, as RFC 9309 treats an unavailable file.")
    elif posture == "open":
        a2_detail = "robots.txt allows the major AI crawlers and agents."
    else:
        a2_detail = f"robots.txt blocks: {', '.join(b['bot'] for b in blocked)}."
    add("A2", "AI crawler access policy",
        "pass" if posture == "open" else "warn" if posture == "selective" else "fail",
        15 if posture == "open" else 8 if posture == "selective" else 0, 15, a2_detail)
    if not robots_readable:
        notes.append("A2: the points are awarded, but robots.txt is unreadable, so the policy is "
                     "reported as unknown. Serve a real robots.txt as plain text.")

    # --- A3: content readable without a browser, 25 points (lines 479-493)
    text = strip_to_text(home.text) if home.ok else ""
    words = len([w for w in text.split(" ") if w]) if text else 0
    bot_wall = looks_like_bot_wall(home.text) if home.ok else True
    parseable = home.ok and not bot_wall and words >= 150
    half = home.ok and not bot_wall and words >= 50
    add("A3", "Content readable without a browser",
        "pass" if parseable else "warn" if half else "fail",
        25 if parseable else 12 if half else 0, 25,
        WALL_DETAIL if bot_wall else f"Plain fetch of the homepage yields ~{words} words of visible text.")
    if not home.ok:
        notes.append(f"A3: the homepage answered HTTP {home.status}. The evaluator treats every "
                     "non-2xx homepage as a wall.")

    # --- A4: structured data, 15 points (lines 495-518)
    structured = False
    ld_blocks = [m.group(0) for m in re.finditer(
        r"<script[^>]*application/ld\+json[^>]*>([\s\S]*?)</script>", home.text, re.I)]
    for block in ld_blocks:
        try:
            _strict_json(re.sub(r"</script>$", "", re.sub(r"^<script[^>]*>", "", block, flags=re.I), flags=re.I))
            structured = True
            break
        except ValueError:
            continue
    add("A4", "Structured data (schema.org JSON-LD)",
        "pass" if structured else "warn" if ld_blocks else "fail",
        15 if structured else 7 if ld_blocks else 0, 15,
        "Valid JSON-LD found on the homepage." if structured
        else "JSON-LD present but failed to parse." if ld_blocks
        else "No machine-readable entity markup on the homepage.")

    # --- A5: sitemap, 10 points (lines 520-529)
    sitemap = len(sitemaps) > 0 or (sitemap_direct.ok and "<" in sitemap_direct.text)
    add("A5", "Sitemap discoverable", "pass" if sitemap else "fail", 10 if sitemap else 0, 10,
        "Sitemap advertised in robots.txt or served at /sitemap.xml." if sitemap else "No sitemap found.")
    # The evaluator does not fetch a sitemap that robots.txt declares. Crawlers do.
    for declared in sitemaps[:3]:
        got = http_get(local(declared), "application/xml")
        if not got.ok or "<" not in got.text:
            notes.append(f"A5: robots.txt declares {declared}, which answered HTTP "
                         f"{got.status or 'no answer'}. The check passes on the declaration alone, "
                         "but a crawler following it gets nothing.")
        elif "html" in got.content_type:
            notes.append(f"A5: {declared} is served as HTML, not XML.")
    if not sitemaps and sitemap_direct.ok and "html" in sitemap_direct.content_type:
        notes.append("A5: /sitemap.xml is served as HTML. The check passes because the body "
                     "contains \"<\", but this is a fallback page, not a sitemap.")

    # --- A6: everyday agent tasks, 5 points each, 20 in all (lines 531-815)
    own_hrefs = []
    for m in re.finditer(r"""href=["']([^"']+)["']""", home.text, re.I):
        raw = js_trim(m.group(1))
        if not raw or raw.startswith("#") or re.match(r"(mailto|tel|javascript):", raw, re.I):
            continue
        if _ASSET_EXT.search(raw):
            continue
        try:
            url = _Url(raw, f"{origin}/")
        except ValueError:
            continue
        if root_domain(url.hostname) != root_domain(origin_host):
            continue
        own_hrefs.append((" ".join([url.hostname, url.pathname, url.search]).lower(), url.href))

    segments, parts = {}, {}

    def remember(table, key, url):
        urls = table.setdefault(key, [])
        if url not in urls and len(urls) < 12:
            urls.append(url)

    for key, url in own_hrefs:
        for seg in re.split(f"[/?&=.{_WS}]+", key):
            if not seg:
                continue
            remember(segments, seg, url)
            for part in re.split(r"[-_]+", seg):
                if part:
                    remember(parts, part, url)

    def last_segment(url):
        segs = _path_segments(url)
        return (segs[-1] if segs else "").lower()

    def url_for_category(words):  # lines 660-689
        cands = []
        for w in words:
            cands += [(u, w) for u in segments.get(w, [])]
            if len(w) > 5:
                cands += [(u, w) for u in parts.get(w, [])]
                for part, urls in parts.items():
                    if part.startswith(w):
                        cands += [(u, w) for u in urls]
        usable = [c for c in cands if not _looks_editorial(c[0])]
        if not usable:
            return None

        def rank(cand):
            last = last_segment(cand[0])
            hit = _bits_match(words, [last] + re.split(r"[-_.]+", last), both_ways=True)
            return (0 if hit else 1,) + _depth(cand[0])
        return sorted(usable, key=rank)[0]

    anchor_text = " | ".join(
        re.sub(r"<[^>]+>", " ", m.group(1)).lower()
        for m in re.finditer(r"<a\b[^>]*>([\s\S]{0,80}?)</a>", home.text, re.I))

    hits = []
    for name, words in TASK_WORDS:
        best = url_for_category(words)
        if best:
            url, matched_word = best
            # Lines 727-746: the last path segment says whose page this is.
            last_bits = re.split(r"[-_.]+", last_segment(url))
            owner_elsewhere = next(
                (other for other, other_words in TASK_WORDS
                 if other != name and (last_segment(url) in other_words
                                       or _bits_match(other_words, last_bits, both_ways=False))), None)
            mine_present = _bits_match(words, last_bits, both_ways=False)
            if owner_elsewhere and not mine_present:
                hits.append({"name": name, "url": url, "confirmed": False,
                             "note": f"that link is {owner_elsewhere}, not {name}"})
                continue
        else:
            # Lines 747-754: link text is the fallback, and only for words over five letters.
            if any(len(w) > 5 and re.search(f"(^|[^a-z]){re.escape(w)}([^a-z]|$)", anchor_text) for w in words):
                hits.append({"name": name, "url": None, "confirmed": True, "note": "named in link text"})
            continue
        page = http_get(local(url), "text/html")
        if page.status == 0 or page.status in BLOCKED_STATUSES or page.status >= 500:
            hits.append({"name": name, "url": url, "confirmed": True,
                         "note": f"link returns {page.status}, content unverified" if page.status
                         else "link unreachable, content unverified"})
            continue
        if page.status >= 400:
            hits.append({"name": name, "url": url, "confirmed": False,
                         "note": f"link returns {page.status} — the page is not there"})
            continue
        body = strip_to_text(page.text)[:20000]
        tm = re.search(r"<title[^>]*>([\s\S]{0,160}?)</title>", page.text, re.I)
        title = (tm.group(1) if tm else "").lower()
        ok = bool(CONFIRM[name].search(body)) or (len(matched_word) > 4 and matched_word in title)
        hits.append({"name": name, "url": url, "confirmed": ok,
                     "note": "confirmed" if ok else "page does not read as this"})

    def short(url):
        if not url:
            return ""
        p = urlsplit(url)
        return f" ({p.netloc if p.path in ('', '/') else p.path})"

    found = [h for h in hits if h["confirmed"]]
    rejected = [h for h in hits if not h["confirmed"]]
    a3_points = next(c["points"] for c in checks if c["id"] == "A3")
    if found:
        a6_detail = "Reached from homepage: " + ", ".join(f"{h['name']}{short(h['url'])}" for h in found) + "."
    elif home.ok and a3_points == 0:
        a6_detail = (f"The homepage answered {home.status}, but a plain fetch of it yields no readable "
                     "page (see A3), so there were no links to follow.")
    elif home.ok:
        a6_detail = "None of pricing, support, docs, or legal are reachable from the homepage."
    else:
        a6_detail = (f"The homepage itself returned {home.status} to a plain fetch, so nothing could "
                     "be reached from it.")
    if rejected:
        a6_detail += " Link found but not confirmed: " + ", ".join(
            f"{h['name']}{short(h['url'])} [{h['note']}]" for h in rejected) + "."
    add("A6", "Everyday agent tasks reachable from the homepage",
        "pass" if len(found) >= 3 else "warn" if len(found) >= 2 else "fail",
        len(found) * 5, 20, a6_detail)
    missing = [name for name, _ in TASK_WORDS if name not in [h["name"] for h in found]]
    if missing and len(found) >= 3:
        notes.append(f"A6: passes with {len(found)} of 4; not reached: {', '.join(missing)} (5 points each).")

    # --- B1: MCP server advertised, +5 (lines 817-876)
    mcp = False
    mcp_detail = "No MCP advertisement (bonus check — most sites skip this)."
    if mcp_server_card.ok and js_trim(mcp_server_card.text).startswith("{"):
        mcp, mcp_detail = True, "Serves /.well-known/mcp/server-card.json."
    elif mcp_well_known.ok and js_trim(mcp_well_known.text).startswith("{"):
        mcp, mcp_detail = True, "Serves /.well-known/mcp.json."
    elif llms_body:
        declared = []
        for u in re.findall(r"""https://[^\s<>()\[\]"']+""", llms_body):
            u = re.sub(r"[.,;:]+$", "", u)
            try:
                p = urlsplit(u)
                if (p.hostname or "").startswith("mcp.") and f"https://{p.netloc}" not in declared:
                    declared.append(f"https://{p.netloc}")
            except ValueError:
                continue
        for mcp_base in declared[:3]:
            mcp_host = urlsplit(mcp_base).netloc
            card = http_get(f"{mcp_base}/.well-known/mcp/server-card.json", "application/json")
            if card.ok and js_trim(card.text).startswith("{"):
                mcp, mcp_detail = True, f"llms.txt names an MCP server at {mcp_host}, which serves a valid server card."
                break
            live = http_get(mcp_base, "application/json")
            if live.status in MCP_ALIVE:
                mcp, mcp_detail = True, f"llms.txt names an MCP server at {mcp_host} — reachable (HTTP {live.status})."
                break
    add("B1", "MCP server advertised", "pass" if mcp else "skip", 5 if mcp else 0, 5, mcp_detail)

    # --- B2: OpenAPI, +5 (lines 878-900)
    openapi = False
    for candidate in (openapi_well_known, openapi_root):
        if candidate.ok and js_trim(candidate.text).startswith("{"):
            try:
                doc = _strict_json(candidate.text)
            except ValueError:
                continue
            if isinstance(doc, dict) and (doc.get("openapi") or doc.get("swagger")):
                openapi = True
                break
    add("B2", "OpenAPI description published", "pass" if openapi else "skip", 5 if openapi else 0, 5,
        "Valid OpenAPI document found." if openapi
        else "No OpenAPI document (bonus check — only relevant for APIs).")

    # --- B3: UCP commerce profile, +5 (lines 902-945)
    ucp = False
    for candidate in (ucp_well_known, ucp_json):
        if not candidate.ok or not js_trim(candidate.text).startswith("{"):
            continue
        try:
            doc = _strict_json(candidate.text)
        except ValueError:
            continue
        if isinstance(doc, dict) and doc.get("ucp"):
            ucp = True
            break
    add("B3", "UCP commerce profile published", "pass" if ucp else "skip", 5 if ucp else 0, 5,
        "Serves a UCP profile." if ucp
        else "No UCP profile (bonus check — agentic commerce, relevant to shops).")

    # Lines 948-949, 959
    score = min(100, sum(c["points"] for c in checks))
    return {
        "base": base,
        "score": score,
        "grade": grade_for(score, posture),
        "posture": posture,
        "paradox": llms_txt and len(blocked) >= 2,
        "robotsReadable": robots_readable,
        "robots": policies,
        "checks": checks,
        "notes": notes,
    }


# -------------------------------------------------------------------- CLI

CORE = ["A1", "A2", "A3", "A4", "A5", "A6"]
ALL = CORE + ["B1", "B2", "B3"]


def _ids(value: str):
    ids = [v.strip().upper() for v in value.split(",") if v.strip()]
    unknown = [i for i in ids if i not in ALL]
    if unknown:
        raise argparse.ArgumentTypeError(f"unknown check: {', '.join(unknown)} (choose from {', '.join(ALL)})")
    return ids


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Apply the Agentability checks to a locally served site.")
    parser.add_argument("base_url", help="where the site is served, for example http://localhost:3000")
    parser.add_argument("--production-origin", metavar="URL",
                        help="the deployed origin, for example https://example.com; homepage links to it "
                             "are fetched from the local server")
    parser.add_argument("--checks", type=_ids, default=CORE, metavar="IDS",
                        help="checks that must pass, comma-separated (default: A1,A2,A3,A4,A5,A6)")
    parser.add_argument("--skip", type=_ids, default=[], metavar="IDS",
                        help="checks left out of the gate, for example A2 when the owner keeps crawlers blocked")
    parser.add_argument("--json", action="store_true", help="print the result as JSON")
    args = parser.parse_args(argv)

    if not re.match(r"https?://", args.base_url):
        parser.error("base_url must start with http:// or https://")
    if args.production_origin and not re.match(r"https?://", args.production_origin):
        parser.error("--production-origin must start with http:// or https://")

    result = evaluate(args.base_url, args.production_origin)
    if "error" in result:
        if args.json:
            print(json.dumps(result, indent=2))
        else:
            print(f"ERROR  {result['base']}: {result['error']}. Is the server running?")
        return 2

    targeted = [c for c in args.checks if c not in args.skip]
    failed = [c["id"] for c in result["checks"] if c["id"] in targeted and c["status"] != "pass"]
    result["targeted"] = targeted
    result["failed"] = failed

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 1 if failed else 0

    print(f"Agentability checks for {result['base']}")
    for c in result["checks"]:
        gated = c["id"] in targeted
        label = "PASS" if c["status"] == "pass" else "FAIL" if gated else c["status"].upper()
        mark = "" if gated else "  (not gated)"
        print(f"{c['id']}  {label:<4}  {c['points']:>2}/{c['maxPoints']:<2}  {c['title']}{mark}")
        print(f"          {c['detail']}")
    for note in result["notes"]:
        print(f"NOTE  {note}")
    blocked = [p["bot"] for p in result["robots"] if p["policy"] == "blocked"]
    print(f"Projected score: {result['score']}/100, grade {result['grade']}, posture {result['posture']}"
          f" ({len(blocked)} of {len(AI_BOTS)} crawlers blocked; closed at {CLOSED_AT})"
          f"{', paradox flag' if result['paradox'] else ''}")
    print("A local server has no CDN, WAF or bot protection in front of it: A3 here says the HTML is "
          "readable, not that the deployed site lets a plain request through.")
    if failed:
        print(f"RESULT: FAIL ({', '.join(failed)})")
        return 1
    print(f"RESULT: PASS ({', '.join(targeted)})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
