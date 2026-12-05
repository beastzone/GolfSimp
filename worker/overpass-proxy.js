/*
 * GolfSimp speed-up proxy: a Cloudflare Worker in front of the public
 * OpenStreetMap Overpass servers.
 *
 *  - Answers are cached at Cloudflare's edge for 7 days, so any course that
 *    anyone has opened once loads in well under a second afterwards.
 *  - Several Overpass servers are asked in parallel (staggered); the first
 *    good answer wins. Done server-side, browser CORS limits don't apply.
 *  - Only Overpass queries are forwarded, to a fixed list of servers: it is
 *    not an open proxy.
 *
 * Deploy: `npx wrangler deploy` in this folder, then paste the workers.dev
 * URL into GolfSimp → Find & trace → Data sources → Speed-up proxy URL.
 * Optional variable ALLOWED_ORIGINS: comma-separated origins allowed to use
 * it (e.g. "https://beastzone.github.io"); empty allows any.
 */
const SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const HEDGE_MS = 2500;
const TIMEOUT_MS = 50000;
const CACHE_SECONDS = 7 * 24 * 3600;
const MAX_QUERY = 20000;

function cors(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = !allowed.length || allowed.includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? (origin || '*') : 'null',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const json = (obj, status, headers) => new Response(JSON.stringify(obj), {
  status, headers: Object.assign({ 'content-type': 'application/json' }, headers),
});

async function ask(url, query, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'GolfSimp-proxy/1.0' },
    body: 'data=' + encodeURIComponent(query),
    signal,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error(new URL(url).host + ' sent an error page (' + res.status + ')'); }
  if (!res.ok || !Array.isArray(data.elements)) throw new Error(new URL(url).host + ' ' + res.status);
  if (data.remark && /runtime error/i.test(data.remark) && !data.elements.length) throw new Error(new URL(url).host + ' ' + data.remark.slice(0, 80));
  return text;
}

function race(query) {
  return new Promise((resolve, reject) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    const errs = [];
    let started = 0, finished = 0, done = false, hedge;
    const launch = () => {
      if (done || started >= SERVERS.length) return;
      const url = SERVERS[started++];
      clearTimeout(hedge);
      hedge = setTimeout(launch, HEDGE_MS);
      ask(url, query, ctl.signal).then((text) => {
        if (done) return;
        done = true; clearTimeout(hedge); clearTimeout(timer); ctl.abort();
        resolve(text);
      }, (e) => {
        errs.push(e.name === 'AbortError' ? new URL(url).host + ' timed out' : e.message);
        finished++;
        if (done) return;
        if (started < SERVERS.length) launch();
        else if (finished === started) { done = true; clearTimeout(hedge); clearTimeout(timer); reject(errs); }
      });
    };
    launch();
  });
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const h = cors(origin, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const url = new URL(request.url);
    if (url.pathname === '/' ) return json({ ok: true, service: 'GolfSimp Overpass proxy' }, 200, h);
    if (url.pathname !== '/overpass') return json({ error: 'not found' }, 404, h);
    if (h['Access-Control-Allow-Origin'] === 'null') return json({ error: 'origin not allowed' }, 403, h);

    let query = url.searchParams.get('data') || '';
    if (request.method === 'POST') {
      const body = await request.text();
      query = new URLSearchParams(body).get('data') || '';
    }
    if (!query || query.length > MAX_QUERY || !/\[out:json\]/.test(query)) return json({ error: 'bad query' }, 400, h);

    const key = new Request('https://golfsimp-cache.invalid/overpass/' + (await sha256(query)));
    const cache = caches.default;
    const hit = await cache.match(key);
    if (hit) {
      const r = new Response(hit.body, hit);
      Object.entries(h).forEach(([k, v]) => r.headers.set(k, v));
      r.headers.set('x-golfsimp-cache', 'hit');
      return r;
    }
    try {
      const text = await race(query);
      const store = new Response(text, { headers: { 'content-type': 'application/json', 'Cache-Control': 'public, max-age=' + CACHE_SECONDS } });
      ctx.waitUntil(cache.put(key, store.clone()));
      const out = new Response(text, { headers: Object.assign({ 'content-type': 'application/json', 'x-golfsimp-cache': 'miss' }, h) });
      return out;
    } catch (errs) {
      return json({ error: 'all Overpass servers failed', details: errs }, 502, h);
    }
  },
};
