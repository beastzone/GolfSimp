/* GolfSimp — SVG renderers for the whole-course map and single-hole views. */
(function () {
  'use strict';
  const Rn = {};
  const f1 = (v) => (Math.round(v * 10) / 10).toString();
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  Rn.esc = esc;

  const ringD = (r) => 'M' + r.map((p) => f1(p[0]) + ' ' + f1(p[1])).join('L') + 'Z';
  const ringsD = (rings) => rings.map(ringD).join('');
  const lineD = (pts) => 'M' + pts.map((p) => f1(p[0]) + ' ' + f1(p[1])).join('L');

  Rn.COLORS = {
    bg: '#fbf3d9', woods: '#1d4a2b', woodsDot: '#163c22', woodsEdge: '#143720',
    rough: '#2f7444', roughEdge: '#285f39', fairway: '#8dcb7b', fairwayEdge: '#2a6a3a',
    green: '#c9ebb8', bunker: '#fbf8ea', bunkerEdge: '#8b7547', fescue: '#c4a566', fescueTuft: '#9b7d43',
    water: '#7fb1dc', waterEdge: '#5a8fbf', path: '#a6b6a3', building: '#b51f2a', range: '#3a8250',
    badge: '#fbf3da', badgeEdge: '#1b3a24', ink: '#16301e',
  };
  const C = Rn.COLORS;

  Rn.LEGEND = [
    ['Fairway', C.fairway, C.fairwayEdge], ['Green and tees', C.green, C.fairwayEdge], ['Bunker', C.bunker, C.bunkerEdge],
    ['Fescue', C.fescue, C.fescueTuft], ['Water', C.water, C.waterEdge], ['Rough', C.rough, C.roughEdge], ['Woods', C.woods, C.woodsEdge],
  ];

  // Bright edge colours that stay readable on top of aerial imagery.
  Rn.OUTLINE = {
    fairway: '#b6ff5c', green: '#3dffd0', tee: '#ffffff', bunker: '#ffe14d', water: '#4fc3ff', fescue: '#ffa94d',
    woods: '#ff6bd5', rough: '#d8ffb0', range: '#d8ffb0', building: '#ff5252', creek: '#4fc3ff', cartpath: '#e6e6e6',
    bridge: '#e6e6e6', treerow: '#ff6bd5', hole: '#ffffff',
  };
  Rn.OUTLINE_LEGEND = [['Fairway', 'fairway'], ['Green', 'green'], ['Tee', 'tee'], ['Bunker', 'bunker'], ['Water', 'water'],
    ['Fescue', 'fescue'], ['Woods', 'woods'], ['Hole line', 'hole']];
  const OUT_ORDER = ['woods', 'fescue', 'rough', 'range', 'water', 'fairway', 'tee', 'green', 'bunker', 'building'];

  /** Thin, constant-width outlines of the mapped data (unsmoothed), for
   * checking it against the satellite image underneath. */
  function outlinesSVG(feats, holes, boundary) {
    const ve = 'vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"';
    const o = [];
    const twice = (d, col, extra, f) => {
      const id = f ? ` data-f="${f.i}"` : '';
      o.push(`<path${id} d="${d}" fill="none" stroke="#000" stroke-opacity=".55" stroke-width="4" ${extra || ''} ${ve}/>`);
      o.push(`<path${id} d="${d}" fill="${f && f.rings ? col : 'none'}" fill-opacity=".1" stroke="${col}" stroke-width="2" ${extra || ''} ${ve} fill-rule="evenodd"/>`);
    };
    if (boundary) twice(ringsD(boundary), '#ffffff', 'stroke-dasharray="10 7"');
    OUT_ORDER.forEach((k) => feats.filter((f) => f.kind === k && f.rings).forEach((f) => twice(ringsD(f.rings), Rn.OUTLINE[k], '', f)));
    feats.filter((f) => f.coords && Rn.OUTLINE[f.kind]).forEach((f) =>
      twice(lineD(f.coords), Rn.OUTLINE[f.kind], f.kind === 'cartpath' ? 'stroke-dasharray="5 4"' : '', f));
    (holes || []).forEach((h) => twice(lineD(h.L), Rn.OUTLINE.hole, 'stroke-dasharray="7 5"'));
    return o.join('');
  }

  /** Project a course once per render. */
  function prepare(course, smooth) {
    const P = G.projection(course.center[1], course.center[0]);
    const sm = (r, closed) => (smooth ? G.chaikin(r, 2, closed) : r);
    const feats = course.features.map((f, i) => {
      const o = { kind: f.kind, type: f.type, tags: f.tags || {}, id: f.id, i };
      if (f.type === 'polygon') {
        o.rings = f.rings.map((r) => sm(r.map(P.fwd), true));
        o.bb = G.bbox(o.rings);
        o.c = G.centroid(o.rings[0]);
        o.area = Math.abs(G.area(o.rings[0]));
      } else if (f.type === 'line') {
        o.coords = sm(f.coords.map(P.fwd), false);
        o.bb = G.bbox([o.coords]);
      } else {
        o.p = P.fwd(f.coord);
        o.bb = [o.p[0], o.p[1], o.p[0], o.p[1]];
      }
      return o;
    });
    const holes = course.holes.map((h) => Object.assign({}, h, { L: h.path.map(P.fwd), B: h.badge ? P.fwd(h.badge) : null }));
    const boundary = course.boundary ? course.boundary.map((r) => sm(r.map(P.fwd), true)) : null;
    const pois = course.pois.map((p, i) => ({ label: p.label, p: P.fwd(p.coord), i }));
    assignToHoles(feats, holes);
    return { P, feats, holes, boundary, pois };
  }
  Rn.prepare = prepare;

  // Which hole owns each fairway, green, tee and bunker. On a tight course
  // the holes run side by side, so a hole drawing must leave out its
  // neighbours' playing areas. Sets f.hole to the hole index, or -1.
  const PLAY = /^(fairway|green|tee|bunker)$/;
  function assignToHoles(feats, holes) {
    const hs = holes.filter((h) => h.L && h.L.length > 1).map((h) => {
      const L = G.length(h.L);
      return { h, L, samples: G.resample(h.L, 4), end: h.L[h.L.length - 1], start: h.L[0] };
    });
    const idxOf = new Map(holes.map((h, i) => [h, i]));
    feats.forEach((f) => {
      f.hole = -1;
      if (!PLAY.test(f.kind) || !f.rings || !hs.length) return;
      let best = -1, bestScore = Infinity;
      hs.forEach((H) => {
        let score;
        const cl = G.closest(f.c, H.h.L);
        if (f.kind === 'green') {
          score = G.pipRings(H.end, f.rings) ? 0 : G.dist(f.c, H.end);
          if (score > 70) return;
        } else if (f.kind === 'tee') {
          // Tees sit at (or behind) the start of their hole.
          score = cl.d + Math.max(0, cl.s - 0.3 * H.L) * 0.8;
          if (score > 90) return;
        } else if (f.kind === 'fairway') {
          const inside = H.samples.filter((q) => G.pipRings(q, f.rings)).length * 4;
          score = inside > 0 ? -inside : cl.d;
          if (score > 70) return;
        } else {
          // Bunkers: nearest hole line, but greenside ones go with the green.
          score = Math.min(cl.d, Math.max(0, G.dist(f.c, H.end) - 12));
          if (score > 60) return;
        }
        if (score < bestScore) { bestScore = score; best = idxOf.get(H.h); }
      });
      f.hole = best;
      f.holeScore = bestScore;
    });
    // A hole has one green: a second one nearby is a practice green.
    const bestGreen = {};
    feats.forEach((f) => { if (f.kind === 'green' && f.hole >= 0 && (!bestGreen[f.hole] || f.holeScore < bestGreen[f.hole].holeScore)) bestGreen[f.hole] = f; });
    feats.forEach((f) => { if (f.kind === 'green' && f.hole >= 0 && bestGreen[f.hole] !== f) f.hole = -1; });
  }

  /** Esri World Imagery tiles covering a local bbox, as SVG <image>s. */
  Rn.tiles = function (P, bb, mpp) {
    const W = G.WORLD;
    let z = Math.ceil(Math.log2((W * P.k) / (256 * Math.max(mpp, 0.05))));
    z = Math.max(2, Math.min(19, z));
    const toMerc = (x, y) => [x / P.k + P.mx0, -y / P.k + P.my0];
    let out;
    for (;;) {
      const size = W / 2 ** z;
      const a = toMerc(bb[0], bb[1]), b = toMerc(bb[2], bb[3]);
      const tx0 = Math.floor((a[0] + W / 2) / size), tx1 = Math.floor((b[0] + W / 2) / size);
      const ty0 = Math.floor((W / 2 - a[1]) / size), ty1 = Math.floor((W / 2 - b[1]) / size);
      const n = (tx1 - tx0 + 1) * (ty1 - ty0 + 1);
      if (n > 180 && z > 2) { z--; continue; }
      out = [];
      for (let tx = tx0; tx <= tx1; tx++) {
        for (let ty = ty0; ty <= ty1; ty++) {
          const x = (-W / 2 + tx * size - P.mx0) * P.k;
          const y = -(W / 2 - ty * size - P.my0) * P.k;
          const w = size * P.k;
          out.push(`<image href="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${ty}/${tx}" x="${f1(x)}" y="${f1(y)}" width="${f1(w * 1.004)}" height="${f1(w * 1.004)}" preserveAspectRatio="none"/>`);
        }
      }
      break;
    }
    return out.join('');
  };

  function patterns(prefix, s) {
    // s = pattern scale in metres
    return `
<pattern id="${prefix}woods" patternUnits="userSpaceOnUse" width="${f1(6 * s)}" height="${f1(6 * s)}">
  <rect width="${f1(6 * s)}" height="${f1(6 * s)}" fill="${C.woods}"/>
  <circle cx="${f1(1.5 * s)}" cy="${f1(1.5 * s)}" r="${f1(0.75 * s)}" fill="${C.woodsDot}"/>
  <circle cx="${f1(4.5 * s)}" cy="${f1(4.5 * s)}" r="${f1(0.75 * s)}" fill="${C.woodsDot}"/>
</pattern>
<pattern id="${prefix}fescue" patternUnits="userSpaceOnUse" width="${f1(8 * s)}" height="${f1(7 * s)}">
  <rect width="${f1(8 * s)}" height="${f1(7 * s)}" fill="${C.fescue}"/>
  <path d="M${f1(1 * s)} ${f1(3 * s)}l${f1(0.8 * s)} -${f1(1.4 * s)}l${f1(0.8 * s)} ${f1(1.4 * s)}M${f1(5 * s)} ${f1(6.3 * s)}l${f1(0.8 * s)} -${f1(1.4 * s)}l${f1(0.8 * s)} ${f1(1.4 * s)}" fill="none" stroke="${C.fescueTuft}" stroke-width="${f1(0.45 * s)}" stroke-linecap="round"/>
</pattern>`;
  }

  // ------------------------------------------------------------ course view
  /** Whole-course illustrated map. Returns { svg, viewBox, prep }. */
  Rn.course = function (course, opt) {
    opt = opt || {};
    const prep = prepare(course, opt.smooth !== false);
    const { feats, holes, boundary, pois } = prep;
    const all = [];
    if (boundary) boundary.forEach((r) => all.push(r));
    feats.forEach((f) => all.push(f.rings ? f.rings[0] : f.coords || [f.p]));
    holes.forEach((h) => all.push(h.L));
    if (!all.length) return { svg: '', viewBox: [0, 0, 100, 100], prep };
    const bb = G.bbox(all);
    const ext = Math.max(bb[2] - bb[0], bb[3] - bb[1], 200);
    const pad = ext * 0.05;
    const vb = [bb[0] - pad, bb[1] - pad, bb[2] - bb[0] + 2 * pad, bb[3] - bb[1] + 2 * pad];
    const ps = Math.max(1, ext / 900); // pattern scale
    const by = (k) => feats.filter((f) => f.kind === k);
    const polys = (k) => by(k).filter((f) => f.rings);
    const pathList = (arr, attrs) => arr.map((f) => `<path data-f="${f.i}" d="${ringsD(f.rings)}" ${attrs}/>`).join('');
    const lines = (arr, attrs) => arr.filter((f) => f.coords).map((f) => `<path data-f="${f.i}" d="${lineD(f.coords)}" ${attrs}/>`).join('');

    // Outline of the property; without one, use a padded hull.
    let outlineD, outlineStroke = 0;
    if (boundary) outlineD = ringsD(boundary);
    else {
      const pts = [].concat(...all);
      outlineD = ringD(G.chaikin(G.hull(pts), 2, true));
      outlineStroke = 110;
    }

    const overlay = opt.satellite ? (opt.overlay || 'blend') : 'none';
    const vecOpacity = overlay === 'blend' ? Math.max(0.12, 1 - opt.blend) : 1;
    const out = [];
    out.push(`<defs>${patterns('c-', ps)}
<clipPath id="c-clip"><path d="${outlineD}" clip-rule="evenodd"/></clipPath>
<filter id="c-shadow" x="-5%" y="-5%" width="110%" height="110%"><feDropShadow dx="0" dy="${f1(3 * ps)}" stdDeviation="${f1(4 * ps)}" flood-color="#000" flood-opacity=".25"/></filter>
<clipPath id="c-swipe" clipPathUnits="userSpaceOnUse"><rect class="swipe-rect" x="${f1(vb[0] - ext * 20)}" y="${f1(vb[1] - ext * 20)}" width="${f1(ext * 20 + vb[2] / 2)}" height="${f1(ext * 40)}"/></clipPath>
</defs>`);
    out.push(`<rect x="${f1(vb[0] - ext)}" y="${f1(vb[1] - ext)}" width="${f1(vb[2] + 2 * ext)}" height="${f1(vb[3] + 2 * ext)}" fill="${C.bg}"/>`);
    if (opt.satellite) out.push('<g class="sat" id="c-sat-tiles"></g>');
    if (overlay === 'outlines') out.push('<g>' + outlinesSVG(feats, holes, boundary));
    else out.push(`<g opacity="${f1(vecOpacity * 100) / 100}"${overlay === 'swipe' ? ' clip-path="url(#c-swipe)"' : ''}>`);
    if (overlay !== 'outlines') {
    out.push(`<path d="${outlineD}" fill="url(#c-woods)" fill-rule="evenodd" stroke="url(#c-woods)" stroke-width="${outlineStroke}" stroke-linejoin="round" filter="url(#c-shadow)"/>`);
    if (outlineStroke === 0) out.push(`<path d="${outlineD}" fill="none" stroke="${C.woodsEdge}" stroke-width="${f1(2 * ps)}"/>`);

    const clip = boundary ? ' clip-path="url(#c-clip)"' : '';
    out.push(`<g${clip}>`);
    out.push(pathList(polys('woods'), `fill="url(#c-woods)"`));
    // Rough corridors around each hole and every playing surface.
    const corridorHoles = holes.map((h) => `<path d="${lineD(h.L)}"/>`).join('');
    const surf = polys('fairway').concat(polys('green'), polys('tee'));
    const surfD = surf.map((f) => ringsD(f.rings)).join('');
    out.push(`<g fill="none" stroke="${C.roughEdge}" stroke-linecap="round" stroke-linejoin="round" stroke-width="${opt.corridor === false ? 0 : 84}">${corridorHoles}</g>`);
    out.push(`<path d="${surfD}" fill="${C.roughEdge}" stroke="${C.roughEdge}" stroke-width="30" stroke-linejoin="round"/>`);
    out.push(`<g fill="none" stroke="${C.rough}" stroke-linecap="round" stroke-linejoin="round" stroke-width="${opt.corridor === false ? 0 : 76}">${corridorHoles}</g>`);
    out.push(`<path d="${surfD}" fill="${C.rough}" stroke="${C.rough}" stroke-width="24" stroke-linejoin="round"/>`);
    out.push(pathList(polys('rough'), `fill="${C.rough}"`));
    out.push(pathList(polys('range'), `fill="${C.range}" stroke="${C.roughEdge}" stroke-width="${f1(1.5 * ps)}"`));
    out.push(pathList(polys('fescue'), `fill="url(#c-fescue)" stroke="${C.fescueTuft}" stroke-width="${f1(0.6 * ps)}"`));
    out.push('</g>');
    out.push(pathList(polys('water'), `fill="${C.water}" stroke="${C.waterEdge}" stroke-width="${f1(1 * ps)}" fill-rule="evenodd"`));
    out.push(lines(by('creek'), `fill="none" stroke="${C.water}" stroke-width="${f1(Math.max(4, 3 * ps))}" stroke-linecap="round" stroke-linejoin="round"`));
    out.push(pathList(polys('fairway'), `fill="${C.fairway}" stroke="${C.fairwayEdge}" stroke-width="${f1(1.4 * ps)}" fill-rule="evenodd"`));
    out.push(pathList(polys('tee'), `fill="${C.green}" stroke="${C.fairwayEdge}" stroke-width="${f1(1.2 * ps)}"`));
    out.push(pathList(polys('green'), `fill="${C.green}" stroke="${C.fairwayEdge}" stroke-width="${f1(1.4 * ps)}"`));
    out.push(pathList(polys('bunker'), `fill="${C.bunker}" stroke="${C.bunkerEdge}" stroke-width="${f1(1 * ps)}"`));
    out.push(lines(by('cartpath').concat(by('bridge')), `fill="none" stroke="${C.path}" stroke-opacity=".75" stroke-width="${f1(Math.max(2, 1.6 * ps))}" stroke-linecap="round" stroke-linejoin="round"`));
    out.push(pathList(polys('building'), `fill="${C.building}" stroke="#7d121a" stroke-width="${f1(0.8 * ps)}"`));
    }
    out.push('</g>');

    // Hole badges and point-of-interest labels.
    const r = Math.max(9, ext / 62);
    holes.forEach((h, i) => {
      const L = G.length(h.L);
      const p = h.B || G.along(h.L, L * (h.L.length > 2 ? 0.5 : 0.55)).p;
      out.push(`<g class="badge" data-hole="${i}" data-x="${f1(p[0])}" data-y="${f1(p[1])}">
<circle cx="${f1(p[0])}" cy="${f1(p[1] + r * 0.12)}" r="${f1(r)}" fill="#000" opacity=".25"/>
<circle cx="${f1(p[0])}" cy="${f1(p[1])}" r="${f1(r)}" fill="${C.badge}" stroke="${C.badgeEdge}" stroke-width="${f1(r * 0.12)}"/>
<text x="${f1(p[0])}" y="${f1(p[1] + r * 0.36)}" text-anchor="middle" font-size="${f1(r * 1.0)}" font-weight="700" fill="${C.ink}">${h.ref}</text></g>`);
    });
    const seenLbl = new Set();
    const boxes = [];
    pois.forEach((p) => {
      const key = p.label;
      if (seenLbl.has(key) && key !== 'RESTROOMS') return;
      seenLbl.add(key);
      const fs = r * 0.62;
      const w = p.label.length * fs * 0.72 + fs * 1.6;
      const h = fs * 1.9;
      let y = p.p[1] - h * 1.3;
      // Nudge upwards until it clears earlier labels.
      for (let k = 0; k < 12 && !course.pois[p.i].placed; k++) {
        const hit = boxes.find((b) => Math.abs(b.x - p.p[0]) < (b.w + w) / 2 + fs * 0.3 && Math.abs(b.y - y) < h * 1.1);
        if (!hit) break;
        y = hit.y - h * 1.15;
      }
      boxes.push({ x: p.p[0], y, w });
      out.push(`<g class="poi" data-poi="${p.i}"><rect x="${f1(p.p[0] - w / 2)}" y="${f1(y - h / 2)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(h / 2)}" fill="${C.badge}" stroke="#00000022" stroke-width="${f1(fs * 0.08)}"/>
<text x="${f1(p.p[0])}" y="${f1(y + fs * 0.36)}" text-anchor="middle" font-size="${f1(fs)}" font-weight="700" letter-spacing="${f1(fs * 0.12)}" fill="${C.ink}">${esc(p.label)}</text></g>`);
    });

    return { svg: out.join('\n'), viewBox: vb, prep };
  };

  // -------------------------------------------------------------- hole view
  const H = {
    bg: '#eef0ef', rough: '#3f7b35', roughDark: '#2f6328', fair1: '#7db14c', fair2: '#73a644',
    green: '#86bd55', collar: '#6ea443', sand: '#eadcb8', sandEdge: '#cdb98a', water: '#5f9fd0', waterEdge: '#3f7fb5',
    fescue: '#a69a55', path: '#b8a888', pathEdge: '#8c7a5c', woods: '#2b5a25', line: '#ffffff', building: '#a83a32',
  };
  Rn.HOLE_COLORS = H;

  /** Choose features that belong to a hole: the green/tee nearest the ends
   * of the hole line, fairways overlapping its corridor, etc. */
  function holeContext(prep, hole) {
    let path = hole.L;
    const tee = path[0], gr = path[path.length - 1];
    // Hole lines in OpenStreetMap are often drawn straight from tee to green
    // and miss a bending fairway. For the drawing, aim at the middle of this
    // hole's own fairway at a typical drive distance instead.
    const hiF = prep.holes.indexOf(hole);
    const fw = prep.feats.filter((f) => f.kind === 'fairway' && f.hole === hiF && f.rings).sort((a, b) => b.area - a.area)[0];
    const straight = G.dist(tee, gr);
    if (fw && straight > 180 && hole.par !== 3) {
      const u = G.norm(G.sub(gr, tee)), nv = [-u[1], u[0]];
      const loc = (v) => { const d = G.sub(v, tee); return [d[0] * u[0] + d[1] * u[1], d[0] * nv[0] + d[1] * nv[1]]; };
      const pts = fw.rings[0].map(loc);
      const sMin = Math.min(...pts.map((q) => q[0])), sMax = Math.max(...pts.map((q) => q[0]));
      if (sMax - sMin > 30) {
        const target = Math.max(sMin + 15, Math.min(sMax - 15, Math.min(215, straight * 0.62)));
        // The fairway's cross-section at that distance.
        const xs = [];
        for (let k = 0; k < pts.length; k++) {
          const a = pts[k], b = pts[(k + 1) % pts.length];
          if ((a[0] - target) * (b[0] - target) <= 0 && a[0] !== b[0]) xs.push(a[1] + ((target - a[0]) / (b[0] - a[0])) * (b[1] - a[1]));
        }
        if (xs.length >= 2) {
          const off = (Math.min(...xs) + Math.max(...xs)) / 2;
          const A = G.add(tee, G.add(G.mul(u, target), G.mul(nv, off)));
          if (G.pipRings(A, fw.rings) && G.closest(A, path).d > 8) path = [tee, A, gr];
        }
      }
    }
    const L = G.length(path);
    const near = (f, p) => (f.rings && G.pipRings(p, f.rings) ? 0 : G.dist(f.c || f.p, p));
    const hi = prep.holes.indexOf(hole);
    const greens = prep.feats.filter((f) => f.kind === 'green' && f.rings && (f.hole === hi || f.hole === -1 || f.hole == null));
    const green = greens.slice().sort((a, b) => near(a, gr) - near(b, gr))[0];
    const useGreen = green && near(green, gr) < 60 ? green : null;
    let greenR = 14;
    if (useGreen) greenR = Math.max(8, Math.sqrt(useGreen.area / Math.PI));
    const pins = prep.feats.filter((f) => f.kind === 'pin');
    let pin = useGreen ? useGreen.c : gr;
    const pinF = pins.find((f) => useGreen ? G.pipRings(f.p, useGreen.rings) : G.dist(f.p, gr) < 25);
    if (pinF) pin = pinF.p;
    return { path, tee, gr, L, green: useGreen, greenR, pin, pinIdx: pinF ? pinF.i : null };
  }

  /** Single hole, rotated so it plays bottom-to-top. Returns
   * { svg, viewBox, info } where info lists what the hole contains. */
  Rn.hole = function (course, idx, opt) {
    opt = opt || {};
    const prep = opt.prep || prepare(course, opt.smooth !== false);
    const hole = prep.holes[idx];
    if (!hole || hole.L.length < 2) return null;
    const ctx = holeContext(prep, hole);
    const { path, tee, gr, L, greenR } = ctx;
    const d0 = G.norm(G.sub(path[1], tee));
    const dE = G.norm(G.sub(gr, path[path.length - 2]));
    const ang = Math.atan2(gr[1] - tee[1], gr[0] - tee[0]);
    const rotDeg = -90 - (ang * 180) / Math.PI;
    const rad = (rotDeg * Math.PI) / 180;
    const rot = (p) => G.rotate(p, rad, tee);

    // Hole perimeter: tapered corridor from behind the tee to past the green.
    const behind = Math.min(30, L * 0.08);
    const ext = [G.sub(tee, G.mul(d0, behind))].concat(path.slice(0, -1), [gr, G.add(gr, G.mul(dE, greenR + 16))]);
    const extL = G.length(ext);
    const wTee = Math.max(28, Math.min(40, L * 0.09));
    const wMid = Math.max(52, Math.min(76, L * 0.15));
    const wGreen = Math.max(44, greenR + 30);
    const wfnTaper = (t) => {
      const s = t * extL;
      const tt = Math.max(0, Math.min(1, (s - behind) / L));
      if (tt < 0.55) return wTee + (wMid - wTee) * Math.sqrt(tt / 0.55);
      return wMid + (wGreen - wMid) * ((tt - 0.55) / 0.45);
    };
    // Fit the outline to this hole's own fairways, greens, tees and bunkers.
    const own = prep.feats.filter((f) => f.hole === idx && f.rings);
    const extS = G.length(ext);
    const STEP = 4, n = Math.max(2, Math.ceil(extS / STEP) + 1);
    const need = new Array(n).fill(0);
    own.forEach((f) => f.rings[0].forEach((v) => {
      const c = G.closest(v, ext);
      const k = Math.round(c.s / STEP);
      for (let j = Math.max(0, k - 3); j <= Math.min(n - 1, k + 3); j++) need[j] = Math.max(need[j], c.d + 14);
    }));
    // Smooth so the outline flows rather than bulging around each shape.
    const sm = need.map((_, i) => { let m = 0, c = 0; for (let j = Math.max(0, i - 5); j <= Math.min(n - 1, i + 5); j++) { m += need[j]; c++; } return Math.max(need[i] * 0.85, m / c); });
    const wfn = (t) => {
      const base = wfnTaper(t) * (own.length ? 0.62 : 1);
      const k = Math.min(n - 1, Math.max(0, Math.round((t * extS) / STEP)));
      return Math.min(130, Math.max(base, sm[k]));
    };
    const perim = G.chaikin(G.bufferLine(ext, wfn, 3), 1, true);
    const pbb = G.bbox([perim]);
    const inPerim = (p) => G.pip(p, perim);
    const rPerim = perim.map(rot);
    const rbb = G.bbox([rPerim]);

    // Size the view so labels fit at the sides.
    const pxH = opt.pxHeight || 760;
    const padY = (rbb[3] - rbb[1]) * 0.06 + 20;
    const vbH = rbb[3] - rbb[1] + 2 * padY;
    const mpp = vbH / pxH; // metres per screen pixel
    const fs = 11 * mpp;
    const labelW = opt.labels === false ? 10 * mpp : 118 * mpp;
    const gap = 22 * mpp;
    const vb = [rbb[0] - gap - labelW, rbb[1] - padY, rbb[2] - rbb[0] + 2 * (gap + labelW), vbH];

    // Features near the hole.
    // Neighbouring holes' fairways, greens, tees and bunkers are left out.
    const vis = prep.feats.filter((f) => G.bboxOverlap(f.bb, pbb) && !(f.hole >= 0 && f.hole !== idx));
    const by = (k) => vis.filter((f) => f.kind === k && f.rings);
    const inside = (f) => f.rings ? (inPerim(f.c) || f.rings[0].some(inPerim)) : f.coords ? f.coords.some(inPerim) : inPerim(f.p);
    const pathList = (arr, attrs) => arr.map((f) => `<path data-f="${f.i}" d="${ringsD(f.rings)}" ${attrs}/>`).join('');
    const lines = (arr, attrs) => arr.map((f) => `<path data-f="${f.i}" d="${lineD(f.coords)}" ${attrs}/>`).join('');

    const sw = mpp; // one screen pixel in metres
    const out = [];
    out.push(`<defs>
<clipPath id="h-clip"><path d="${ringD(perim)}"/></clipPath>
<pattern id="h-stripes" patternUnits="userSpaceOnUse" width="16" height="16" patternTransform="rotate(${f1(-rotDeg)})">
  <rect width="16" height="16" fill="${H.fair1}"/><rect width="16" height="8" fill="${H.fair2}"/></pattern>
<pattern id="h-gstripes" patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(${f1(-rotDeg + 35)})">
  <rect width="6" height="6" fill="${H.green}"/><rect width="6" height="3" fill="#8fc35e"/></pattern>
<pattern id="h-rough" patternUnits="userSpaceOnUse" width="7" height="7">
  <rect width="7" height="7" fill="${H.rough}"/><circle cx="2" cy="2" r=".7" fill="${H.roughDark}" opacity=".6"/><circle cx="5.5" cy="5" r=".6" fill="#4b8a3e" opacity=".7"/></pattern>
<pattern id="h-sand" patternUnits="userSpaceOnUse" width="3" height="3">
  <rect width="3" height="3" fill="${H.sand}"/><circle cx="1" cy="1" r=".35" fill="#d9c79c"/></pattern>
<pattern id="h-fescue" patternUnits="userSpaceOnUse" width="6" height="5" patternTransform="rotate(${f1(-rotDeg)})">
  <rect width="6" height="5" fill="${H.fescue}"/><path d="M1 3.5l.6-1.2.6 1.2M4 5l.6-1.2.6 1.2" stroke="#7d7440" stroke-width=".35" fill="none"/></pattern>
<pattern id="h-woods" patternUnits="userSpaceOnUse" width="9" height="9">
  <rect width="9" height="9" fill="${H.woods}"/><circle cx="3" cy="3" r="2.2" fill="#356a2c"/><circle cx="7" cy="7.5" r="2" fill="#2f6127"/></pattern>
<clipPath id="h-swipe" clipPathUnits="userSpaceOnUse"><rect class="swipe-rect" x="${f1(vb[0] - vb[2] * 5)}" y="${f1(vb[1] - vb[3] * 5)}" width="${f1(vb[2] * 5.5)}" height="${f1(vb[3] * 11)}"/></clipPath>
<linearGradient id="h-cone" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#fff" stop-opacity=".75"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<filter id="h-shadow" x="-20%" y="-10%" width="140%" height="120%"><feDropShadow dx="${f1(3 * sw)}" dy="${f1(6 * sw)}" stdDeviation="${f1(7 * sw)}" flood-color="#000" flood-opacity=".35"/></filter>
<symbol id="h-tree" viewBox="-1.6 -1.6 3.2 3.2" overflow="visible">
  <ellipse cx=".35" cy=".5" rx="1.05" ry=".85" fill="#000" opacity=".28"/>
  <circle r="1" fill="#2c5a24"/><circle cx="-.32" cy="-.28" r=".58" fill="#4b7c32"/><circle cx=".3" cy="-.12" r=".5" fill="#58893a"/>
  <circle cx="-.08" cy=".35" r=".45" fill="#3e6d2c"/><circle cx="-.38" cy="-.42" r=".22" fill="#86b257" opacity=".85"/><circle cx=".28" cy="-.3" r=".16" fill="#86b257" opacity=".7"/>
</symbol>
</defs>`);

    const satellite = !!opt.satellite;
    const overlay = satellite ? (opt.overlay || 'blend') : 'none';
    const vecOpacity = overlay === 'blend' ? Math.max(0.1, 1 - opt.blend) : 1;
    const rotG = `<g transform="rotate(${f1(rotDeg)} ${f1(tee[0])} ${f1(tee[1])})">`;
    out.push(rotG);
    out.push(`<path d="${ringD(perim)}" fill="${H.rough}" filter="url(#h-shadow)"/>`);
    if (satellite) out.push(`<g clip-path="url(#h-clip)">${Rn.tiles(prep.P, pbb, mpp / 1.5)}</g>`);
    out.push('</g>');
    // Everything below is what the swipe divider reveals or hides.
    out.push(overlay === 'swipe' ? '<g clip-path="url(#h-swipe)">' : '<g>');
    out.push(rotG);
    const creeks = vis.filter((f) => f.kind === 'creek' && f.coords);
    const paths = vis.filter((f) => (f.kind === 'cartpath' || f.kind === 'bridge') && f.coords);
    if (overlay === 'outlines') {
      out.push(`<g clip-path="url(#h-clip)">${outlinesSVG(vis, [], null)}</g>`);
      out.push(`<path d="${ringD(perim)}" fill="none" stroke="#fff" stroke-opacity=".7" stroke-width="1.5" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>`);
    } else {
    if (overlay === 'swipe') out.push(`<path d="${ringD(perim)}" fill="${H.rough}"/>`);
    out.push(`<g clip-path="url(#h-clip)" opacity="${f1(vecOpacity * 100) / 100}">`);
    out.push(`<path d="${ringD(perim)}" fill="url(#h-rough)"/>`);
    out.push(pathList(by('woods'), `fill="url(#h-woods)"`));
    out.push(pathList(by('rough'), `fill="${H.rough}"`));
    out.push(pathList(by('range'), `fill="#4f8d3f"`));
    out.push(pathList(by('fescue'), `fill="url(#h-fescue)"`));
    out.push(pathList(by('water'), `fill="${H.water}" stroke="${H.waterEdge}" stroke-width="${f1(1.5 * sw)}" fill-rule="evenodd"`));
    out.push(lines(creeks, `fill="none" stroke="${H.waterEdge}" stroke-width="${f1(Math.max(3, 4 * sw))}" stroke-linecap="round" stroke-linejoin="round"`));
    out.push(lines(creeks, `fill="none" stroke="${H.water}" stroke-width="${f1(Math.max(2, 2.6 * sw))}" stroke-linecap="round" stroke-linejoin="round"`));
    out.push(pathList(by('fairway'), `fill="url(#h-stripes)" stroke="${H.line}" stroke-opacity=".85" stroke-width="${f1(1.3 * sw)}" fill-rule="evenodd"`));
    out.push(pathList(by('tee'), `fill="#8cc35b" stroke="${H.line}" stroke-opacity=".85" stroke-width="${f1(1.1 * sw)}"`));
    out.push(pathList(by('green'), `fill="url(#h-gstripes)" stroke="${H.collar}" stroke-width="${f1(3.5 * sw)}"`));
    out.push(pathList(by('green'), `fill="none" stroke="${H.line}" stroke-opacity=".9" stroke-width="${f1(1.3 * sw)}"`));
    out.push(pathList(by('bunker'), `fill="url(#h-sand)" stroke="${H.sandEdge}" stroke-width="${f1(1.3 * sw)}"`));
    out.push(lines(paths, `fill="none" stroke="${H.pathEdge}" stroke-width="${f1(Math.max(3.2, 4.5 * sw))}" stroke-linecap="round" stroke-linejoin="round"`));
    out.push(lines(paths, `fill="none" stroke="${H.path}" stroke-width="${f1(Math.max(2.2, 3 * sw))}" stroke-linecap="round" stroke-linejoin="round"`));
    out.push(lines(vis.filter((f) => f.kind === 'bridge' && f.coords), `fill="none" stroke="#6b4a2f" stroke-width="${f1(Math.max(3, 4 * sw))}"`));
    out.push(pathList(by('building'), `fill="${H.building}"`));
    out.push('</g>');
    out.push(`<path d="${ringD(perim)}" fill="none" stroke="#24501f" stroke-width="${f1(1.2 * sw)}" opacity=".6"/>`);
    }
    out.push('</g>');

    // ----- unrotated overlay (trees, aim line, markers, callouts)
    const rng = G.rng(G.hash(course.name + ':' + hole.ref));
    const blockers = vis.filter((f) => f.rings && /^(fairway|green|tee|bunker|water)$/.test(f.kind));
    const blocked = (p, m) => blockers.some((f) => G.pipRings(p, f.rings) || (m && f.c && G.dist(p, f.c) < m && f.kind !== 'fairway'));
    const trees = [];
    if (opt.trees !== false && overlay !== 'outlines') {
      // Edge trees around the perimeter.
      const ringL = G.length(perim.concat([perim[0]]));
      const closedPerim = perim.concat([perim[0]]);
      for (let s = 0; s < ringL; s += 13 + rng() * 10) {
        if (rng() < 0.22) continue;
        const pp = G.along(closedPerim, s).p;
        const q = G.closest(pp, ext).q;
        const outv = G.norm(G.sub(pp, q));
        const p = G.add(pp, G.mul(outv, -3 + rng() * 9));
        if (blocked(p, 0)) continue;
        if (G.dist(p, tee) < 18) continue;
        trees.push({ p, r: 5.5 + rng() * 4 });
      }
      // Trees inside mapped woods, plus individually mapped trees.
      by('woods').forEach((f) => {
        const b = f.bb;
        const step = 13;
        for (let x = b[0]; x < b[2]; x += step) {
          for (let y = b[1]; y < b[3]; y += step) {
            const p = [x + rng() * step * 0.8, y + rng() * step * 0.8];
            if (trees.length > 500) return;
            if (inPerim(p) && G.pipRings(p, f.rings) && !blocked(p, 0)) trees.push({ p, r: 5 + rng() * 3.5 });
          }
        }
      });
      vis.filter((f) => f.kind === 'tree' && inPerim(f.p)).forEach((f) => trees.push({ p: f.p, r: 5 + rng() * 3, mapped: true }));
    }
    const rTrees = trees.map((t) => ({ p: rot(t.p), r: t.r, mapped: t.mapped })).sort((a, b) => a.p[1] - b.p[1]);
    out.push('<g class="trees">' + rTrees.map((t) => `<use href="#h-tree" x="${f1(t.p[0] - t.r * 1.6)}" y="${f1(t.p[1] - t.r * 1.6)}" width="${f1(t.r * 3.2)}" height="${f1(t.r * 3.2)}"/>`).join('') + '</g>');

    // Aim line, shot cone, yardage markers.
    const rPath = path.map(rot);
    const rTee = rPath[0];
    const rPin = rot(ctx.pin);
    const coneL = Math.min(70, L * 0.25);
    const coneW = Math.tan(0.2) * coneL;
    if (overlay !== 'outlines') out.push(`<path d="M${f1(rTee[0])} ${f1(rTee[1])}L${f1(rTee[0] - coneW)} ${f1(rTee[1] - coneL)}L${f1(rTee[0] + coneW)} ${f1(rTee[1] - coneL)}Z" fill="url(#h-cone)"/>`);
    const aim = rPath.slice(0, -1).concat([rPin]);
    out.push(`<path d="${lineD(aim)}" fill="none" stroke="#fff" stroke-width="${f1(1.6 * sw)}" stroke-linejoin="round" opacity=".95"/>`);
    if (opt.yardages !== false) {
      const aimLocal = path.slice(0, -1).concat([ctx.pin]);
      const aL = G.length(aimLocal);
      [100, 150, 200, 250].forEach((yd) => {
        const m = yd * 0.9144;
        if (m > aL - 40) return;
        const p = rot(G.along(aimLocal, aL - m).p);
        out.push(`<circle cx="${f1(p[0])}" cy="${f1(p[1])}" r="${f1(3.2 * sw)}" fill="#fff" stroke="#1d3a1f" stroke-width="${f1(1 * sw)}"/>
<text x="${f1(p[0] + 6 * sw)}" y="${f1(p[1] + 3.5 * sw)}" font-size="${f1(9.5 * sw)}" font-weight="700" fill="#fff" stroke="#173016" stroke-width="${f1(2.4 * sw)}" paint-order="stroke">${yd}</text>`);
      });
    }
    // Tee marker and flag.
    out.push(`<g><rect x="${f1(rTee[0] - 7 * sw)}" y="${f1(rTee[1] + 2 * sw)}" width="${f1(14 * sw)}" height="${f1(14 * sw)}" rx="${f1(2.5 * sw)}" fill="#f4f6f5" stroke="#8f9a95" stroke-width="${f1(1 * sw)}"/>
<path d="M${f1(rTee[0] - 4 * sw)} ${f1(rTee[1] + 2 * sw)}L${f1(rTee[0] + 4 * sw)} ${f1(rTee[1] + 2 * sw)}L${f1(rTee[0] + 2 * sw)} ${f1(rTee[1] - 3 * sw)}L${f1(rTee[0] - 2 * sw)} ${f1(rTee[1] - 3 * sw)}Z" fill="#d8dcda" stroke="#8f9a95" stroke-width="${f1(0.8 * sw)}"/>
<circle cx="${f1(rTee[0])}" cy="${f1(rTee[1] + 9 * sw)}" r="${f1(3 * sw)}" fill="#c9d0cd"/></g>`);
    const poleH = 30 * sw;
    out.push(`<g class="flag"><ellipse cx="${f1(rPin[0])}" cy="${f1(rPin[1])}" rx="${f1(3 * sw)}" ry="${f1(1.6 * sw)}" fill="#1b2a1b"/>
<line x1="${f1(rPin[0])}" y1="${f1(rPin[1])}" x2="${f1(rPin[0])}" y2="${f1(rPin[1] - poleH)}" stroke="#fff" stroke-width="${f1(1.8 * sw)}"/>
<path d="M${f1(rPin[0])} ${f1(rPin[1] - poleH)}l${f1(17 * sw)} ${f1(5 * sw)}l${f1(-17 * sw)} ${f1(5.5 * sw)}Z" fill="#e3262f"/></g>`);
    out.push('</g>');

    // ----- callouts
    const info = { polygons: {}, lines: {}, points: {} };
    const inHole = vis.filter(inside);
    const count = (k) => inHole.filter((f) => f.kind === k).length;
    info.polygons = {
      'Hole Perimeter': 1, 'Tee Box': count('tee'), 'Fairways': count('fairway'), 'Greens': count('green'),
      'Bunkers / Sand': count('bunker'), 'Water Hazards': count('water'),
      'Native Areas / Vegetation': count('fescue') + count('woods'), 'Bridges': count('bridge'),
    };
    info.lines = { 'Creeks': creeks.filter(inside).length, 'Cart Paths': paths.filter(inside).length, 'Central Path': 1 };
    info.points = { 'Trees': trees.length, 'Rocks': count('rock') };

    const callouts = [];
    const add = (label, icon, p) => { if (p) callouts.push({ label, icon, a: rot(p) }); };
    // A point of the feature that is visible inside the hole perimeter.
    const anchor = (f) => {
      if (f.c && inPerim(f.c) && (!f.rings || G.pipRings(f.c, f.rings))) return f.c;
      const pts = (f.rings ? f.rings[0] : f.coords || [f.p]).filter(inPerim);
      if (!pts.length) return f.c || f.p;
      const ref = f.c || pts[0];
      const q = pts.map((p) => G.add(G.mul(p, 0.7), G.mul(G.closest(p, path).q, 0.3)));
      return q.sort((a, b) => G.dist(a, ref) - G.dist(b, ref))[0];
    };
    if (ctx.green) {
      const g = ctx.green.rings[0];
      const top = g.map(rot).sort((a, b) => a[1] - b[1])[0];
      callouts.push({ label: 'GREEN', icon: 'green', a: [top[0] * 0.5 + rPin[0] * 0.5, top[1] * 0.5 + rPin[1] * 0.5] });
    } else add('GREEN', 'green', ctx.pin);
    const nearest = (arr, p) => arr.slice().sort((a, b) => G.dist(a.c || a.p || a.coords[0], p) - G.dist(b.c || b.p || b.coords[0], p))[0];
    const bunkers = by('bunker').filter(inside);
    if (bunkers.length) add('BUNKER', 'bunker', anchor(nearest(bunkers, gr)));
    const fair = by('fairway').filter(inside);
    if (fair.length) {
      const f = nearest(fair, G.along(path, L * 0.6).p);
      let p = f.c;
      if (!G.pipRings(p, f.rings)) p = f.rings[0][Math.floor(f.rings[0].length / 4)];
      add('FAIRWAY', 'fairway', p);
    }
    const tees = by('tee').filter(inside);
    if (tees.length) add('TEE BOX', 'tee', anchor(nearest(tees, tee)));
    const waters = by('water').filter(inside);
    if (waters.length) add('WATER', 'water', anchor(nearest(waters, G.along(path, L / 2).p)));
    const ck = creeks.filter(inside);
    if (ck.length) {
      const pts = ck[0].coords.filter(inPerim);
      add('CREEK', 'water', pts[Math.floor(pts.length / 2)]);
    }
    const fes = by('fescue').filter(inside);
    if (fes.length) add('NATIVE AREA', 'fescue', anchor(nearest(fes, G.along(path, L / 2).p)));
    const cps = paths.filter(inside);
    if (cps.length) {
      const pts = [].concat(...cps.map((f) => f.coords)).filter(inPerim);
      if (pts.length) add('CART PATH', 'cart', pts.sort((a, b) => G.dist(a, tee) - G.dist(b, tee))[Math.min(2, pts.length - 1)]);
    }
    const br = vis.filter((f) => f.kind === 'bridge' && inside(f));
    if (br.length) add('BRIDGE', 'bridge', br[0].coords[Math.floor(br[0].coords.length / 2)]);
    if (rTrees.length) {
      const midY = (rbb[1] + rbb[3]) / 2;
      const t = rTrees.slice().sort((a, b) => Math.abs(a.p[1] - midY) - Math.abs(b.p[1] - midY))[0];
      callouts.push({ label: 'TREE', icon: 'tree', a: t.p });
    }

    if (opt.labels !== false) {
      const cx = rTee[0];
      const boxH = fs * 2.3;
      const sides = { left: [], right: [] };
      callouts.forEach((c) => (c.a[0] < cx ? sides.left : sides.right).push(c));
      // Balance sides when one is crowded.
      while (sides.left.length > sides.right.length + 2) sides.right.push(sides.left.pop());
      while (sides.right.length > sides.left.length + 2) sides.left.push(sides.right.pop());
      const place = (arr, left) => {
        arr.sort((a, b) => a.a[1] - b.a[1]);
        let y = vb[1] + boxH;
        arr.forEach((c) => { c.y = Math.max(y, c.a[1] - boxH / 2); y = c.y + boxH + fs * 0.9; });
        const over = y - (vb[1] + vb[3] - boxH * 0.5);
        if (over > 0) arr.forEach((c) => { c.y -= over; });
        arr.forEach((c) => {
          const w = c.label.length * fs * 0.68 + fs * 3.4;
          c.w = Math.min(w, labelW);
          c.x = left ? rbb[0] - gap - c.w : rbb[2] + gap;
          c.left = left;
        });
      };
      place(sides.left, true);
      place(sides.right, false);
      const offs = opt.calloutOffsets || {};
      callouts.forEach((c) => {
        const o = offs[c.label];
        if (o) { c.x += o[0] * mpp; c.y += o[1] * mpp; }
        const ex = c.x + c.w / 2 < c.a[0] ? c.x + c.w : c.x;
        const ey = c.y + boxH / 2;
        out.push(`<g class="callout" data-callout="${c.label}"><path d="M${f1(c.a[0])} ${f1(c.a[1])}L${f1((c.a[0] + ex) / 2)} ${f1(ey)}L${f1(ex)} ${f1(ey)}" fill="none" stroke="#fff" stroke-width="${f1(1.2 * sw)}"/>
<circle cx="${f1(c.a[0])}" cy="${f1(c.a[1])}" r="${f1(2.6 * sw)}" fill="#fff" stroke="#1d3a1f" stroke-width="${f1(0.8 * sw)}"/>
<rect x="${f1(c.x)}" y="${f1(c.y)}" width="${f1(c.w)}" height="${f1(boxH)}" rx="${f1(2.5 * sw)}" fill="#1f3b22" fill-opacity=".82" stroke="#fff" stroke-width="${f1(1.2 * sw)}"/>
${icon(c.icon, c.x + fs * 1.25, c.y + boxH / 2, fs * 0.62)}
<text x="${f1(c.x + fs * 2.3)}" y="${f1(c.y + boxH / 2 + fs * 0.36)}" font-size="${f1(fs)}" font-weight="700" font-style="italic" letter-spacing="${f1(fs * 0.06)}" fill="#fff">${c.label}</text></g>`);
      });
    }

    const yardsLine = Math.round(L * 1.09361);
    return {
      svg: out.join('\n'),
      viewBox: vb,
      info: Object.assign(info, {
        ref: hole.ref, par: hole.par, handicap: hole.handicap, yards: hole.yards || yardsLine, yardsLine,
        name: hole.name,
      }),
      // What the UI needs to turn screen drags back into map coordinates.
      geo: { rad, tee, mpp, pinIdx: ctx.pinIdx, prep },
    };
  };

  function icon(kind, x, y, s) {
    const st = `fill="none" stroke="#fff" stroke-width="${f1(s * 0.18)}" stroke-linecap="round" stroke-linejoin="round"`;
    const T = (d) => `<path transform="translate(${f1(x)} ${f1(y)}) scale(${f1(s * 100) / 100})" d="${d}" ${st.replace(/stroke-width="[^"]*"/, 'stroke-width=".18"')}/>`;
    switch (kind) {
      case 'green': return T('M-.5 .8V-.9L.6-.55-.5-.2M-.9 .8C-.5 .55.5 .55.9 .8');
      case 'bunker': return T('M-.9 .5C-.5 0 .5 0 .9 .5ZM-.2-.3a.3.3 0 1 0 .01 0');
      case 'fairway': return T('M-.6.9L-.2-.9M.6.9L.2-.9M0 .7V.4M0 0V-.3M0-.6V-.8');
      case 'tee': return T('M-.5-.7H.5L.1-.2V.8H-.1V-.2Z');
      case 'water': return T('M-.9-.2C-.6-.5-.3.1 0-.2S.6-.5.9-.2M-.9.4C-.6.1-.3.7 0 .4S.6.1.9.4');
      case 'fescue': return T('M-.7.8L-.5-.2M-.2.8L-.1-.6M.2.8L.3-.4M.6.8L.8 0');
      case 'cart': return T('M-.9.1H.7L.9-.3V-.7H-.5L-.9.1ZM-.5.6a.22.22 0 1 0 .01 0M.4.6a.22.22 0 1 0 .01 0');
      case 'bridge': return T('M-.9.6V0C-.4-.6.4-.6.9 0V.6M-.9.1H.9');
      case 'tree': return T('M0 .9V.2M0-.9L-.7.2H.7Z');
      default: return '';
    }
  }

  window.Rn = Rn;
})();
