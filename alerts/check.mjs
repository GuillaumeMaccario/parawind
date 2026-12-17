// ParaWind : alertes. Ouvre la vraie page, lit les notes qu'elle calcule, envoie une notification ntfy.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIN_SCORE = 65;      // orange ou vert
const MAX_DAYS = 7;        // aujourd'hui + 6 jours
const MIN_MODELS = 5;      // en dessous, on ne fait pas confiance aux notes
const TOPIC = process.env.NTFY_TOPIC || '';
const SITE = process.env.SITE_URL || 'https://guillaumemaccario.github.io/parawind/';

// Heure de Paris : le cron GitHub est en UTC (heure d'été/hiver), donc on ne tourne que dans la bonne fenêtre.
const parisNow = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
const pm = Number(parisNow.find((x) => x.type === 'hour').value) * 60 + Number(parisNow.find((x) => x.type === 'minute').value);
const inWindow = (pm >= 8 * 60 && pm < 9 * 60) || (pm >= 19 * 60 + 30 && pm < 20 * 60 + 30);
if (!process.env.FORCE && !inWindow) { console.log(`Il est ${Math.floor(pm / 60)}h${String(pm % 60).padStart(2, '0')} à Paris : hors fenêtre 8h30 / 20h, rien à faire.`); process.exit(0); }

const MIME = { '.html': 'text/html', '.json': 'application/json', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+$/, 'index.html'));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/index.html`;

const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] }
  : { channel: 'chrome', args: ['--no-sandbox'] });
const ctx = await browser.newContext({ timezoneId: 'Europe/Paris', locale: 'fr-FR', viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('erreur page:', String(e).slice(0, 200)));
// Open-Meteo limite les rafales (HTTP 429) : on passe par un petit filtre qui espace les requêtes et réessaie.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = {};
const queue = []; let active = 0; const MAX_PARALLEL = 4;
const pump = () => { while (active < MAX_PARALLEL && queue.length) { const job = queue.shift(); active++; job().finally(() => { active--; pump(); }); } };
const limited = (fn) => new Promise((res, rej) => { queue.push(() => fn().then(res, rej)); pump(); });
async function getWithRetry(url) {
  let r = null;
  for (let i = 0; i < 6; i++) {
    try { r = await fetch(url, { signal: AbortSignal.timeout(25000) }); } catch (e) { r = null; }
    const k = r ? r.status : 'erreur'; stats[k] = (stats[k] || 0) + 1;
    if (r && r.status !== 429 && r.status < 500) return r;
    await sleep(2000 * (i + 1) + Math.random() * 1000);
  }
  return r;
}
await page.route(/open-meteo\.com/, async (route) => {
  let url = route.request().url();
  if (process.env.METEO_ORIGIN) url = url.replace(/^https?:\/\/[^/]+/, process.env.METEO_ORIGIN);
  const r = await limited(() => getWithRetry(url));
  if (!r) return route.abort();
  const body = Buffer.from(await r.arrayBuffer());
  return route.fulfill({ status: r.status, body, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
});

if (process.env.MOCK_JS) await (await import(path.resolve(process.env.MOCK_JS))).default(page);

let ok = false;
for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  try {
    await page.waitForFunction(() => state.isLiveData && state.lastUpdated, null, { timeout: 150000 });
    await page.waitForTimeout(3000);
  } catch (e) { console.log(`essai ${attempt} : pas de données`); }
  const n = await page.evaluate(() => state.modelsOk || 0);
  console.log(`essai ${attempt} : ${n} modèles à jour · réponses Open-Meteo : ${JSON.stringify(stats)}`);
  if (n < 8) console.log('  modèles manquants :', JSON.stringify(await page.evaluate(() => (state.modelReport || []).filter((m) => !m.ok).map((m) => `${m.short}${m.fail ? ' (' + m.fail + ' échecs)' : ''}`))));
  if (n >= 8) ok = true;
  else if (attempt === 3 && n >= MIN_MODELS) ok = true;
  else if (attempt < 3) await page.waitForTimeout(20000);
}
if (!ok) { console.log('Trop peu de modèles : pas d\'alerte envoyée.'); await browser.close(); server.close(); process.exit(1); }

const slots = await page.evaluate(({ MAX_DAYS, MIN_SCORE }) => {
  const out = [];
  const now = new Date();
  const spots = state.spots.filter((s) => s.inGrid !== false);
  spots.forEach((spot) => {
    for (let d = 0; d < MAX_DAYS; d++) {
      const c = computeDayVerdict(spot, d);
      if (!c || c.score < MIN_SCORE) continue;
      if (d === 0 && c.end <= now.getHours()) continue; // créneau déjà passé
      const dt = timelineDates[d * 24] || new Date();
      const iso = dt.toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
      out.push({
        spot: spot.shortName || spot.name, spotId: spot.id, d, iso,
        label: d === 0 ? "aujourd'hui" : d === 1 ? 'demain' : dt.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'Europe/Paris' }),
        start: c.start, end: c.end, score: c.score,
        speed: Math.round(c.speed), dir: degToCardinal(c.dir), good: c.good, n: c.n
      });
    }
  });
  return out;
}, { MAX_DAYS, MIN_SCORE });
await browser.close(); server.close();

slots.forEach((s) => { s.tier = s.score >= 85 ? 'vert' : 'orange'; });
const fresh = slots.sort((a, b) => a.d - b.d || b.score - a.score);
console.log(`${slots.length} créneaux ≥ ${MIN_SCORE}`);
if (!fresh.length) { console.log('Aucun créneau volable : pas de notification.'); process.exit(0); }

const lines = fresh.slice(0, 10).map((s) => `${s.tier === 'vert' ? '🟢' : '🟠'} ${s.spot} · ${s.label} ${s.start}h–${s.end}h · ${s.score}/100 · ${s.speed} km/h ${s.dir}${s.d > 2 ? ' (tendance)' : ''}`);
if (fresh.length > 10) lines.push(`… et ${fresh.length - 10} autres`);
const hasGreen = fresh.some((s) => s.tier === 'vert');
const payload = {
  topic: TOPIC,
  title: `ParaWind : ${fresh.length} créneau${fresh.length > 1 ? 'x' : ''} volable${fresh.length > 1 ? 's' : ''}`,
  message: lines.join('\n'),
  priority: hasGreen ? 4 : 3,
  tags: [hasGreen ? 'green_circle' : 'orange_circle'],
  click: SITE
};
if (!TOPIC) { console.log('NTFY_TOPIC absent, simulation :\n' + payload.title + '\n' + payload.message); process.exit(0); }
const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
console.log('ntfy :', r.status);
if (!r.ok) process.exit(1);
