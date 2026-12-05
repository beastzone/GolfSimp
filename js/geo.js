/* GolfSimp — geometry helpers.
 * Coordinates in the course model are [lon, lat]. Rendering uses a local
 * projection in metres: x grows east, y grows south (SVG convention). */
(function () {
  'use strict';
  const G = {};
  const R = 6378137;
  const D2R = Math.PI / 180;
  G.D2R = D2R;
  G.WORLD = 2 * Math.PI * R;

  G.mercX = (lon) => R * lon * D2R;
  G.mercY = (lat) => R * Math.log(Math.tan(Math.PI / 4 + (lat * D2R) / 2));
  G.invMercX = (mx) => mx / R / D2R;
  G.invMercY = (my) => (2 * Math.atan(Math.exp(my / R)) - Math.PI / 2) / D2R;

  /** Local Web-Mercator projection scaled to true metres at lat0. */
  G.projection = function (lat0, lon0) {
    const k = Math.cos(lat0 * D2R);
    const mx0 = G.mercX(lon0);
    const my0 = G.mercY(lat0);
    return {
      k, mx0, my0, lat0, lon0,
      fwd: (p) => [(G.mercX(p[0]) - mx0) * k, -(G.mercY(p[1]) - my0) * k],
      inv: (q) => [G.invMercX(q[0] / k + mx0), G.invMercY(-q[1] / k + my0)],
    };
  };

  /** Great-circle distance in metres between [lon,lat] points. */
  G.haversine = function (a, b) {
    const dLat = (b[1] - a[1]) * D2R;
    const dLon = (b[0] - a[0]) * D2R;
    const s = Math.sin(dLat / 2) ** 2 +
      Math.cos(a[1] * D2R) * Math.cos(b[1] * D2R) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  };

  G.dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  G.sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  G.add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  G.mul = (a, s) => [a[0] * s, a[1] * s];
  G.norm = (v) => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };

  G.length = function (pts) {
    let s = 0;
    for (let i = 1; i < pts.length; i++) s += G.dist(pts[i - 1], pts[i]);
    return s;
  };

  /** Point and unit direction at distance d along a polyline. */
  G.along = function (pts, d) {
    if (pts.length < 2) return { p: pts[0], dir: [0, -1] };
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const seg = G.dist(pts[i - 1], pts[i]);
      if (acc + seg >= d || i === pts.length - 1) {
        const t = seg ? Math.max(0, Math.min(1, (d - acc) / seg)) : 0;
        const a = pts[i - 1], b = pts[i];
        return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dir: G.norm(G.sub(b, a)) };
      }
      acc += seg;
    }
    return { p: pts[pts.length - 1], dir: [0, -1] };
  };

  G.resample = function (pts, step) {
    const L = G.length(pts);
    const n = Math.max(1, Math.round(L / step));
    const out = [];
    for (let i = 0; i <= n; i++) out.push(G.along(pts, (L * i) / n).p);
    return out;
  };

  /** Closest point on a polyline: distance, arc length s and point q. */
  G.closest = function (p, pts) {
    let best = { d: Infinity, s: 0, q: pts[0] };
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const ab = G.sub(b, a);
      const L2 = ab[0] * ab[0] + ab[1] * ab[1];
      let t = L2 ? ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1]) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const q = [a[0] + ab[0] * t, a[1] + ab[1] * t];
      const d = G.dist(p, q);
      const seg = Math.sqrt(L2);
      if (d < best.d) best = { d, s: acc + seg * t, q };
      acc += seg;
    }
    return best;
  };

  G.area = function (ring) {
    let s = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      s += (ring[j][0] * ring[i][1]) - (ring[i][0] * ring[j][1]);
    }
    return s / 2;
  };

  G.centroid = function (ring) {
    let a = 0, cx = 0, cy = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
      a += f;
      cx += (ring[j][0] + ring[i][0]) * f;
      cy += (ring[j][1] + ring[i][1]) * f;
    }
    if (Math.abs(a) < 1e-12) {
      const n = ring.length || 1;
      return [ring.reduce((s, p) => s + p[0], 0) / n, ring.reduce((s, p) => s + p[1], 0) / n];
    }
    return [cx / (3 * a), cy / (3 * a)];
  };

  G.pip = function (p, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };

  /** Even-odd point-in-polygon over several rings (outer + holes). */
  G.pipRings = function (p, rings) {
    let n = 0;
    for (const r of rings) if (G.pip(p, r)) n++;
    return n % 2 === 1;
  };

  G.bbox = function (lists) {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const pts of lists) {
      for (const p of pts) {
        if (p[0] < b[0]) b[0] = p[0];
        if (p[1] < b[1]) b[1] = p[1];
        if (p[0] > b[2]) b[2] = p[0];
        if (p[1] > b[3]) b[3] = p[1];
      }
    }
    return b;
  };

  G.bboxOverlap = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

  /** Chaikin corner cutting, used to give OSM polygons an illustrated look. */
  G.chaikin = function (pts, iter, closed) {
    let p = pts;
    if (closed && p.length > 1 && G.dist(p[0], p[p.length - 1]) < 1e-9) p = p.slice(0, -1);
    for (let k = 0; k < iter; k++) {
      if (p.length < 3) break;
      const out = [];
      const n = p.length;
      if (!closed) out.push(p[0]);
      for (let i = 0; i < (closed ? n : n - 1); i++) {
        const a = p[i], b = p[(i + 1) % n];
        out.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
        out.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
      }
      if (!closed) out.push(p[n - 1]);
      p = out;
    }
    return p;
  };

  G.hull = function (points) {
    const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (p.length < 3) return p;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const q of p) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
      lower.push(q);
    }
    for (let i = p.length - 1; i >= 0; i--) {
      const q = p[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
      upper.push(q);
    }
    upper.pop(); lower.pop();
    return lower.concat(upper);
  };

  G.rotate = function (p, rad, c) {
    const cs = Math.cos(rad), sn = Math.sin(rad);
    const x = p[0] - c[0], y = p[1] - c[1];
    return [c[0] + x * cs - y * sn, c[1] + x * sn + y * cs];
  };

  /** Variable-width buffer around a polyline, returned as one closed ring
   * with round caps. widthFn(t) gives the half-width for t in [0,1]. */
  G.bufferLine = function (pts, widthFn, step) {
    step = step || 4;
    const P = G.resample(pts, step);
    const n = P.length;
    if (n < 2) return [];
    const segDir = [];
    for (let i = 0; i < n - 1; i++) segDir.push(G.norm(G.sub(P[i + 1], P[i])));
    const left = [], right = [], dirs = [];
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const w = widthFn(t);
      // Average the direction over a window ~ the half-width to keep the
      // inside of bends from folding over.
      const k = Math.max(1, Math.round(w / step));
      let dx = 0, dy = 0;
      for (let j = Math.max(0, i - k); j <= Math.min(n - 2, i + k - 1); j++) { dx += segDir[j][0]; dy += segDir[j][1]; }
      const d = G.norm([dx, dy]);
      dirs.push(d);
      const nrm = [-d[1], d[0]];
      left.push(G.add(P[i], G.mul(nrm, w)));
      right.push(G.sub(P[i], G.mul(nrm, w)));
    }
    const ring = left.slice();
    const cap = (p, d, w, back) => {
      const nrm = [-d[1], d[0]];
      const out = [];
      for (let a = 1; a < 12; a++) {
        const th = (a / 12) * Math.PI;
        const s = back ? -1 : 1;
        out.push([
          p[0] + s * (nrm[0] * w * Math.cos(th) + d[0] * w * Math.sin(th)),
          p[1] + s * (nrm[1] * w * Math.cos(th) + d[1] * w * Math.sin(th)),
        ]);
      }
      return out;
    };
    ring.push(...cap(P[n - 1], dirs[n - 1], widthFn(1), false));
    for (let i = n - 1; i >= 0; i--) ring.push(right[i]);
    ring.push(...cap(P[0], dirs[0], widthFn(0), true));
    return ring;
  };

  /** Join open way fragments (multipolygon members) into closed rings. */
  G.joinWays = function (ways) {
    const eq = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
    const pool = ways.filter((w) => w && w.length > 1).map((w) => w.slice());
    const rings = [];
    while (pool.length) {
      let cur = pool.shift();
      let guard = 0;
      while (!eq(cur[0], cur[cur.length - 1]) && guard++ < 100000) {
        const end = cur[cur.length - 1];
        const idx = pool.findIndex((w) => eq(w[0], end) || eq(w[w.length - 1], end));
        if (idx < 0) break;
        let w = pool.splice(idx, 1)[0];
        if (!eq(w[0], end)) w = w.reverse();
        cur = cur.concat(w.slice(1));
      }
      if (cur.length >= 4) rings.push(cur);
    }
    return rings;
  };

  /** Small seeded PRNG (mulberry32). */
  G.rng = function (seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  G.hash = function (str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  };

  window.G = G;
})();
