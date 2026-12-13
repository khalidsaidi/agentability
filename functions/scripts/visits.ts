// Read the cookieless page-view counts (functions/src/hits.ts).
// Run from functions/: npx tsx scripts/visits.ts [days=14]
// Uses your gcloud application-default credentials.
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

initializeApp({ projectId: "agentability-prod-jenfjn" });

async function main() {
  const days = Math.max(1, Number(process.argv[2] ?? 14));
  const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const snap = await getFirestore().collection("visits").where("day", ">=", since).get();
  const perDay = new Map<string, number>();
  const paths = new Map<string, number>();
  const refs = new Map<string, number>();
  for (const doc of snap.docs) {
    const d = doc.data() as { day: string; total?: number; paths?: Record<string, number>; refs?: Record<string, number> };
    perDay.set(d.day, (perDay.get(d.day) ?? 0) + (d.total ?? 0));
    for (const [k, v] of Object.entries(d.paths ?? {})) paths.set(k, (paths.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(d.refs ?? {})) refs.set(k, (refs.get(k) ?? 0) + v);
  }
  const top = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);
  console.log(`Page views per day (since ${since}):`);
  for (const [day, n] of [...perDay].sort()) console.log(`  ${day}  ${n}`);
  console.log(`\nTop pages:`);
  for (const [k, v] of top(paths, 15)) console.log(`  ${String(v).padStart(5)}  ${k}`);
  console.log(`\nTop referring sites:`);
  for (const [k, v] of top(refs, 15)) console.log(`  ${String(v).padStart(5)}  ${k}`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
