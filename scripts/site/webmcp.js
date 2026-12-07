// WebMCP: the same three tools as https://agentability.org/mcp, registered in the page so an agent
// working inside the browser (Chrome's WebMCP origin trial, extensions, ChatGPT Desktop) can call them
// without connecting a server. Spec: https://webmachinelearning.github.io/webmcp/
// Does nothing in browsers without document.modelContext.
(function () {
  var mc = (typeof document !== 'undefined' && document.modelContext) ||
    (typeof navigator !== 'undefined' && navigator.modelContext); // older trial builds
  if (!mc || typeof mc.registerTool !== 'function') return;

  var SITE = 'https://agentability.org';
  var MAX = 1450; // Chrome's budget is about 1.5K characters per tool output

  function clip(s) { return s.length > MAX ? s.slice(0, MAX - 1) + '…' : s; }
  function args(a) {
    if (typeof a === 'string') { try { return JSON.parse(a); } catch (e) { return {}; } }
    return a || {};
  }
  function bare(domain) {
    return String(domain || '').trim().toLowerCase()
      .replace(/^[a-z]+:\/\//, '').replace(/[\/?#].*$/, '').replace(/:\d+$/, '').replace(/^www\./, '');
  }
  function plain(s) { return String(s || '').replace(/`/g, ''); }

  var summary = null;
  function getSummary() {
    summary = summary || fetch('/data/summary.json').then(function (r) {
      if (!r.ok) throw new Error('summary.json answered ' + r.status);
      return r.json();
    });
    return summary.catch(function (e) { summary = null; throw e; });
  }

  var tools = [
    {
      name: 'check_site',
      description: 'Run a live AI-agent readiness check of a public website: llms.txt, what robots.txt allows AI crawlers, ' +
        'content readable without a browser, structured data, sitemap, reachable pricing/support/docs/legal, plus MCP, ' +
        'OpenAPI and UCP. Returns a 0-100 score, each failed check with its fix, and a comparison with the most-visited sites. ' +
        'Takes 2-10 seconds; cached 24 hours; 10 checks an hour.',
      inputSchema: {
        type: 'object',
        properties: { domain: { type: 'string', description: 'The site to check, e.g. example.com' } },
        required: ['domain']
      },
      annotations: { readOnlyHint: true },
      execute: function (input) {
        var domain = bare(args(input).domain);
        return fetch('/api/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ domain: domain })
        }).then(function (r) {
          return r.json().then(function (d) {
            if (!r.ok) return 'Check failed for ' + domain + ': ' + (d.message || d.error || ('HTTP ' + r.status));
            var lines = [d.domain + ': ' + d.score + '/100, grade ' + d.grade +
              (d.comparedToIndex ? ', better than ' + d.comparedToIndex.betterThanPercent + '% of the ' +
                d.comparedToIndex.sites + ' most-visited sites' : '') + '.'];
            var failed = (d.checks || []).filter(function (c) { return c.status === 'fail'; })
              .sort(function (a, b) { return (b.maxPoints - b.points) - (a.maxPoints - a.points); });
            if (!failed.length) lines.push('Every core check passed.');
            failed.forEach(function (c) {
              lines.push('- ' + c.title + ' (-' + (c.maxPoints - c.points) + '): ' + plain(c.fix).slice(0, 220));
            });
            if (d.nlweb) lines.push('NLWeb: ' + (d.nlweb.detected ? 'yes' + (d.nlweb.endpoint ? ', at ' + d.nlweb.endpoint : '') + (d.nlweb.schemamaps ? ', Schema Map in robots.txt' : '') : 'not found') + ' (reported, not scored).');
            lines.push('Full result: ' + SITE + '/?check=' + encodeURIComponent(d.domain));
            return clip(lines.join('\n'));
          });
        });
      }
    },
    {
      name: 'lookup_index',
      description: 'Look up a site in the AI-Readiness Index, which audits the web\'s most-visited sites every Monday: ' +
        'its score, grade, rank, AI-crawler posture and public report. Says so when the site is not in the Index.',
      inputSchema: {
        type: 'object',
        properties: { domain: { type: 'string', description: 'The site to look up, e.g. nytimes.com' } },
        required: ['domain']
      },
      annotations: { readOnlyHint: true },
      execute: function (input) {
        var domain = bare(args(input).domain);
        return getSummary().then(function (s) {
          var row = (s.leaderboard || []).filter(function (r) { return r.domain === domain; })[0];
          if (!row) return domain + ' is not in the Index. check_site can check it live.';
          return clip(row.domain + ': ' + row.score + '/100, grade ' + row.grade + ', rank ' + row.rank + ' of ' +
            s.leaderboard.length + ', AI-crawler posture: ' + row.posture + '. Index updated ' +
            String(s.generatedAt).slice(0, 10) + '. Report: ' + SITE + '/ai-index/site/' + row.domain + '/');
        });
      }
    },
    {
      name: 'get_findings',
      description: 'The AI-Readiness Index\'s headline numbers: how many of the most-visited sites block an AI agent at ' +
        'the door, how many say no in robots.txt, the average score, and when it was updated.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: function () {
        return getSummary().then(function (s) {
          var st = s.stats || {};
          return clip('Of the ' + (s.leaderboard || []).length + ' most-visited sites, ' + st.pctWalled +
            '% block an AI agent at the door and ' + st.pctClosed + '% say no to AI crawlers in robots.txt. ' +
            'Average score ' + st.averageScore + '/100. Updated ' + String(s.generatedAt).slice(0, 10) +
            '. Methodology: ' + SITE + '/methodology/ Data: ' + SITE + '/data/summary.json');
        });
      }
    }
  ];

  tools.forEach(function (t) {
    try {
      Promise.resolve(mc.registerTool(t)).catch(function () {});
    } catch (e) { /* a browser that rejects one tool still gets the others */ }
  });
})();
