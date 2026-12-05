/* GolfSimp — synthetic demo course.
 * Generates an OSM/Overpass-shaped JSON document for a fictional 9-hole
 * course so the app works offline and exercises the same parser as real
 * OpenStreetMap data. */
(function () {
  'use strict';
  const LAT0 = 44.951, LON0 = -93.412;

  // Hole centre lines in metres (x east, y north): tee, [dogleg], green.
  const HOLES = [
    { par: 4, hcp: 3, pts: [[0, 0], [10, 370]] },
    { par: 4, hcp: 7, pts: [[70, 410], [200, 470], [370, 480]] },
    { par: 3, hcp: 9, pts: [[420, 440], [430, 280]] },
    { par: 5, hcp: 1, pts: [[480, 250], [500, -100], [420, -220]] },
    { par: 3, hcp: 8, pts: [[350, -260], [160, -250]] },
    { par: 5, hcp: 2, pts: [[130, -190], [160, 150], [220, 300]] },
    { par: 4, hcp: 5, pts: [[290, 320], [320, 40]] },
    { par: 3, hcp: 6, pts: [[330, -10], [300, -170]] },
    { par: 4, hcp: 4, pts: [[40, -330], [30, -170], [-40, -70]] },
  ];

  function build() {
    const rnd = G.rng(7);
    const P = G.projection(LAT0, LON0);
    const ll = (p) => { const q = P.inv([p[0], -p[1]]); return { lon: q[0], lat: q[1] }; };
    const els = [];
    let id = 1;
    const ring = (pts, tags) => {
      const g = pts.map(ll);
      g.push(g[0]);
      const nodes = g.map((_, i) => (i === g.length - 1 ? -1000 : -(1000 + i)));
      els.push({ type: 'way', id: id++, nodes, geometry: g, tags });
    };
    const line = (pts, tags) => els.push({ type: 'way', id: id++, geometry: pts.map(ll), tags });
    const node = (p, tags) => { const q = ll(p); els.push({ type: 'node', id: id++, lat: q.lat, lon: q.lon, tags }); };
    const blob = (c, rx, ry, rot, wobble, n) => {
      n = n || 28;
      const out = [];
      const ph = rnd() * 6.28;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const w = 1 + wobble * Math.sin(a * 3 + ph) + wobble * 0.5 * Math.sin(a * 5 + ph * 2);
        const x = Math.cos(a) * rx * w, y = Math.sin(a) * ry * w;
        out.push([c[0] + x * Math.cos(rot) - y * Math.sin(rot), c[1] + x * Math.sin(rot) + y * Math.cos(rot)]);
      }
      return out;
    };
    const rect = (c, w, h, rot) => [[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) =>
      [c[0] + x * Math.cos(rot) - y * Math.sin(rot), c[1] + x * Math.sin(rot) + y * Math.cos(rot)]);

    const allPts = [];
    HOLES.forEach((h, i) => {
      const pts = h.pts;
      const L = G.length(pts);
      const d0 = G.norm(G.sub(pts[1], pts[0]));
      const gEnd = G.along(pts, L);
      const ang = Math.atan2(gEnd.dir[1], gEnd.dir[0]);
      allPts.push(...pts);
      line(pts, { golf: 'hole', ref: String(i + 1), par: String(h.par), handicap: String(h.hcp) });

      // Tee boxes behind / in front of the tee point.
      const teeAng = Math.atan2(d0[1], d0[0]);
      [-14, 4, 20].forEach((off, k) => {
        if (h.par === 3 && k === 2) return;
        ring(rect(G.add(pts[0], G.mul(d0, off)), 4.5 + k, 7 - k, teeAng), { golf: 'tee' });
      });

      // Green, pin and green-side bunkers.
      const gc = pts[pts.length - 1];
      ring(blob(gc, 17, 13, ang, 0.12), { golf: 'green' });
      node(G.add(gc, [rnd() * 6 - 3, rnd() * 6 - 3]), { golf: 'pin' });
      const nB = h.par === 3 ? 3 : 2;
      for (let k = 0; k < nB; k++) {
        const side = k % 2 ? 1 : -1;
        const a = ang + Math.PI + side * (0.9 + rnd() * 0.5) + (k === 2 ? Math.PI * 0.95 : 0);
        const c = G.add(gc, [Math.cos(a) * 24, Math.sin(a) * 20]);
        ring(blob(c, 9 + rnd() * 3, 5, a + Math.PI / 2, 0.14), { golf: 'bunker' });
      }

      // Fairway and fairway bunkers.
      if (h.par > 3) {
        const s0 = Math.min(L * 0.3, 150), s1 = L - 26;
        const sub = [G.along(pts, s0).p];
        let acc = 0;
        for (let k = 1; k < pts.length - 1; k++) { acc += G.dist(pts[k - 1], pts[k]); if (acc > s0 && acc < s1) sub.push(pts[k]); }
        sub.push(G.along(pts, s1).p);
        const ph = rnd() * 6;
        ring(G.bufferLine(sub, (t) => 16 + 4 * Math.sin(t * 7 + ph) + (t > 0.85 ? -4 : 0), 6), { golf: 'fairway' });
        const fb = G.along(pts, Math.min(230, L - 90));
        const side = rnd() > 0.5 ? 1 : -1;
        const c = G.add(fb.p, G.mul([-fb.dir[1], fb.dir[0]], side * 21));
        ring(blob(c, 11, 5.5, Math.atan2(fb.dir[1], fb.dir[0]), 0.15), { golf: 'bunker' });
      }
    });

    // Water.
    ring(blob([200, -310], 48, 24, 0.1, 0.15), { natural: 'water' });
    ring(blob([300, 410], 34, 18, -0.3, 0.2), { natural: 'water', golf: 'water_hazard' });
    ring(blob([228, 150], 22, 62, 0.15, 0.12), { natural: 'water' });
    line([[-60, 190], [-10, 176], [40, 182], [110, 172]], { waterway: 'stream' });
    line([[440, 90], [470, 62], [520, 70], [560, 60]], { waterway: 'stream' });

    // Native / fescue areas.
    ring(blob([425, 70], 16, 70, 0.05, 0.2), { natural: 'scrub' });
    ring(blob([62, 250], 14, 50, 0.0, 0.2), { natural: 'scrub' });
    ring(blob([250, 520], 70, 12, 0.05, 0.2), { natural: 'grassland' });
    ring(blob([-10, -220], 14, 40, 0.1, 0.2), { natural: 'scrub' });

    // Practice facilities and clubhouse.
    ring([[-260, -30], [-130, -30], [-120, 250], [-250, 250]], { golf: 'driving_range' });
    ring(rect([-190, -50], 60, 6, 0), { golf: 'tee' });
    ring(rect([-115, -120], 16, 9, 0.2), { building: 'yes', golf: 'clubhouse', name: 'Clubhouse' });
    ring(blob([-165, -135], 22, 14, 0, 0.1), { leisure: 'miniature_golf' });
    ring(blob([-70, -150], 14, 9, 0, 0.1), { golf: 'green' });
    ring(rect([235, -100], 4, 3, 0), { building: 'yes' });
    node([238, -92], { amenity: 'toilets' });

    // Cart path that strings the holes together.
    const cp = [[-95, -100]];
    HOLES.forEach((h) => {
      const pts = h.pts;
      const d = G.norm(G.sub(pts[1], pts[0]));
      const n = [d[1], -d[0]];
      cp.push(G.add(pts[0], G.mul(n, 30)));
      const L = G.length(pts);
      const mid = G.along(pts, L * 0.55);
      cp.push(G.add(mid.p, G.mul([mid.dir[1], -mid.dir[0]], 42)));
      const e = G.along(pts, L);
      cp.push(G.add(e.p, G.mul([e.dir[1], -e.dir[0]], 34)));
    });
    cp.push([-80, -95]);
    line(G.chaikin(cp, 2, false), { highway: 'path', golf: 'cartpath' });

    // Course boundary: padded hull around everything.
    const hullPts = allPts.concat([[-270, -60], [-250, 260], [-140, -160]]);
    const hull = G.hull(hullPts);
    const c = G.centroid(hull);
    const padded = hull.map((p) => G.add(p, G.mul(G.norm(G.sub(p, c)), 85)));
    const boundary = G.chaikin(padded, 3, true);
    els.unshift({ type: 'way', id: 999999, nodes: boundary.map((_, i) => i).concat([0]),
      geometry: boundary.concat([boundary[0]]).map(ll),
      tags: { leisure: 'golf_course', name: 'Sample Course (offline, made up)' } });

    // Scattered trees away from the playing corridors.
    const bb = G.bbox([boundary]);
    let placed = 0;
    for (let k = 0; k < 4000 && placed < 260; k++) {
      const p = [bb[0] + rnd() * (bb[2] - bb[0]), bb[1] + rnd() * (bb[3] - bb[1])];
      if (!G.pip(p, boundary)) continue;
      if (HOLES.some((h) => G.closest(p, h.pts).d < 48)) continue;
      if (p[0] < -110 && p[1] > -60) continue;
      node(p, { natural: 'tree' });
      placed++;
    }
    return { elements: els };
  }

  window.Demo = {
    overpassJSON: build,
    course: () => {
      const c = S.fromOverpass(build());
      c.source = 'Offline sample layout (made up, not a real place)';
      return c;
    },
  };
})();
