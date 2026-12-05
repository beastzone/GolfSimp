/* GolfSimp — tap-to-detect: trace a feature's outline from satellite pixels.
 *
 * The user taps inside a bunker, green, pond… The surrounding Esri World
 * Imagery tiles are drawn to a canvas, a region of similar colour (CIE Lab)
 * is grown from the tap, cleaned up (closing, hole filling), and its outer
 * edge is traced and simplified into a polygon in [lon, lat].
 *
 * This is colour-based, so it is good at sand and water, decent at greens,
 * and only a starting point for fairways, fescue and woods. */
(function () {
  'use strict';

  const D = {};
  D.tileUrl = (z, y, x) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}?gs=1`;

  // R: search radius (m) · blur: smoothing radius (px) · wL: weight of
  // lightness vs colour · tol: base colour tolerance · close: gap closing (px)
  D.KINDS = {
    bunker: { R: 70, blur: 1, wL: 1.0, tol: 13, close: 1 },
    green: { R: 80, blur: 2, wL: 0.5, tol: 7, close: 2 },
    tee: { R: 60, blur: 1, wL: 0.5, tol: 7, close: 1 },
    water: { R: 220, blur: 2, wL: 0.7, tol: 13, close: 2 },
    fairway: { R: 320, blur: 3, wL: 0.35, tol: 6, close: 3 },
    fescue: { R: 220, blur: 3, wL: 0.6, tol: 9, close: 2 },
    woods: { R: 260, blur: 4, wL: 0.5, tol: 10, close: 3 },
  };

  function loadImg(url) {
    return new Promise((resolve, reject) => {
      const im = new Image();
      im.crossOrigin = 'anonymous';
      const t = setTimeout(() => reject(new Error('The satellite image took too long to load')), 20000);
      im.onload = () => { clearTimeout(t); resolve(im); };
      im.onerror = () => { clearTimeout(t); reject(new Error('Could not load the satellite image here (offline, or the imagery server refused access)')); };
      im.src = url;
    });
  }

  // sRGB -> CIE Lab (D65)
  const lin = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const c = i / 255; lin[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
  const fLab = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  function toLab(r, g, b, out, o) {
    const R = lin[r | 0], Gc = lin[g | 0], B = lin[b | 0];
    const x = fLab((0.4124 * R + 0.3576 * Gc + 0.1805 * B) / 0.95047);
    const y = fLab(0.2126 * R + 0.7152 * Gc + 0.0722 * B);
    const z = fLab((0.0193 * R + 0.1192 * Gc + 0.9505 * B) / 1.08883);
    out[o] = 116 * y - 16; out[o + 1] = 500 * (x - y); out[o + 2] = 200 * (y - z);
  }

  /** Separable box blur of an RGBA buffer (w*h) into a 3-channel float buffer. */
  function blurRGB(src, w, h, r) {
    const tmp = new Float32Array(w * h * 3), out = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let c = 0; c < 3; c++) {
        let acc = 0, n = 0;
        for (let x = -r; x < w + r; x++) {
          const xa = x + r, xr = x - r - 1;
          if (xa >= 0 && xa < w) { acc += src[(y * w + xa) * 4 + c]; n++; }
          if (xr >= 0 && xr < w) { acc -= src[(y * w + xr) * 4 + c]; n--; }
          if (x >= 0 && x < w) tmp[(y * w + x) * 3 + c] = acc / n;
        }
      }
    }
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        let acc = 0, n = 0;
        for (let y = -r; y < h + r; y++) {
          const ya = y + r, yr = y - r - 1;
          if (ya >= 0 && ya < h) { acc += tmp[(ya * w + x) * 3 + c]; n++; }
          if (yr >= 0 && yr < h) { acc -= tmp[(yr * w + x) * 3 + c]; n--; }
          if (y >= 0 && y < h) out[(y * w + x) * 3 + c] = acc / n;
        }
      }
    }
    return out;
  }

  /** Binary dilation (grow) or erosion (shrink) with a square of radius r,
   * done as a horizontal then a vertical pass. Outside the image counts as
   * empty when growing and as full when shrinking. */
  function morph(mask, w, h, r, grow) {
    const pass = (src, horiz) => {
      const out = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let v = grow ? 0 : 1;
          for (let k = -r; k <= r; k++) {
            const xx = horiz ? x + k : x, yy = horiz ? y : y + k;
            const m = xx < 0 || yy < 0 || xx >= w || yy >= h ? (grow ? 0 : 1) : src[yy * w + xx];
            if (grow && m) { v = 1; break; }
            if (!grow && !m) { v = 0; break; }
          }
          out[y * w + x] = v;
        }
      }
      return out;
    };
    return pass(pass(mask, true), false);
  }

  /** 4-connected flood fill over a predicate; returns a mask. */
  function flood(w, h, seeds, ok) {
    const mask = new Uint8Array(w * h);
    const q = new Int32Array(w * h);
    let head = 0, tail = 0;
    for (const s of seeds) { if (!mask[s] && ok(s)) { mask[s] = 1; q[tail++] = s; } }
    while (head < tail) {
      const i = q[head++];
      const x = i % w, y = (i / w) | 0;
      if (x > 0 && !mask[i - 1] && ok(i - 1)) { mask[i - 1] = 1; q[tail++] = i - 1; }
      if (x < w - 1 && !mask[i + 1] && ok(i + 1)) { mask[i + 1] = 1; q[tail++] = i + 1; }
      if (y > 0 && !mask[i - w] && ok(i - w)) { mask[i - w] = 1; q[tail++] = i - w; }
      if (y < h - 1 && !mask[i + w] && ok(i + w)) { mask[i + w] = 1; q[tail++] = i + w; }
    }
    return mask;
  }

  // Moore-neighbour contour tracing (clockwise on screen, y down).
  const DX = [1, 1, 0, -1, -1, -1, 0, 1];
  const DY = [0, 1, 1, 1, 0, -1, -1, -1];
  const DIR = new Int8Array(9);
  for (let d = 0; d < 8; d++) DIR[(DX[d] + 1) * 3 + (DY[d] + 1)] = d;
  function trace(mask, w, h) {
    let start = -1;
    for (let i = 0; i < w * h; i++) if (mask[i]) { start = i; break; }
    if (start < 0) return [];
    const inside = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x] === 1;
    const sx = start % w, sy = (start / w) | 0;
    let cx = sx, cy = sy, bdir = 4, firstDir = -1;
    const out = [[sx, sy]];
    for (let it = 0; it < 4 * w * h; it++) {
      let nd = -1;
      for (let k = 1; k <= 8; k++) { const d = (bdir + k) % 8; if (inside(cx + DX[d], cy + DY[d])) { nd = d; break; } }
      if (nd < 0) break;
      if (cx === sx && cy === sy) { if (firstDir < 0) firstDir = nd; else if (nd === firstDir) break; }
      const pd = (nd + 7) % 8;
      const pbx = cx + DX[pd], pby = cy + DY[pd];
      cx += DX[nd]; cy += DY[nd];
      bdir = DIR[(pbx - cx + 1) * 3 + (pby - cy + 1)];
      out.push([cx, cy]);
    }
    if (out.length > 1 && out[out.length - 1][0] === sx && out[out.length - 1][1] === sy) out.pop();
    return out;
  }

  function simplify(pts, eps) {
    if (pts.length < 4) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let best = -1, bd = eps;
      const A = pts[a], B = pts[b];
      const dx = B[0] - A[0], dy = B[1] - A[1], L = Math.hypot(dx, dy) || 1;
      for (let i = a + 1; i < b; i++) {
        const d = L > 1e-9 ? Math.abs(dy * pts[i][0] - dx * pts[i][1] + B[0] * A[1] - B[1] * A[0]) / L : Math.hypot(pts[i][0] - A[0], pts[i][1] - A[1]);
        if (d > bd) { bd = d; best = i; }
      }
      if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  /**
   * Detect the feature under (lat, lon).
   * kind: one of D.KINDS; sensitivity: 1 (strict) … 10 (loose).
   * Resolves to { ring:[[lon,lat],…], areaM2, leaked, zoom }.
   */
  D.run = async function (lat, lon, kind, sensitivity) {
    const K = D.KINDS[kind] || D.KINDS.bunker;
    const cosLat = Math.cos((lat * Math.PI) / 180);
    let z = Math.floor(Math.log2((156543.034 * cosLat) / (K.R / 300)));
    z = Math.max(14, Math.min(19, z));
    const mpp = (156543.034 * cosLat) / 2 ** z;
    const n = 256 * 2 ** z;
    const gx = ((lon + 180) / 360) * n;
    const gy = ((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * n;
    const Rpx = Math.ceil(K.R / mpp);
    const x0 = Math.floor(gx - Rpx), y0 = Math.floor(gy - Rpx);
    const tx0 = Math.floor(x0 / 256), ty0 = Math.floor(y0 / 256);
    const tx1 = Math.floor((gx + Rpx) / 256), ty1 = Math.floor((gy + Rpx) / 256);

    const canvas = document.createElement('canvas');
    canvas.width = (tx1 - tx0 + 1) * 256;
    canvas.height = (ty1 - ty0 + 1) * 256;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const jobs = [];
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let ty = ty0; ty <= ty1; ty++) {
        jobs.push(loadImg(D.tileUrl(z, ty, tx)).then((im) => ctx.drawImage(im, (tx - tx0) * 256, (ty - ty0) * 256)));
      }
    }
    await Promise.all(jobs);

    // Work on the square around the tap.
    const bx = x0 - tx0 * 256, by = y0 - ty0 * 256;
    const w = 2 * Rpx + 1, h = 2 * Rpx + 1;
    let data;
    try { data = ctx.getImageData(bx, by, w, h).data; } catch (e) {
      throw new Error('The imagery server does not allow its pixels to be read here, so auto-detect is unavailable');
    }
    const rgb = blurRGB(data, w, h, K.blur);
    const lab = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) toLab(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2], lab, i * 3);

    const sx = Math.round(gx) - x0, sy = Math.round(gy) - y0;
    const sr = K.blur + 2;
    let mL = 0, ma = 0, mb = 0, cnt = 0;
    for (let y = sy - sr; y <= sy + sr; y++) {
      for (let x = sx - sr; x <= sx + sr; x++) {
        const o = (y * w + x) * 3;
        mL += lab[o]; ma += lab[o + 1]; mb += lab[o + 2]; cnt++;
      }
    }
    mL /= cnt; ma /= cnt; mb /= cnt;
    const f = 0.5 + 0.1 * Math.max(1, Math.min(10, sensitivity || 5));
    const tol2 = (K.tol * f) ** 2;
    const R2 = Rpx * Rpx;
    const ok = (i) => {
      const x = i % w - sx, y = ((i / w) | 0) - sy;
      if (x * x + y * y > R2) return false;
      const o = i * 3;
      const dL = (lab[o] - mL) * K.wL, da = lab[o + 1] - ma, db = lab[o + 2] - mb;
      return dL * dL + da * da + db * db <= tol2;
    };
    let mask = flood(w, h, [sy * w + sx], ok);

    // Close small gaps (mowing stripes, shadows), then fill interior holes.
    if (K.close > 0) mask = morph(morph(mask, w, h, K.close, true), w, h, K.close, false);
    const border = [];
    for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
    for (let y = 0; y < h; y++) border.push(y * w, y * w + w - 1);
    const outside = flood(w, h, border, (i) => !mask[i]);
    for (let i = 0; i < w * h; i++) if (!outside[i]) mask[i] = 1;
    // Keep only the part connected to the tap.
    mask = flood(w, h, [sy * w + sx], (i) => mask[i] === 1);

    let area = 0, edge = 0;
    for (let i = 0; i < w * h; i++) {
      if (!mask[i]) continue;
      area++;
      const x = i % w - sx, y = ((i / w) | 0) - sy;
      if (x * x + y * y > (Rpx - 2) ** 2) edge++;
    }
    if (area < 12) throw new Error('Nothing distinct found there. Tap nearer the middle, or raise the sensitivity');
    const leaked = edge > 0.12 * 2 * Math.PI * Rpx;

    let ring = simplify(trace(mask, w, h), Math.max(0.8, 0.6 / mpp));
    if (ring.length < 3) throw new Error('The detected shape was too small');
    ring = G.chaikin(ring, 1, true);
    const toLL = (p) => {
      const X = p[0] + x0 + 0.5, Y = p[1] + y0 + 0.5;
      return [(X / n) * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - (2 * Y) / n))) * 180) / Math.PI];
    };
    const ll = ring.map(toLL);
    ll.push(ll[0].slice());
    return { ring: ll, areaM2: Math.round(area * mpp * mpp), leaked, zoom: z };
  };

  D._internal = { trace, simplify, flood, morph };
  window.Detect = D;
})();
