/* GolfSimp — data sources: OpenStreetMap (Overpass + Nominatim),
 * OpenGolfAPI, and file import. Everything is turned into one course model:
 *
 * { version, name, source, osm:{type,id}|null, center:[lon,lat],
 *   boundary: [[ [lon,lat],... ], ...] | null,     // rings, even-odd
 *   features: [{ id, kind, type:'polygon'|'line'|'point', rings|coords|coord, tags }],
 *   holes: [{ ref, par, handicap, name, path:[[lon,lat],...], yards }],
 *   pois: [{ label, coord:[lon,lat] }],
 *   scorecard: [{ hole, par, handicap }] | null, meta:{} }
 */
(function () {
  'use strict';
  const S = {};

  S.settings = {
    proxy: '',
    overpass: [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.private.coffee/api/interpreter',
      'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
    ],
    nominatim: 'https://nominatim.openstreetmap.org',
    ogaBase: 'https://api.opengolfapi.org',
    ogaKey: '',
    ogaEnabled: true,
  };

  // ---------------------------------------------------------------- classify
  const FESCUE = /^(scrub|heath|grassland|fell|tundra)$/;

  /** Map OSM tags to a GolfSimp feature kind, or null to drop it. */
  S.classify = function (t, closed) {
    if (t.leisure === 'golf_course') return 'course';
    const g = t.golf;
    if (g) {
      switch (g) {
        case 'hole': return 'hole';
        case 'fairway': return 'fairway';
        case 'green': return 'green';
        case 'tee': return 'tee';
        case 'bunker': return 'bunker';
        case 'rough': return 'rough';
        case 'water_hazard':
        case 'lateral_water_hazard': return closed ? 'water' : 'creek';
        case 'cartpath':
        case 'path': return closed && t.area === 'yes' ? null : 'cartpath';
        case 'driving_range': return closed ? 'range' : null;
        case 'clubhouse': return closed ? 'building' : 'poi';
        case 'pin': return 'pin';
        case 'native':
        case 'native_area':
        case 'fescue': return 'fescue';
        case 'practice':
        case 'putting_green': return closed ? 'green' : null;
        default: break;
      }
    }
    if (t.bridge && t.bridge !== 'no' && t.highway) return 'bridge';
    const n = t.natural;
    if (n) {
      if (n === 'water') return closed ? 'water' : null;
      if (n === 'wood') return closed ? 'woods' : null;
      if (n === 'tree') return 'tree';
      if (n === 'tree_row') return 'treerow';
      if (n === 'sand' || n === 'beach') return closed ? 'bunker' : null;
      if (n === 'wetland') return closed ? 'water' : null;
      if (n === 'stone' || n === 'rock') return 'rock';
      if (FESCUE.test(n)) return closed ? 'fescue' : null;
    }
    if (t.landuse === 'forest') return closed ? 'woods' : null;
    if (t.landuse === 'meadow') return closed ? 'fescue' : null;
    if (t.waterway) return (t.waterway === 'riverbank' && closed) ? 'water' : 'creek';
    if (t.highway && /^(path|footway|track|service|cycleway|bridleway)$/.test(t.highway)) return 'cartpath';
    if (t.building) return closed ? 'building' : null;
    if (t.leisure === 'miniature_golf') return closed ? 'range' : 'poi';
    if (t.amenity === 'toilets') return 'poi';
    return null;
  };

  const POLY_KINDS = new Set(['fairway', 'green', 'tee', 'bunker', 'rough', 'water', 'range', 'building', 'fescue', 'woods']);
  const LINE_KINDS = new Set(['creek', 'cartpath', 'treerow', 'bridge']);
  S.POLY_KINDS = POLY_KINDS;
  S.LINE_KINDS = LINE_KINDS;

  function poiLabel(t) {
    if (t.golf === 'clubhouse') return 'CLUBHOUSE';
    if (t.golf === 'driving_range') return 'DRIVING RANGE';
    if (t.leisure === 'miniature_golf') return 'MINI GOLF';
    if (t.amenity === 'toilets') return 'RESTROOMS';
    if (t.amenity === 'restaurant') return (t.name || 'RESTAURANT').toUpperCase();
    return null;
  }

  // ---------------------------------------------------------------- Overpass
  function geomOf(el) {
    if (el.type === 'node') return { type: 'point', coord: [el.lon, el.lat] };
    if (el.type === 'way' && el.geometry) {
      const c = el.geometry.map((g) => [g.lon, g.lat]);
      const closed = c.length > 3 && (el.nodes ? el.nodes[0] === el.nodes[el.nodes.length - 1]
        : (c[0][0] === c[c.length - 1][0] && c[0][1] === c[c.length - 1][1]));
      return { type: closed ? 'ring' : 'line', coords: c };
    }
    if (el.type === 'relation' && el.members) {
      const outer = [], inner = [];
      for (const m of el.members) {
        if (m.type !== 'way' || !m.geometry) continue;
        const c = m.geometry.filter(Boolean).map((g) => [g.lon, g.lat]);
        (m.role === 'inner' ? inner : outer).push(c);
      }
      const rings = G.joinWays(outer).concat(G.joinWays(inner));
      return rings.length ? { type: 'multi', rings } : null;
    }
    return null;
  }

  /** Build a course model from Overpass JSON (elements with `out geom`). */
  S.fromOverpass = function (json, want) {
    const els = (json && json.elements) || [];
    let courseEl = null;
    const courses = els.filter((e) => e.tags && e.tags.leisure === 'golf_course');
    if (want) courseEl = courses.find((e) => e.type === want.type && String(e.id) === String(want.id));
    if (!courseEl && courses.length) {
      courseEl = courses.map((e) => ({ e, g: geomOf(e) }))
        .filter((x) => x.g && x.g.type !== 'point')
        .sort((a, b) => ringArea(b.g) - ringArea(a.g))[0];
      courseEl = courseEl ? courseEl.e : courses[0];
    }
    const course = {
      version: 1,
      name: (courseEl && courseEl.tags && courseEl.tags.name) || 'Golf course',
      source: 'OpenStreetMap',
      osm: courseEl ? { type: courseEl.type, id: courseEl.id } : null,
      center: null, boundary: null, features: [], holes: [], pois: [], scorecard: null, meta: {},
    };
    if (courseEl) {
      const g = geomOf(courseEl);
      if (g && g.type === 'ring') course.boundary = [g.coords];
      if (g && g.type === 'multi') course.boundary = g.rings;
      if (courseEl.tags.website) course.meta.website = courseEl.tags.website;
    }
    const inBoundary = (pt) => !course.boundary || G.pipRings(pt, course.boundary);
    const seen = new Set();
    for (const el of els) {
      if (!el.tags || el === courseEl) continue;
      const key = el.type + el.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const g = geomOf(el);
      if (!g) continue;
      const closed = g.type === 'ring' || g.type === 'multi';
      const t = el.tags;
      let kind = S.classify(t, closed && t.golf !== 'hole');
      if (!kind || kind === 'course') continue;
      const label = poiLabel(t);
      const id = el.type[0] + el.id;

      if (kind === 'hole') {
        const coords = g.coords || (g.rings && g.rings[0]);
        if (!coords || coords.length < 2) continue;
        course.holes.push({
          ref: parseInt(t.ref, 10) || null,
          par: parseInt(t.par, 10) || null,
          handicap: parseInt(t.handicap, 10) || null,
          name: t.name || '',
          yards: parseInt(t.dist, 10) || null,
          path: coords,
        });
        continue;
      }
      if (kind === 'pin') { course.features.push({ id, kind, type: 'point', coord: g.coord || g.coords[0], tags: t }); continue; }

      // Non-golf features are kept only when they sit on the course.
      const rep = g.coord || (g.type === 'line' ? g.coords[Math.floor(g.coords.length / 2)] : G.centroid((g.coords || g.rings[0])));
      if (!t.golf && !inBoundary(rep)) continue;

      if (label) course.pois.push({ label, coord: rep });
      if (kind === 'poi') continue;

      if (g.type === 'point') {
        if (kind === 'tree' || kind === 'rock') course.features.push({ id, kind, type: 'point', coord: g.coord, tags: t });
        continue;
      }
      if (POLY_KINDS.has(kind) && closed) {
        course.features.push({ id, kind, type: 'polygon', rings: g.rings || [g.coords], tags: t });
      } else if (LINE_KINDS.has(kind) || !closed) {
        if (!g.coords) continue;
        if (kind === 'woods' || kind === 'fescue') continue;
        course.features.push({ id, kind: POLY_KINDS.has(kind) ? 'cartpath' : kind, type: 'line', coords: g.coords, tags: t });
      }
    }
    S.finalize(course);
    return course;
  };

  function ringArea(g) {
    if (g.type === 'ring') return Math.abs(G.area(g.coords));
    if (g.type === 'multi') return g.rings.reduce((s, r) => s + Math.abs(G.area(r)), 0);
    return 0;
  }

  /** Common post-processing: centre, hole numbering, scorecard merge. */
  S.finalize = function (course) {
    const pts = [];
    if (course.boundary) course.boundary.forEach((r) => pts.push(...r));
    else {
      course.features.forEach((f) => {
        if (f.rings) pts.push(...f.rings[0]); else if (f.coords) pts.push(...f.coords); else if (f.coord) pts.push(f.coord);
      });
      course.holes.forEach((h) => pts.push(...h.path));
    }
    if (pts.length) {
      const b = G.bbox([pts]);
      course.center = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    } else if (!course.center) course.center = [0, 0];

    // Holes: one per number (OSM sometimes maps several tee variants).
    const byRef = new Map();
    let next = 1;
    const sorted = course.holes.slice().sort((a, b) => (a.ref || 999) - (b.ref || 999));
    for (const h of sorted) {
      let r = h.ref;
      if (!r || byRef.has(r)) { while (byRef.has(next)) next++; r = h.ref && byRef.has(h.ref) ? null : next; }
      if (r == null) continue;
      h.ref = r;
      byRef.set(r, h);
    }
    course.holes = [...byRef.values()].sort((a, b) => a.ref - b.ref);
    S.mergeScorecard(course);
    return course;
  };

  S.mergeScorecard = function (course) {
    if (!course.scorecard) return;
    for (const h of course.holes) {
      const sc = course.scorecard.find((s) => s.hole === h.ref);
      if (!sc) continue;
      if (!h.par && sc.par) h.par = sc.par;
      if (!h.handicap && sc.handicap) h.handicap = sc.handicap;
      if (!h.yards && sc.yards) h.yards = sc.yards;
    }
  };

  // Overpass servers sometimes answer with an XML/HTML error page (rate
  // limits, timeouts, overload) instead of JSON, occasionally with status 200.
  // Read the body as text, turn such pages into a readable message and move on
  // to the next server; if every server was merely busy, try once more.
  function overpassError(text, status) {
    const t = String(text || '');
    const m = t.match(/<strong[^>]*>\s*Error\s*<\/strong>\s*:?\s*([^<]+)/i) || t.match(/<remark>\s*([^<]+)/i);
    let msg = (m ? m[1] : t.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (/rate_limited|too many requests/i.test(msg) || status === 429) msg = 'too many requests (rate limited)';
    else if (/timeout|timed out/i.test(msg) || status === 504) msg = 'timed out (server busy)';
    else if (/out of memory/i.test(msg)) msg = 'query too large for the server';
    else if (!msg) msg = 'HTTP ' + status;
    return msg.slice(0, 120);
  }
  const BUSY = /rate limited|timed out|busy|HTTP 50\d/;
  const FATAL = /static error|parse error|HTTP 400/;

  async function overpassOnce(url, query, signal, timeoutMs) {
    const host = new URL(url).host;
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    if (signal) signal.addEventListener('abort', onAbort);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs || S.settings.overpassTimeoutMs || 45000);
    let res, text;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(query),
        signal: ctl.signal,
      });
      text = await res.text();
    } catch (e) {
      throw new Error(host + ': ' + (timedOut ? 'timed out (server busy)' : e.name === 'AbortError' ? 'cancelled' : 'unreachable (blocked or offline)'));
    } finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); }
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* an error page */ }
    if (!res.ok || !json || !Array.isArray(json.elements)) {
      throw new Error(host + ': ' + overpassError(json ? json.remark : text, res.status));
    }
    // A runtime error with [out:json] still comes back as JSON, in "remark".
    if (json.remark && /runtime error/i.test(json.remark) && !json.elements.length) {
      throw new Error(host + ': ' + overpassError('<remark>' + json.remark + '</remark>', res.status));
    }
    return json;
  }

  /** Servers to ask, best first: the user's own proxy (a Cloudflare Worker,
   * see worker/) and then the public Overpass servers. */
  function overpassServers() {
    const list = [];
    const px = (S.settings.proxy || '').trim().replace(/\/$/, '');
    if (px) list.push(px + '/overpass');
    return list.concat(S.settings.overpass);
  }

  // Ask the first server; if it has not answered within HEDGE_MS (or fails),
  // also ask the next one, and so on. The first good answer wins and the
  // others are cancelled. Slow public servers no longer hold everything up.
  const HEDGE_MS = 5000;
  // How each server behaved lately (this visit): fast ones are asked first,
  // ones that hung or failed go to the back for 10 minutes.
  const health = {};
  const PENALTY_MS = 10 * 60 * 1000;
  function ranked(servers) {
    const now = Date.now();
    const score = (url, i) => {
      const h = health[url];
      if (!h) return 3000 + i;                                  // untried: keep the given order
      if (h.badUntil > now) return 1e9 + i;                     // failed recently
      if (h.slowUntil > now) return 60000 + i;                  // hung while another answered
      return h.ms + i;                                           // answered: by speed
    };
    return servers.map((u, i) => [u, score(u, i)]).sort((a, b) => a[1] - b[1]).map((a) => a[0]);
  }
  S.serverHealth = health;

  function overpassRace(query) {
    const servers = ranked(overpassServers());
    return new Promise((resolve, reject) => {
      const ctl = new AbortController();
      const errs = [];
      let started = 0, finished = 0, done = false, hedge = null;
      const pending = new Set();
      const launch = () => {
        if (done || started >= servers.length) return;
        const url = servers[started++];
        clearTimeout(hedge);
        hedge = setTimeout(launch, HEDGE_MS);
        const t0 = Date.now();
        pending.add(url);
        overpassOnce(url, query, ctl.signal).then((json) => {
          pending.delete(url);
          health[url] = { ms: Date.now() - t0 };
          if (done) return;
          done = true; clearTimeout(hedge);
          // Anything still running lost the race to this one.
          pending.forEach((u) => { health[u] = Object.assign({}, health[u], { slowUntil: Date.now() + PENALTY_MS }); });
          ctl.abort();
          resolve(json);
        }, (e) => {
          pending.delete(url);
          if (!/cancelled/.test(e.message)) health[url] = { badUntil: Date.now() + (/timed out|unreachable/.test(e.message) ? PENALTY_MS : 20000) };
          errs.push(e.message);
          finished++;
          if (done) return;
          if (started < servers.length) launch();
          else if (finished === started) { done = true; clearTimeout(hedge); reject(errs); }
        });
      };
      launch();
    });
  }

  // ---- answers are kept in the browser's Cache Storage, so reopening a
  // course (or the demo) is instant and spares the public servers.
  const CACHE_NAME = 'golfsimp-overpass-v1';
  const CACHE_DAYS = 14;
  const cacheKey = (q) => 'https://golfsimp.cache/overpass/' + G.hash(q).toString(36) + '-' + q.length;
  async function cacheGet(q) {
    try {
      if (!self.caches) return null;
      const c = await caches.open(CACHE_NAME);
      const r = await c.match(cacheKey(q));
      if (!r) return null;
      const age = Date.now() - +(r.headers.get('x-saved') || 0);
      if (age > CACHE_DAYS * 864e5) { c.delete(cacheKey(q)); return null; }
      return await r.json();
    } catch (e) { return null; }
  }
  async function cachePut(q, json) {
    try {
      if (!self.caches) return;
      const c = await caches.open(CACHE_NAME);
      await c.put(cacheKey(q), new Response(JSON.stringify(json), { headers: { 'content-type': 'application/json', 'x-saved': String(Date.now()) } }));
    } catch (e) { /* storage full or unavailable */ }
  }
  S.clearCache = async () => { try { if (self.caches) await caches.delete(CACHE_NAME); } catch (e) { /* ignore */ } };

  async function overpass(query, opts) {
    opts = opts || {};
    if (!opts.fresh) { const hit = await cacheGet(query); if (hit) return hit; }
    let errs = [];
    const t0 = Date.now();
    for (let pass = 0; pass < 8; pass++) {
      try {
        const json = await overpassRace(query);
        if (json.elements.length || !opts.noCacheEmpty) cachePut(query, json);
        return json;
      } catch (e) { errs = errs.concat(e); }
      // Public servers fail intermittently (busy, or a worker answering with
      // an internal error page); another round usually works. Give up at once
      // only on a genuine query error, or after ~40 s.
      if (errs.every((m) => FATAL.test(m)) || Date.now() - t0 > 45000) break;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
      // Nothing reachable at all (offline or blocked): two rounds are enough.
      if (pass >= 1 && errs.every((m) => /unreachable/.test(m))) break;
      await new Promise((r) => setTimeout(r, Math.min(6000, 1500 + pass * 1500)));
    }
    const uniq = [...new Set(errs)];
    console.warn('Overpass failed:', uniq.join('; '));
    const busy = uniq.every((m) => BUSY.test(m));
    throw Object.assign(new Error(busy
      ? "OpenStreetMap's servers are busy right now. Try again in a minute."
      : "Couldn't reach OpenStreetMap's servers. Try again in a minute, or use Data sources → Test servers."), { overpassDown: true, details: uniq });
  }

  /** Ask every server a tiny question; for the Test servers button. */
  S.testOverpass = function (onEach) {
    const q = '[out:json][timeout:10];node(1);out ids;';
    return Promise.all(overpassServers().map(async (url) => {
      const t = Date.now();
      let r;
      try { await overpassOnce(url, q, null, 15000); r = { url, ok: true, ms: Date.now() - t }; } catch (e) { r = { url, ok: false, ms: Date.now() - t, msg: e.message.replace(/^[^:]+: /, '') }; }
      onEach && onEach(r);
      return r;
    }));
  };
  S.overpass = overpass;

  /** Golf courses inside a lat/lon box: [{type,id,name,center:[lon,lat]}] */
  const courseOf = (el) => {
    const b = el.bounds;
    return {
      type: el.type, id: el.id, name: (el.tags && el.tags.name) || '',
      center: b ? [(b.minlon + b.maxlon) / 2, (b.minlat + b.maxlat) / 2] : [el.lon, el.lat],
      bb: b ? [b.minlat, b.minlon, b.maxlat, b.maxlon] : null,
    };
  };
  S.courseOf = courseOf;

  S.coursesInBBox = async function (s, w, n, e) {
    const q = `[out:json][timeout:25];nwr[leisure=golf_course](${s},${w},${n},${e});out bb tags;`;
    const json = await overpass(q);
    return json.elements.map(courseOf).map((c) => Object.assign(c, { name: c.name || 'Unnamed golf course' }));
  };

  /** Best course in a list for a point and a name. */
  S.pickCourse = function (list, lat, lon, name) {
    if (!list.length) return null;
    const norm = (s) => (s || '').toLowerCase().replace(/golf|club|course|country|the|&|and|[^a-z0-9]/g, '');
    const nn = norm(name);
    list.forEach((c) => {
      c.score = G.haversine(c.center, [lon, lat]);
      if (nn && norm(c.name) && (norm(c.name).includes(nn) || nn.includes(norm(c.name)))) c.score -= 5000;
    });
    return list.sort((a, b) => a.score - b.score)[0];
  };

  /** Nearest golf course to a point, preferring a name match. */
  S.courseNear = async function (lat, lon, name) {
    const q = `[out:json][timeout:25];nwr[leisure=golf_course](around:2500,${lat},${lon});out bb tags;`;
    const json = await overpass(q);
    return S.pickCourse(json.elements.map(courseOf), lat, lon, name);
  };

  /** Fetch a course and everything on it from OSM. */
  // bb ([south, west, north, east], e.g. from a search result) lets the
  // course and everything on it come back in one request instead of two.
  S.loadOsmCourse = async function (type, id, onStatus, bb) {
    const t = { way: 'way', relation: 'rel', node: 'node', w: 'way', r: 'rel', n: 'node' }[type] || type;
    const full = { way: 'way', rel: 'relation', node: 'node' }[t];
    const bodyQuery = (b, withSelf) => {
      const bbox = b.map((v) => v.toFixed(6)).join(',');
      return `[out:json][timeout:45][bbox:${bbox}];
(
  ${withSelf ? `${t}(${id});` : ''}
  nwr[golf];
  nwr[natural~"^(water|wood|scrub|heath|grassland|sand|wetland|tree_row|tree|stone|rock)$"];
  nwr[landuse~"^(forest|meadow)$"];
  way[highway~"^(path|footway|track|service|cycleway|bridleway)$"];
  way[waterway];
  way[building][building!~"^(house|residential|detached|semidetached_house|terrace|apartments|garage|garages|shed|carport|roof)$"];
  nwr[leisure=miniature_golf];
  node[amenity=toilets];
);
out geom;`;
    };
    const pad = (b, p) => [b[0] - p, b[1] - p, b[2] + p, b[3] + p];
    const build = (el, body) => {
      body.elements = body.elements.filter((e) => !(e.type === el.type && e.id === el.id));
      body.elements.unshift(el);
      const course = S.fromOverpass(body, { type: el.type, id: el.id });
      if (el.type === 'node') course.boundary = null;
      return course;
    };
    if (bb && full !== 'node' && bb.every(isFinite) && bb[2] - bb[0] < 0.2 && bb[3] - bb[1] < 0.3) {
      onStatus && onStatus('Fetching the course from OpenStreetMap…');
      const body = await overpass(bodyQuery(pad(bb, 0.0012), true));
      const el = body.elements.find((e) => e.type === full && String(e.id) === String(id));
      if (el && (el.geometry || el.members)) return build(el, body);
      // Element not in that box after all: fall back to the two-step load.
    }
    onStatus && onStatus('Fetching course outline from OpenStreetMap…');
    const head = await overpass(`[out:json][timeout:30];${t}(${id});out geom;`);
    const el = head.elements[0];
    if (!el) throw new Error('OSM element not found');
    let b;
    if (el.type === 'node') {
      // A course mapped as a single point: search a 1.2 km box around it.
      const d = 0.011;
      b = [el.lat - d, el.lon - d / Math.cos(el.lat * G.D2R), el.lat + d, el.lon + d / Math.cos(el.lat * G.D2R)];
    } else {
      const g = geomOf(el);
      const pts = g.coords || [].concat(...g.rings);
      const bx = G.bbox([pts]);
      b = pad([bx[1], bx[0], bx[3], bx[2]], 0.0012);
    }
    onStatus && onStatus('Fetching fairways, greens, bunkers and hazards…');
    return build(el, await overpass(bodyQuery(b, false)));
  };

  // --------------------------------------------------------------- Nominatim
  S.searchNominatim = async function (q) {
    const url = `${S.settings.nominatim}/search?format=jsonv2&limit=12&extratags=1&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('Nominatim ' + res.status);
    const list = await res.json();
    return list.map((r) => ({
      source: 'osm',
      name: r.name || r.display_name.split(',')[0],
      detail: r.display_name,
      isGolf: r.type === 'golf_course' || /golf/i.test(r.display_name),
      center: [parseFloat(r.lon), parseFloat(r.lat)],
      osm: { type: r.osm_type, id: r.osm_id },
      bb: r.boundingbox ? [+r.boundingbox[0], +r.boundingbox[2], +r.boundingbox[1], +r.boundingbox[3]] : null,
      golfCourse: r.category === 'leisure' && r.type === 'golf_course',
    })).sort((a, b) => b.isGolf - a.isGolf);
  };

  // -------------------------------------------------------------- OpenGolfAPI
  // The public schema (github.com/opengolfapi/schema) documents the course
  // record (id, name, latitude, longitude, osm_id, scorecard[{hole,par,
  // handicap_index}]) and /v1/courses/:id/{holes,tees}. The search route is
  // not documented, so a few common shapes are tried; the base URL is set in
  // Settings.
  async function ogaGet(path) {
    const base = S.settings.ogaBase.replace(/\/$/, '');
    const headers = { Accept: 'application/json' };
    if (S.settings.ogaKey) { headers['X-API-Key'] = S.settings.ogaKey; headers.Authorization = 'Bearer ' + S.settings.ogaKey; }
    const res = await fetch(base + path, { headers });
    if (!res.ok) throw new Error('OpenGolfAPI ' + res.status + ' ' + path);
    return res.json();
  }
  const listOf = (j) => Array.isArray(j) ? j : (j && (j.data || j.courses || j.results || j.items)) || [];

  S.ogaSearch = async function (q) {
    const e = encodeURIComponent(q);
    const tries = [`/v1/courses/search?q=${e}`, `/v1/courses?search=${e}`, `/v1/courses?q=${e}`, `/v1/courses?name=${e}`];
    let lastErr;
    for (const p of tries) {
      try {
        const list = listOf(await ogaGet(p));
        if (list.length) return list.map(S.ogaNormalize).filter(Boolean);
      } catch (err) { lastErr = err; }
    }
    if (lastErr) throw lastErr;
    return [];
  };

  S.ogaNormalize = function (c) {
    if (!c) return null;
    const lat = parseFloat(c.latitude ?? c.lat ?? (c.location && c.location.lat));
    const lon = parseFloat(c.longitude ?? c.lon ?? c.lng ?? (c.location && (c.location.lon ?? c.location.lng)));
    const sc = (c.scorecard || []).map((s) => ({
      hole: parseInt(s.hole ?? s.number, 10), par: parseInt(s.par, 10) || null,
      handicap: parseInt(s.handicap_index ?? s.handicap, 10) || null,
      yards: parseInt(s.yards ?? s.yardage, 10) || null,
    })).filter((s) => s.hole);
    return {
      source: 'opengolfapi', id: c.id, name: c.name || 'Course',
      detail: [c.city, c.state, c.country].filter(Boolean).join(', '),
      center: isFinite(lat) && isFinite(lon) ? [lon, lat] : null,
      osm: S.parseOsmId(c.osm_id), scorecard: sc.length ? sc : null,
      holesCount: c.holes, par: c.par, raw: c, isGolf: true,
    };
  };

  S.parseOsmId = function (v) {
    if (v == null || v === '') return null;
    const m = String(v).match(/(node|way|relation|[nwr])\s*[/:]?\s*(\d+)/i);
    if (m) return { type: { n: 'node', w: 'way', r: 'relation' }[m[1][0].toLowerCase()], id: m[2] };
    if (/^\d+$/.test(String(v))) return { type: 'way', id: String(v), guess: true };
    return null;
  };

  /** Hole data from /v1/courses/:id/holes, read leniently. Holes that carry
   * tee and green coordinates become hole lines. */
  S.ogaHoles = async function (id) {
    const j = await ogaGet(`/v1/courses/${encodeURIComponent(id)}/holes`);
    return S.ogaParseHoles(listOf(j).length ? listOf(j) : (j.holes || []));
  };

  S.ogaParseHoles = function (list) {
    const pt = (o, pre) => {
      if (!o) return null;
      const lat = o[pre + '_lat'] ?? o[pre + '_latitude'] ?? (o[pre] && (o[pre].lat ?? o[pre].latitude));
      const lon = o[pre + '_lon'] ?? o[pre + '_lng'] ?? o[pre + '_longitude'] ?? (o[pre] && (o[pre].lon ?? o[pre].lng ?? o[pre].longitude));
      return lat != null && lon != null ? [parseFloat(lon), parseFloat(lat)] : null;
    };
    const card = [], holes = [];
    for (const h of list) {
      const n = parseInt(h.hole ?? h.number ?? h.hole_number, 10);
      if (!n) continue;
      const par = parseInt(h.par, 10) || null;
      const hcp = parseInt(h.handicap_index ?? h.handicap ?? h.hcp, 10) || null;
      const yards = parseInt(h.yards ?? h.yardage ?? h.distance, 10) || null;
      card.push({ hole: n, par, handicap: hcp, yards });
      const tee = pt(h, 'tee'), green = pt(h, 'green') || pt(h, 'pin');
      if (tee && green) holes.push({ ref: n, par, handicap: hcp, yards, name: '', path: [tee, green] });
    }
    return { scorecard: card, holes };
  };

  // ------------------------------------------------------------------ import
  /** Accepts GolfSimp JSON, Overpass JSON, GeoJSON or an OpenGolfAPI record. */
  S.importJSON = function (j) {
    if (j && j.version && Array.isArray(j.features) && Array.isArray(j.holes)) return { course: j };
    if (j && Array.isArray(j.elements)) return { course: S.fromOverpass(j) };
    if (j && j.type === 'FeatureCollection') return { course: S.fromGeoJSON(j) };
    const rec = j && (j.course || j.data || j);
    if (rec && (rec.latitude != null || rec.scorecard)) return { oga: S.ogaNormalize(rec) };
    throw new Error('Unrecognised file: expected GolfSimp, Overpass, GeoJSON or OpenGolfAPI JSON');
  };

  S.fromGeoJSON = function (fc) {
    const els = [], pois = [];
    let id = 1;
    for (const f of fc.features || []) {
      const p = f.properties || {};
      const g = f.geometry;
      if (!g) continue;
      if (p.kind === 'poi' && g.type === 'Point') { pois.push({ label: p.label || p.name || 'POI', coord: g.coordinates }); continue; }
      const tags = Object.assign({}, p);
      if (p.kind && !S.classify(tags, g.type !== 'LineString')) Object.assign(tags, kindToTags(p.kind));
      const ll = (c) => ({ lon: c[0], lat: c[1] });
      if (g.type === 'Point') els.push({ type: 'node', id: id++, lon: g.coordinates[0], lat: g.coordinates[1], tags });
      else if (g.type === 'LineString') els.push({ type: 'way', id: id++, geometry: g.coordinates.map(ll), tags });
      else if (g.type === 'Polygon') {
        els.push({ type: 'relation', id: id++, tags: Object.assign({ type: 'multipolygon' }, tags),
          members: g.coordinates.map((r, i) => ({ type: 'way', role: i ? 'inner' : 'outer', geometry: r.map(ll) })) });
      } else if (g.type === 'MultiPolygon') {
        els.push({ type: 'relation', id: id++, tags: Object.assign({ type: 'multipolygon' }, tags),
          members: [].concat(...g.coordinates.map((poly) => poly.map((r, i) => ({ type: 'way', role: i ? 'inner' : 'outer', geometry: r.map(ll) })))) });
      }
    }
    const c = S.fromOverpass({ elements: els });
    // Labels derived from tagged features (e.g. a driving range) are already there.
    pois.forEach((p) => {
      if (!c.pois.some((q) => q.label === p.label && G.haversine(q.coord, p.coord) < 30)) c.pois.push(p);
    });
    c.source = 'GeoJSON';
    if (fc.name) c.name = fc.name;
    return c;
  };

  function kindToTags(kind) {
    return ({
      fairway: { golf: 'fairway' }, green: { golf: 'green' }, tee: { golf: 'tee' }, bunker: { golf: 'bunker' },
      rough: { golf: 'rough' }, water: { natural: 'water' }, creek: { waterway: 'stream' }, woods: { natural: 'wood' },
      fescue: { natural: 'scrub' }, cartpath: { golf: 'cartpath' }, building: { building: 'yes' },
      range: { golf: 'driving_range' }, tree: { natural: 'tree' }, hole: { golf: 'hole' }, boundary: { leisure: 'golf_course' },
      bridge: { highway: 'path', bridge: 'yes' }, rock: { natural: 'stone' },
    })[kind] || {};
  }
  S.kindToTags = kindToTags;

  S.toGeoJSON = function (course) {
    const feats = [];
    if (course.boundary) feats.push({ type: 'Feature', properties: { kind: 'boundary', leisure: 'golf_course', name: course.name }, geometry: { type: 'Polygon', coordinates: course.boundary } });
    for (const f of course.features) {
      const props = Object.assign({}, f.tags || {}, { kind: f.kind });
      const geometry = f.type === 'polygon' ? { type: 'Polygon', coordinates: f.rings }
        : f.type === 'line' ? { type: 'LineString', coordinates: f.coords } : { type: 'Point', coordinates: f.coord };
      feats.push({ type: 'Feature', properties: props, geometry });
    }
    for (const h of course.holes) {
      feats.push({ type: 'Feature', properties: { kind: 'hole', golf: 'hole', ref: String(h.ref), par: h.par ? String(h.par) : undefined, handicap: h.handicap ? String(h.handicap) : undefined }, geometry: { type: 'LineString', coordinates: h.path } });
    }
    for (const p of course.pois) feats.push({ type: 'Feature', properties: { kind: 'poi', label: p.label }, geometry: { type: 'Point', coordinates: p.coord } });
    return { type: 'FeatureCollection', name: course.name, features: feats };
  };

  window.S = S;
})();
