// Runs the real Agentability evaluator against a fixture served on localhost,
// so the Python port can be compared with it check by check.
//
//   npx tsx plugins/agentability-copilot/tests/reference_evaluator.ts fixture.test http://127.0.0.1:8000
//
// The evaluator only requests https://<domain>; the fetch swapped in here sends
// those requests to the local server instead.
import { configureFetch, evaluateSite } from "../../../scripts/lib/evaluate-site";

const [domain, local] = process.argv.slice(2);
if (!domain || !local) {
  console.error("usage: reference_evaluator.ts <domain> <local base URL>");
  process.exit(2);
}

configureFetch(((input: any, init?: any) => {
  const url = new URL(String(input));
  if (url.hostname === domain || url.hostname === `www.${domain}`) {
    return fetch(`${local.replace(/\/$/, "")}${url.pathname}${url.search}`, init);
  }
  // Nothing in a fixture may reach the network.
  return Promise.reject(Object.assign(new Error("offline"), { cause: { code: "ENOTFOUND" } }));
}) as typeof fetch);

evaluateSite(domain).then((r) => {
  console.log(JSON.stringify({
    status: r.status,
    score: r.score,
    grade: r.grade,
    posture: r.posture,
    paradox: r.paradox,
    robotsReadable: r.robotsReadable,
    robots: r.robots,
    checks: r.checks.map((c) => ({ id: c.id, status: c.status, points: c.points, detail: c.detail })),
  }));
});
