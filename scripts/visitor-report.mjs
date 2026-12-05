// Read-only visitor report from the stats store (Upstash Redis), for when the admin page can't open.
// Prints daily page views and visitors for the last N days (default 90), plus totals and top countries.
// Needs the production stats keys in .env.stats (git-ignored):
//   vercel env pull .env.stats --environment=production --scope ska25
//   node --env-file=.env.stats scripts/visitor-report.mjs 90
// Delete .env.stats afterwards. Nothing is written to the store.
import { Redis } from '@upstash/redis';

const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
if (!url || !token) {
  console.error('No stats keys found. Run: vercel env pull .env.stats --environment=production --scope ska25');
  process.exit(1);
}
const redis = new Redis({ url, token });
const P = 'ska:stats:';
const n = Math.max(1, Math.min(400, Number(process.argv[2]) || 90));
const dayKey = (d) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
const days = Array.from({ length: n }, (_, i) => dayKey(new Date(Date.now() - (n - 1 - i) * 864e5)));

const p = redis.pipeline();
for (const d of days) {
  p.get(`${P}views:${d}`);
  p.pfcount(`${P}uniq:${d}`);
  p.hgetall(`${P}countries:${d}`);
  p.hgetall(`${P}pages:${d}`);
}
p.pfcount(...days.map((d) => `${P}uniq:${d}`));
const res = await p.exec();

let views = 0;
const countries = {};
const pages = {};
console.log(`date        views  visitors`);
days.forEach((d, i) => {
  const v = Number(res[i * 4] ?? 0);
  const u = Number(res[i * 4 + 1] ?? 0);
  views += v;
  for (const [k, c] of Object.entries(res[i * 4 + 2] ?? {})) countries[k] = (countries[k] ?? 0) + Number(c);
  for (const [k, c] of Object.entries(res[i * 4 + 3] ?? {})) pages[k] = (pages[k] ?? 0) + Number(c);
  if (v || u) console.log(`${d}  ${String(v).padStart(5)}  ${String(u).padStart(8)}`);
});
const top = (o, k = 10) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, k).map(([a, b]) => `${a} ${b}`).join(', ');
console.log(`\nlast ${n} days: ${views} page views, ${res.at(-1)} different visitors`);
console.log(`countries (visitors): ${top(countries)}`);
console.log(`pages (views): ${top(pages, 8)}`);
