/* GolfSimp — application wiring: tabs, search, Leaflet map + tracing,
 * course and hole views, import/export, persistence. */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const LS_COURSE = 'golfsimp.course';
  const LS_SETTINGS = 'golfsimp.settings';

  const state = {
    course: null, holeIdx: 0, view: 'map',
    vb: null, courseDirty: true, holeDirty: true, prep: null,
    tool: 'select', draft: [], selected: null, vertex: null,
    history: [], editCourse: false, editHole: false, holeGeo: null, selLayer: null,
    detect: null, mapOutlines: false, swipe: { course: 0.5, hole: 0.5 }, prepSmooth: true,
  };

  // ----------------------------------------------------------- status
  let statusTimer = null;
  function status(msg, kind) {
    const el = $('#status');
    clearTimeout(statusTimer);
    if (!msg) { el.hidden = true; return; }
    el.hidden = false;
    el.className = 'status' + (kind === 'error' ? ' error' : '');
    el.innerHTML = (kind === 'busy' ? '<span class="spin"></span>' : '') + '<span></span>';
    el.lastChild.textContent = msg;
    if (kind !== 'busy') statusTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? Math.max(7000, msg.length * 70) : 3000);
  }

  // ----------------------------------------------------------- settings
  const DEFAULT_OVERPASS = S.settings.overpass.slice();
  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}');
      // Settings saved before the server list grew: use the new defaults.
      const OLD = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
      if (Array.isArray(saved.overpass) && (!saved.overpass.length || JSON.stringify(saved.overpass) === JSON.stringify(OLD))) delete saved.overpass;
      Object.assign(S.settings, saved);
    } catch (e) { /* ignore */ }
    $('#set-proxy').value = S.settings.proxy || '';
    $('#set-overpass').value = S.settings.overpass.join('\n');
    $('#set-oga-on').checked = !!S.settings.ogaEnabled;
    $('#set-oga-base').value = S.settings.ogaBase;
    $('#set-oga-key').value = S.settings.ogaKey || '';
  }
  function saveSettings() {
    S.settings.overpass = $('#set-overpass').value.split(/\s+/).filter(Boolean);
    if (!S.settings.overpass.length) S.settings.overpass = DEFAULT_OVERPASS.slice();
    S.settings.proxy = $('#set-proxy').value.trim();
    S.settings.ogaEnabled = $('#set-oga-on').checked;
    S.settings.ogaBase = $('#set-oga-base').value.trim() || 'https://api.opengolfapi.org';
    S.settings.ogaKey = $('#set-oga-key').value.trim();
    // Keep following the built-in server list unless it was edited.
    const toSave = Object.assign({}, S.settings);
    if (JSON.stringify(toSave.overpass) === JSON.stringify(DEFAULT_OVERPASS)) delete toSave.overpass;
    localStorage.setItem(LS_SETTINGS, JSON.stringify(toSave));
    status('Settings saved');
  }

  // ----------------------------------------------------------- course state
  const isSample = (c) => !!c && /synthetic|sample layout/i.test(c.source || '');
  /** The made-up sample is not anywhere real: keep imagery overlays off. */
  function syncSampleControls() {
    const sample = isSample(state.course);
    ['#c-sat', '#h-sat'].forEach((sel) => {
      const el = $(sel);
      if (!el) return;
      if (sample && el.checked) el.checked = false;
      el.disabled = sample;
      el.parentElement.title = sample ? 'The offline sample is made up, so there is no real satellite image to compare it with' : '';
    });
    if (typeof syncOverlayControls === 'function') syncOverlayControls();
  }

  function setCourse(c, opts) {
    opts = opts || {};
    state.course = c;
    if (!opts.keepHistory) { state.history = []; state.selected = null; state.vertex = null; showSelection(); }
    updateUndo();
    state.holeIdx = Math.min(state.holeIdx, Math.max(0, c.holes.length - 1));
    if (!opts.keepHole) state.holeIdx = 0;
    if (!opts.keepView) state.vb = null;
    state.courseDirty = state.holeDirty = true;
    state.prep = null;
    persist();
    $('#course-title').textContent = c.name;
    syncSampleControls();
    drawMapCourse();
    if (opts.fit !== false) fitMapToCourse();
    if (state.view === 'course') renderCourse();
    if (state.view === 'hole') renderHole();
  }
  function changed() {
    state.course.edited = true;
    S.finalize(state.course);
    setCourse(state.course, { fit: false, keepHole: true, keepView: true, keepHistory: true });
  }

  // ----------------------------------------------------------- undo + moving
  function pushHistory() {
    if (!state.course) return;
    state.history.push(JSON.stringify(state.course));
    if (state.history.length > 80) state.history.shift();
    updateUndo();
  }
  function undo() {
    const snap = state.history.pop();
    if (!snap) return status('Nothing to undo');
    const sel = state.selected;
    setCourse(JSON.parse(snap), { fit: false, keepHole: true, keepView: true, keepHistory: true });
    const c = state.course;
    state.selected = sel && (sel.coll === 'boundary' ? c.boundary : c[sel.coll] && c[sel.coll][sel.idx]) ? sel : null;
    state.vertex = null;
    showSelection();
    drawMapCourse();
    status('Undone');
  }
  function updateUndo() {
    $$('.btn-undo').forEach((b) => { b.disabled = !state.history.length; });
  }
  const shift = (pts, d, P) => pts.map((p) => P.inv(G.add(P.fwd(p), d)));
  /** Move a whole item by d metres (local projection P). */
  function moveItem(coll, idx, d, P) {
    const c = state.course;
    if (coll === 'features') {
      const f = c.features[idx];
      if (f.rings) f.rings = f.rings.map((r) => shift(r, d, P));
      else if (f.coords) f.coords = shift(f.coords, d, P);
      else f.coord = shift([f.coord], d, P)[0];
    } else if (coll === 'pois') {
      c.pois[idx].coord = shift([c.pois[idx].coord], d, P)[0];
      c.pois[idx].placed = true;
    } else if (coll === 'holes') {
      c.holes[idx].path = shift(c.holes[idx].path, d, P);
    }
  }
  const svgPt = (svg, x, y) => {
    const pt = svg.createSVGPoint();
    pt.x = x; pt.y = y;
    const q = pt.matrixTransform(svg.getScreenCTM().inverse());
    return [q.x, q.y];
  };
  function persist() {
    try { localStorage.setItem(LS_COURSE, JSON.stringify(state.course)); } catch (e) { /* quota: ignore */ }
  }

  // ----------------------------------------------------------- tabs
  function show(view) {
    state.view = view;
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
    if (view === 'map' && map) setTimeout(() => map.invalidateSize(), 30);
    if (view === 'course') renderCourse();
    if (view === 'hole') renderHole();
  }

  // ----------------------------------------------------------- map
  let map = null, courseLayer = null, resultLayer = null, draftLayer = null, handleLayer = null;
  const KIND_STYLE = {
    fairway: { color: '#2a6a3a', fillColor: '#8dcb7b' }, green: { color: '#2a6a3a', fillColor: '#c9ebb8' },
    tee: { color: '#2a6a3a', fillColor: '#c9ebb8' }, bunker: { color: '#8b7547', fillColor: '#fbf8ea' },
    water: { color: '#2f6ea5', fillColor: '#7fb1dc' }, fescue: { color: '#9b7d43', fillColor: '#c4a566' },
    woods: { color: '#0f2a17', fillColor: '#1d4a2b' }, rough: { color: '#285f39', fillColor: '#2f7444' },
    range: { color: '#285f39', fillColor: '#3a8250' }, building: { color: '#7d121a', fillColor: '#b51f2a' },
    cartpath: { color: '#d9e2d6' }, creek: { color: '#7fb1dc' }, bridge: { color: '#8c6a4a' }, treerow: { color: '#2c5a24' },
  };

  function initMap() {
    if (!window.L) { $('#map-fallback').hidden = false; return; }
    map = L.map('map', { preferCanvas: true, zoomControl: true, worldCopyJump: true }).setView([39.5, -98.35], 4);
    const esri = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 21, maxNativeZoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    }).addTo(map);
    const labels = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 21, maxNativeZoom: 19,
    });
    const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 21, maxNativeZoom: 19, attribution: '© OpenStreetMap contributors',
    });
    L.control.layers({ 'Esri satellite': esri, 'OpenStreetMap': osm }, { 'Place labels': labels }).addTo(map);
    resultLayer = L.layerGroup().addTo(map);
    courseLayer = L.featureGroup().addTo(map);
    draftLayer = L.layerGroup().addTo(map);
    handleLayer = L.layerGroup().addTo(map);
    map.on('click', onMapClick);
  }

  function drawMapCourse() {
    if (!map || !courseLayer) return;
    courseLayer.clearLayers();
    state.selLayer = null;
    const c = state.course;
    if (!c) { drawHandles(); return; }
    const ll = (p) => [p[1], p[0]];
    const sel = state.selected;
    const isSel = (coll, i) => sel && sel.coll === coll && sel.idx === i;
    if (c.boundary) {
      const b = L.polygon(c.boundary.map((r) => r.map(ll)), { color: isSel('boundary', 0) ? '#00c8e8' : '#fbf3d9', weight: isSel('boundary', 0) ? 4 : 2, dashArray: '6 6', fill: false, interactive: true })
        .on('click', (e) => pick(e, 'boundary', 0)).addTo(courseLayer);
      if (isSel('boundary', 0)) state.selLayer = b;
    }
    const order = ['woods', 'rough', 'range', 'fescue', 'water', 'fairway', 'tee', 'green', 'bunker', 'building', 'creek', 'cartpath', 'bridge', 'treerow', 'tree', 'rock', 'pin'];
    const idx = c.features.map((f, i) => i).sort((a, b) => order.indexOf(c.features[a].kind) - order.indexOf(c.features[b].kind));
    idx.forEach((i) => {
      const f = c.features[i];
      const st = Object.assign({ weight: 1.5, fillOpacity: 0.55, opacity: 0.95 }, KIND_STYLE[f.kind] || { color: '#fff' });
      if (state.mapOutlines) Object.assign(st, { fillOpacity: 0.06, weight: 2, color: Rn.OUTLINE[f.kind] || st.color, fillColor: Rn.OUTLINE[f.kind] || st.color });
      if (isSel('features', i)) Object.assign(st, { color: '#00c8e8', weight: 4 });
      let layer;
      if (f.type === 'polygon') layer = L.polygon(f.rings.map((r) => r.map(ll)), st);
      else if (f.type === 'line') layer = L.polyline(f.coords.map(ll), Object.assign(st, { weight: isSel('features', i) ? 5 : 3 }));
      else if (f.kind === 'tree' || f.kind === 'rock') layer = L.circleMarker(ll(f.coord), { radius: 3, color: isSel('features', i) ? '#00c8e8' : '#173016', weight: 1, fillColor: f.kind === 'tree' ? '#4b7c32' : '#999', fillOpacity: 0.9 });
      else return;
      layer.on('click', (e) => pick(e, 'features', i)).addTo(courseLayer);
      if (isSel('features', i)) state.selLayer = layer;
    });
    c.holes.forEach((h, i) => {
      const hl = L.polyline(h.path.map(ll), { color: isSel('holes', i) ? '#00c8e8' : '#ffffff', weight: isSel('holes', i) ? 5 : 2.5, dashArray: '8 6' })
        .bindTooltip(String(h.ref), { permanent: true, direction: 'center', className: 'hole-tip' })
        .on('click', (e) => pick(e, 'holes', i)).addTo(courseLayer);
      if (isSel('holes', i)) state.selLayer = hl;
    });
    c.pois.forEach((p, i) => {
      const pm = L.circleMarker(ll(p.coord), { radius: 5, color: isSel('pois', i) ? '#00c8e8' : '#16301e', fillColor: '#fbf3da', fillOpacity: 1, weight: 2 })
        .bindTooltip(p.label, { direction: 'top' })
        .on('click', (e) => pick(e, 'pois', i)).addTo(courseLayer);
      if (isSel('pois', i)) state.selLayer = pm;
    });
    drawHandles();
  }

  /** What the current selection lets you edit on the map. */
  function editTarget() {
    const s = state.selected, c = state.course;
    if (!s || !c) return null;
    if (s.coll === 'features') {
      const f = c.features[s.idx];
      if (!f) return null;
      if (f.type === 'polygon') return { rings: f.rings, closed: true };
      if (f.type === 'line') return { rings: [f.coords], closed: false };
      return { point: f };
    }
    if (s.coll === 'holes') return c.holes[s.idx] ? { rings: [c.holes[s.idx].path], closed: false } : null;
    if (s.coll === 'boundary') return c.boundary ? { rings: c.boundary, closed: true } : null;
    if (s.coll === 'pois') return c.pois[s.idx] ? { point: c.pois[s.idx], poi: true } : null;
    return null;
  }

  function liveUpdate(t) {
    const lay = state.selLayer;
    if (!lay) return;
    const ll = (p) => [p[1], p[0]];
    if (t.point) lay.setLatLng(ll(t.point.coord));
    else if (t.closed) lay.setLatLngs(t.rings.map((r) => r.map(ll)));
    else lay.setLatLngs(t.rings[0].map(ll));
  }

  /** Drag handles for the selected item: white points reshape it, small
   * dots between them add a point, the ✥ handle moves the whole thing. */
  function drawHandles() {
    if (!handleLayer) return;
    handleLayer.clearLayers();
    if (state.tool !== 'select') return;
    const t = editTarget();
    if (!t) return;
    const ll = (p) => [p[1], p[0]];
    const all = t.point ? [t.point.coord] : [].concat(...t.rings);
    const b = G.bbox([all]);
    const mover = L.marker(ll(t.point ? t.point.coord : [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]), {
      draggable: true, zIndexOffset: 1000, title: 'Drag to move',
      icon: L.divIcon({ className: 'h-move', html: '✥', iconSize: [30, 30] }),
    }).addTo(handleLayer);
    let start = null, orig = null;
    mover.on('dragstart', () => {
      pushHistory();
      start = mover.getLatLng();
      orig = JSON.parse(JSON.stringify(t.point ? t.point.coord : t.rings));
    });
    mover.on('drag', () => {
      const now = mover.getLatLng();
      const dx = now.lng - start.lng, dy = now.lat - start.lat;
      if (t.point) t.point.coord = [orig[0] + dx, orig[1] + dy];
      else t.rings.forEach((r, k) => r.forEach((_, i) => { r[i] = [orig[k][i][0] + dx, orig[k][i][1] + dy]; }));
      liveUpdate(t);
    });
    mover.on('dragend', () => { if (t.poi) t.point.placed = true; changed(); });
    if (t.point) return;

    t.rings.forEach((r, k) => {
      const n = t.closed ? r.length - 1 : r.length;
      for (let i = 0; i < n; i++) {
        const active = state.vertex && state.vertex.k === k && state.vertex.i === i;
        const m = L.marker(ll(r[i]), {
          draggable: true, zIndexOffset: 500,
          icon: L.divIcon({ className: 'h-vertex' + (active ? ' active' : ''), iconSize: [14, 14] }),
        }).addTo(handleLayer);
        m.on('dragstart', pushHistory);
        m.on('drag', () => {
          const q = m.getLatLng();
          r[i] = [q.lng, q.lat];
          if (t.closed && i === 0) r[r.length - 1] = [q.lng, q.lat];
          liveUpdate(t);
        });
        m.on('dragend', changed);
        m.on('click', () => { state.vertex = { k, i }; drawHandles(); showSelection(); });
        if (!t.closed && i === n - 1) continue;
        const a = r[i], c2 = r[i + 1];
        const mid = L.marker(ll([(a[0] + c2[0]) / 2, (a[1] + c2[1]) / 2]), {
          draggable: true, zIndexOffset: 400, title: 'Drag or tap to add a point',
          icon: L.divIcon({ className: 'h-mid', iconSize: [10, 10] }),
        }).addTo(handleLayer);
        mid.on('dragstart', () => { pushHistory(); const q = mid.getLatLng(); r.splice(i + 1, 0, [q.lng, q.lat]); });
        mid.on('drag', () => { const q = mid.getLatLng(); r[i + 1] = [q.lng, q.lat]; liveUpdate(t); });
        mid.on('dragend', changed);
        mid.on('click', () => { pushHistory(); const q = mid.getLatLng(); r.splice(i + 1, 0, [q.lng, q.lat]); changed(); });
      }
    });
  }

  function fitMapToCourse() {
    if (!map || !state.course) return;
    const b = courseLayer.getBounds();
    if (b.isValid()) map.fitBounds(b, { padding: [20, 20] });
    else if (state.course.center) map.setView([state.course.center[1], state.course.center[0]], 16);
  }

  // ----------------------------------------------------------- search
  async function doSearch(q) {
    state.userActed = true;
    q = q.trim();
    if (!q) return;
    const list = $('#results');
    list.innerHTML = '';
    status('Searching…', 'busy');
    const jobs = [S.searchNominatim(q + (/golf/i.test(q) ? '' : ' golf')).catch((e) => ({ error: e }))];
    if (S.settings.ogaEnabled) jobs.push(S.ogaSearch(q).catch((e) => ({ error: e })));
    const [osm, oga] = await Promise.all(jobs);
    const items = [];
    const errs = [];
    if (oga && !oga.error) items.push(...oga); else if (oga && oga.error) errs.push('OpenGolfAPI: ' + oga.error.message);
    if (!osm.error) items.push(...osm); else errs.push('OpenStreetMap search: ' + osm.error.message);
    if (!items.length && !osm.error) {
      // Retry without the " golf" suffix (e.g. a town name).
      try { items.push(...(await S.searchNominatim(q))); } catch (e) { /* ignore */ }
    }
    status(errs.length && !items.length ? errs.join(' · ') : (items.length ? '' : 'No results'), errs.length && !items.length ? 'error' : undefined);
    showResults(items);
  }

  function showResults(items) {
    const list = $('#results');
    list.innerHTML = '';
    if (resultLayer) resultLayer.clearLayers();
    items.forEach((it) => {
      const li = document.createElement('li');
      li.innerHTML = `<div class="r-name"></div><div class="r-detail"></div>`;
      li.firstChild.textContent = it.name;
      const tag = document.createElement('span');
      tag.className = 'tag' + (it.source === 'opengolfapi' ? ' oga' : '');
      tag.textContent = it.source === 'opengolfapi' ? 'OpenGolfAPI' : (it.golfCourse ? 'OSM course' : 'place');
      li.firstChild.appendChild(tag);
      li.lastChild.textContent = it.detail || '';
      li.addEventListener('click', () => openResult(it));
      list.appendChild(li);
      if (map && it.center) {
        L.circleMarker([it.center[1], it.center[0]], { radius: 7, color: '#fff', weight: 2, fillColor: '#e3262f', fillOpacity: 1 })
          .bindTooltip(it.name).on('click', () => openResult(it)).addTo(resultLayer);
      }
    });
  }

  async function openResult(it) {
    state.userActed = true;
    try {
      if (it.source === 'opengolfapi') return await openOga(it);
      if (it.golfCourse || it.osmCourse) return await loadOsm(it.osm.type, it.osm.id, { bb: it.bb });
      // A place, not a course: look for courses around it.
      if (map && it.center) {
        map.setView([it.center[1], it.center[0]], 14);
        await coursesInView();
      }
    } catch (e) {
      console.error(e);
      status(e.message || String(e), 'error');
    }
  }

  async function loadOsm(type, id, extra) {
    status('Loading course…', 'busy');
    const c = await S.loadOsmCourse(type, id, (m) => status(m, 'busy'), extra && extra.bb);
    if (extra) {
      if (extra.name && (!c.name || c.name === 'Golf course')) c.name = extra.name;
      if (extra.scorecard) { c.scorecard = extra.scorecard; S.mergeScorecard(c); }
      if (extra.holes && !c.holes.length) { c.holes = extra.holes; S.finalize(c); }
      if (extra.ogaId) c.meta.opengolfapi = extra.ogaId;
    }
    const nFeat = c.features.length;
    setCourse(c);
    if (!c.holes.length) {
      status(`Loaded ${c.name}: ${nFeat} features but no hole lines in OSM. Draw them with “Hole line”.`, 'error');
    } else status(`Loaded ${c.name}: ${c.holes.length} holes, ${nFeat} features`);
    show('course');
  }

  async function openOga(it) {
    status('Loading OpenGolfAPI course…', 'busy');
    let holesData = null;
    if (it.id) { try { holesData = await S.ogaHoles(it.id); } catch (e) { /* holes route optional */ } }
    const extra = {
      name: it.name, ogaId: it.id,
      scorecard: (holesData && holesData.scorecard.length ? holesData.scorecard : null) || it.scorecard,
      holes: holesData && holesData.holes.length ? holesData.holes : null,
    };
    if (it.osm) {
      try { return await loadOsm(it.osm.type, it.osm.id, extra); } catch (e) {
        // Servers down: searching nearby would fail the same way.
        if (e.overpassDown) throw new Error('Couldn’t load the fairways and greens for ' + it.name + '. ' + e.message);
        if (it.osm.guess) { try { return await loadOsm('relation', it.osm.id, extra); } catch (e2) { /* fall through */ } }
      }
    }
    if (!it.center) throw new Error('This OpenGolfAPI record has no location or OSM id');
    status('Finding the course outline in OpenStreetMap…', 'busy');
    let near;
    try { near = await S.courseNear(it.center[1], it.center[0], it.name); } catch (e) {
      throw new Error('Couldn’t load the fairways and greens for ' + it.name + '. ' + e.message);
    }
    if (near) return loadOsm(near.type, near.id, Object.assign({}, extra, { bb: near.bb }));
    // No OSM course: start a traced course with the scorecard attached.
    const c = blankCourse(it.center, it.name);
    c.scorecard = extra.scorecard;
    if (extra.holes) c.holes = extra.holes;
    S.finalize(c);
    setCourse(c);
    if (map) map.setView([it.center[1], it.center[0]], 16);
    status('Not mapped in OpenStreetMap yet: trace it over the satellite image.', 'error');
  }

  async function coursesInView() {
    state.userActed = true;
    if (!map) return status('Map unavailable', 'error');
    if (map.getZoom() < 10) return status('Zoom in closer (to a town or city) first', 'error');
    const b = map.getBounds();
    status('Looking for golf courses in view…', 'busy');
    try {
      const list = await S.coursesInBBox(b.getSouth(), b.getWest(), b.getNorth(), b.getEast());
      status(list.length ? `${list.length} course(s) found` : 'No golf courses mapped here');
      showResults(list.map((c) => ({ source: 'osm', name: c.name, detail: `OSM ${c.type} ${c.id}`, center: c.center, bb: c.bb, osm: { type: c.type, id: c.id }, osmCourse: true })));
    } catch (e) { status(e.message, 'error'); }
  }

  // ----------------------------------------------------------- demo
  // The demo is a real course fetched live from OpenStreetMap, so it sits on
  // the real satellite image. Several famous courses are tried and the first
  // one mapped hole by hole wins. Offline, a made-up sample layout is shown
  // instead (with the satellite overlay switched off, as it matches nothing).
  const DEMO_COURSES = [
    { name: 'TPC Sawgrass (Stadium Course)', lat: 30.1975, lon: -81.3946, match: 'Stadium' },
    { name: 'Pebble Beach Golf Links', lat: 36.5680, lon: -121.9500, match: 'Pebble Beach' },
    { name: 'Torrey Pines (South)', lat: 32.9010, lon: -117.2450, match: 'South' },
    { name: 'Bethpage Black', lat: 40.7450, lon: -73.4550, match: 'Black' },
    { name: 'Old Course, St Andrews', lat: 56.3435, lon: -2.8030, match: 'Old' },
  ];

  /** startup: load quietly in the background and never replace a course
   * the user opened in the meantime. */
  async function loadDemo(startup) {
    const before = state.course;
    if (!startup) state.userActed = true;
    // The background demo never overrides something the user has started.
    const untouched = () => !startup || (!state.userActed && state.course === before);
    status('Loading a real course from OpenStreetMap…', 'busy');
    try {
      // One request: mapped holes and golf courses around every candidate.
      const q = '[out:json][timeout:25];' + DEMO_COURSES.map((d) => `way[golf=hole](around:1500,${d.lat},${d.lon});out count;nwr[leisure=golf_course](around:2500,${d.lat},${d.lon});out bb tags;`).join('');
      const els = (await S.overpass(q)).elements;
      const groups = [];
      els.forEach((e) => { if (e.type === 'count') groups.push({ n: +((e.tags && (e.tags.ways || e.tags.total)) || 0), courses: [] }); else if (groups.length) groups[groups.length - 1].courses.push(S.courseOf(e)); });
      let best = groups.findIndex((g) => g.n >= 9 && g.courses.length);
      if (best < 0) best = groups.reduce((bi, g, i) => (g.courses.length && (bi < 0 || g.n > groups[bi].n) ? i : bi), -1);
      if (best < 0) throw new Error('no demo course found');
      const d = DEMO_COURSES[best];
      const near = S.pickCourse(groups[best].courses, d.lat, d.lon, d.match);
      status('Loading ' + (near.name || d.name) + '…', 'busy');
      const c = await S.loadOsmCourse(near.type, near.id, (m) => status(m, 'busy'), near.bb);
      if (!untouched()) return false;
      setCourse(c, { fit: true });
      status(`Demo: ${c.name}, ${c.holes.length} holes from OpenStreetMap. Turn on Satellite to compare.`);
      if (!startup) show('course');
      return true;
    } catch (e) {
      console.warn('Demo: falling back to the offline sample', e);
      if (!untouched()) return false;
      setCourse(Demo.course(), { fit: true });
      if (!startup) show('course');
      status('Couldn’t reach OpenStreetMap, so this is a made-up sample layout (it isn’t a real place). Try “Load demo course” again later for a real one.', 'error');
      return false;
    }
  }

  // ----------------------------------------------------------- tracing
  function blankCourse(center, name) {
    return { version: 1, name: name || 'Untitled course', source: 'Traced from satellite imagery', osm: null, center,
      boundary: null, features: [], holes: [], pois: [], scorecard: null, meta: {} };
  }

  function setTool(t) {
    state.tool = t;
    state.draft = [];
    $$('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
    $('#draw-actions').hidden = t === 'select' || toolKind(t) === 'point' || t === 'detect';
    clearDetect();
    if (map) {
      $('#map').classList.toggle('drawing', t !== 'select');
      if (t === 'select') map.doubleClickZoom.enable(); else map.doubleClickZoom.disable();
    }
    drawDraft();
    drawHandles();
  }
  const toolKind = (t) => {
    const b = $(`.tool[data-tool="${t}"]`);
    return (b && b.dataset.kind) || (t === 'select' ? 'select' : 'polygon');
  };

  function ensureCourse(latlng) {
    if (!state.course) {
      const c = blankCourse([latlng.lng, latlng.lat], 'Untitled course');
      state.course = c;
    }
  }

  function onMapClick(e) {
    const t = state.tool;
    if (t === 'select') { state.selected = null; state.vertex = null; showSelection(); drawMapCourse(); return; }
    ensureCourse(e.latlng);
    const p = [e.latlng.lng, e.latlng.lat];
    const kind = toolKind(t);
    if (t === 'detect') { runDetect(e.latlng); return; }
    if (kind === 'point') {
      pushHistory();
      if (t === 'tree') state.course.features.push({ id: 'u' + Date.now(), kind: 'tree', type: 'point', coord: p, tags: { natural: 'tree' } });
      else {
        const label = prompt('Label text (e.g. CLUBHOUSE, RESTROOMS)');
        if (!label) { state.history.pop(); updateUndo(); return; }
        state.course.pois.push({ label: label.toUpperCase(), coord: p });
      }
      changed();
      return;
    }
    // Close a polygon by tapping its first vertex.
    if (kind === 'polygon' && state.draft.length >= 3 && map) {
      const a = map.latLngToContainerPoint([state.draft[0][1], state.draft[0][0]]);
      if (a.distanceTo(e.containerPoint) < 14) return finishDraft();
    }
    state.draft.push(p);
    drawDraft();
  }

  function drawDraft() {
    if (!draftLayer) return;
    draftLayer.clearLayers();
    const d = state.draft;
    if (!d.length) return;
    const ll = d.map((p) => [p[1], p[0]]);
    const kind = toolKind(state.tool);
    const st = Object.assign({ weight: 2, dashArray: '5 5', color: '#00c8e8', fillOpacity: 0.35 }, KIND_STYLE[state.tool] ? { fillColor: KIND_STYLE[state.tool].fillColor } : {});
    if (kind === 'polygon' && d.length >= 3) L.polygon(ll, st).addTo(draftLayer);
    else L.polyline(ll, st).addTo(draftLayer);
    ll.forEach((x, i) => L.circleMarker(x, { radius: i ? 4 : 6, color: '#00c8e8', fillColor: '#fff', fillOpacity: 1, weight: 2 }).addTo(draftLayer));
  }

  function finishDraft() {
    const t = state.tool, d = state.draft, kind = toolKind(t);
    const c = state.course;
    if (!c) return;
    const before = JSON.stringify(c);
    if (kind === 'polygon') {
      if (d.length < 3) return status('A shape needs at least 3 points', 'error');
      const ring = d.concat([d[0]]);
      if (t === 'boundary') c.boundary = [ring];
      else c.features.push({ id: 'u' + Date.now(), kind: t, type: 'polygon', rings: [ring], tags: S.kindToTags(t) });
    } else if (t === 'hole') {
      if (d.length < 2) return status('Tap the tee, any dogleg points, then the green', 'error');
      const used = new Set(c.holes.map((h) => h.ref));
      let n = 1;
      while (used.has(n)) n++;
      const meters = d.slice(1).reduce((s, p, i) => s + G.haversine(d[i], p), 0);
      const yards = Math.round(meters * 1.09361);
      const parGuess = yards <= 250 ? 3 : yards <= 470 ? 4 : 5;
      const ans = prompt(`Hole number and par (${yards} yds)`, `${n} ${parGuess}`);
      if (ans === null) return;
      const [ref, par] = ans.split(/[\s,/]+/).map((v) => parseInt(v, 10));
      c.holes = c.holes.filter((h) => h.ref !== (ref || n));
      c.holes.push({ ref: ref || n, par: par || parGuess, handicap: null, name: '', yards: null, path: d.slice() });
    } else {
      if (d.length < 2) return status('A line needs at least 2 points', 'error');
      c.features.push({ id: 'u' + Date.now(), kind: t, type: 'line', coords: d.slice(), tags: S.kindToTags(t) });
    }
    state.history.push(before);
    state.draft = [];
    drawDraft();
    changed();
  }

  // ----------------------------------------------------------- auto-detect
  let detectRun = 0;
  async function runDetect(latlng) {
    const kind = $('#detect-kind').value;
    const run = ++detectRun;
    state.detect = { seed: latlng, kind, result: null, busy: true };
    showDetect();
    status(`Reading the satellite image around that ${kind}…`, 'busy');
    try {
      const r = await Detect.run(latlng.lat, latlng.lng, kind, +$('#detect-tol').value);
      if (run !== detectRun || !state.detect) return;
      state.detect.result = r;
      state.detect.busy = false;
      status('');
    } catch (e) {
      if (run !== detectRun) return;
      console.warn(e);
      state.detect = null;
      status(e.message || String(e), 'error');
    }
    showDetect();
  }

  function clearDetect() {
    detectRun++;
    state.detect = null;
    showDetect();
  }

  function showDetect() {
    const box = $('#detect-result');
    const d = state.detect;
    if (draftLayer && state.tool === 'detect') draftLayer.clearLayers();
    if (!d) { box.hidden = true; return; }
    box.hidden = false;
    const ll = (p) => [p[1], p[0]];
    if (draftLayer) {
      L.circleMarker([d.seed.lat, d.seed.lng], { radius: 5, color: '#fff', weight: 2, fillColor: '#e3262f', fillOpacity: 1 }).addTo(draftLayer);
      if (d.result) {
        L.polygon(d.result.ring.map(ll), { color: '#00c8e8', weight: 2.5, dashArray: '6 4', fillColor: (KIND_STYLE[d.kind] || {}).fillColor || '#fff', fillOpacity: 0.35 }).addTo(draftLayer);
      }
    }
    if (d.busy) { box.innerHTML = '<b>Detecting…</b>'; return; }
    const r = d.result;
    box.innerHTML = `<b></b><div class="hint"></div><div class="row wrap"><button class="btn primary" id="det-accept">Add ${d.kind}</button><button class="btn" id="det-retry">Try again</button><button class="btn" id="det-discard">Discard</button></div>`;
    box.firstChild.textContent = `Found a ${d.kind} of about ${r.areaM2.toLocaleString()} m²`;
    box.children[1].textContent = r.leaked
      ? 'It spilled into the surroundings. Lower the sensitivity, or tap nearer the middle.'
      : 'Check the dashed outline against the image. Adjust the sensitivity to grow or shrink it, then add it.';
    $('#det-accept').onclick = acceptDetect;
    $('#det-retry').onclick = () => runDetect(d.seed);
    $('#det-discard').onclick = clearDetect;
  }

  function acceptDetect() {
    const d = state.detect;
    if (!d || !d.result) return;
    pushHistory();
    state.course.features.push({ id: 'u' + Date.now(), kind: d.kind, type: 'polygon', rings: [d.result.ring],
      tags: Object.assign(S.kindToTags(d.kind), { source: 'GolfSimp auto-detect (Esri World Imagery)' }) });
    clearDetect();
    changed();
    status(`Added the ${d.kind}. Tap another, or use Select to fine-tune it.`);
  }

  function pick(e, coll, idx) {
    if (state.tool !== 'select') return; // let the click reach the map for drawing
    L.DomEvent.stopPropagation(e);
    state.selected = { coll, idx };
    state.vertex = null;
    showSelection();
    drawMapCourse();
  }

  function showSelection() {
    const box = $('#selection');
    const s = state.selected, c = state.course;
    if (!s || !c || !editTarget()) { box.hidden = true; return; }
    box.hidden = false;
    let label = '';
    if (s.coll === 'features') label = c.features[s.idx].kind;
    if (s.coll === 'holes') { const h = c.holes[s.idx]; label = `Hole ${h.ref} · par ${h.par || '?'}`; }
    if (s.coll === 'pois') label = 'Label: ' + c.pois[s.idx].label;
    if (s.coll === 'boundary') label = 'Course boundary';
    box.innerHTML = `<b></b><div class="hint"></div><div class="row wrap"></div>`;
    box.firstChild.textContent = 'Selected: ' + label;
    box.children[1].textContent = editTarget() && editTarget().point
      ? 'Drag the ✥ handle to move it.'
      : 'Drag ✥ to move it, drag the white points to reshape, drag or tap a small dot to add a point. Tap a point, then Delete point to remove it.';
    const row = box.lastChild;
    const btn = (txt, fn) => { const b = document.createElement('button'); b.className = 'btn'; b.textContent = txt; b.onclick = fn; row.appendChild(b); };
    if (s.coll === 'holes') {
      btn('Edit number / par / handicap', () => {
        const h = c.holes[s.idx];
        const ans = prompt('Hole number, par, handicap', `${h.ref} ${h.par || ''} ${h.handicap || ''}`.trim());
        if (!ans) return;
        pushHistory();
        const [r, p, hc] = ans.split(/[\s,/]+/).map((v) => parseInt(v, 10));
        if (r) h.ref = r;
        h.par = p || h.par; h.handicap = hc || h.handicap;
        changed(); showSelection();
      });
      btn('Reverse direction', () => { pushHistory(); c.holes[s.idx].path.reverse(); changed(); });
    }
    const t = editTarget();
    if (state.vertex && t && t.rings) {
      btn('Delete point', () => {
        const r = t.rings[state.vertex.k];
        if (!r) return;
        if (r.length - 1 < (t.closed ? 4 : 2)) return status('Too few points left to remove one', 'error');
        pushHistory();
        r.splice(state.vertex.i, 1);
        if (t.closed && state.vertex.i === 0) r[r.length - 1] = r[0].slice();
        state.vertex = null;
        changed(); showSelection();
      });
    }
    btn('Delete', () => {
      pushHistory();
      if (s.coll === 'boundary') c.boundary = null; else c[s.coll].splice(s.idx, 1);
      state.selected = null; showSelection(); changed();
    });
  }

  // ----------------------------------------------------------- course view
  function renderCourse() {
    const svg = $('#course-svg');
    const c = state.course;
    $('#course-empty').hidden = !!c;
    if (!c) { svg.innerHTML = ''; return; }
    renderStats();
    if (state.courseDirty) {
      const sat = $('#c-sat').checked, mode = $('#c-mode').value;
      const r = Rn.course(c, { smooth: $('#c-smooth').checked && !(sat && mode === 'outlines'), satellite: sat, overlay: mode, blend: +$('#c-blend').value });
      svg.innerHTML = r.svg;
      state.coursePrep = r.prep;
      state.courseVB0 = r.viewBox;
      if (!state.vb) state.vb = r.viewBox.slice();
      state.courseDirty = false;
    }
    applyVB();
    refreshTiles();
  }

  function renderStats() {
    const c = state.course;
    const par = c.holes.reduce((s, h) => s + (h.par || 0), 0);
    const yards = c.holes.reduce((s, h) => s + (h.yards || Math.round(G.length(h.path.map((p) => G.projection(c.center[1], c.center[0]).fwd(p))) * 1.09361)), 0);
    $('#course-stats').innerHTML = `<b></b> · ${c.holes.length} holes${par ? ` · par ${par}` : ''}${yards ? ` · ${yards.toLocaleString()} yds` : ''} · <span></span>`;
    $('#course-stats b').textContent = c.name;
    $('#course-stats span').textContent = c.source + (c.edited ? ' (edited)' : '');
  }

  function applyVB() {
    const v = state.vb;
    if (v) $('#course-svg').setAttribute('viewBox', v.map((x) => x.toFixed(1)).join(' '));
    updateSwipe('course');
  }

  // ----------------------------------------------------------- overlays
  function overlayOn(which) {
    return $(which === 'course' ? '#c-sat' : '#h-sat').checked && $(which === 'course' ? '#c-mode' : '#h-mode').value === 'swipe';
  }
  /** Position the swipe divider and the clip that reveals the illustration
   * to its left (satellite to its right). */
  function updateSwipe(which) {
    const svg = $(which === 'course' ? '#course-svg' : '#hole-svg');
    const handle = $(which === 'course' ? '#c-swipe-handle' : '#h-swipe-handle');
    const on = overlayOn(which);
    handle.hidden = !on;
    if (!on || !svg.getScreenCTM()) return;
    const frac = state.swipe[which];
    handle.style.left = (frac * 100).toFixed(2) + '%';
    const r = svg.getBoundingClientRect();
    const rect = svg.querySelector('.swipe-rect');
    if (!rect || !r.width) return;
    const x = svgPt(svg, r.left + r.width * frac, r.top + r.height / 2)[0];
    const big = 1e7;
    rect.setAttribute('x', x - big); rect.setAttribute('width', big);
    rect.setAttribute('y', -big); rect.setAttribute('height', 2 * big);
  }
  function setupSwipe(which) {
    const handle = $(which === 'course' ? '#c-swipe-handle' : '#h-swipe-handle');
    const svg = $(which === 'course' ? '#course-svg' : '#hole-svg');
    let active = null;
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      active = e.pointerId;
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
      if (active !== e.pointerId) return;
      const r = svg.getBoundingClientRect();
      state.swipe[which] = Math.max(0.01, Math.min(0.99, (e.clientX - r.left) / r.width));
      updateSwipe(which);
    });
    const end = (e) => { if (active === e.pointerId) active = null; };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }
  function syncOverlayControls() {
    [['c', 'course'], ['h', 'hole']].forEach(([p]) => {
      const sat = $(`#${p}-sat`).checked;
      $(`#${p}-mode`).hidden = !sat;
      $(`#${p}-blend`).hidden = !sat || $(`#${p}-mode`).value !== 'blend';
    });
    const outl = $('#c-sat').checked && $('#c-mode').value === 'outlines';
    $('#legend').innerHTML = outl
      ? Rn.OUTLINE_LEGEND.map(([n, k]) => `<span><i class="ol" style="border-color:${Rn.OUTLINE[k]}"></i>${n}</span>`).join('') + '<span class="hint">Outlines show the mapped data as-is, over Esri imagery</span>'
      : Rn.LEGEND.map(([n, fill, edge]) => `<span><i style="background:${fill};border-color:${edge}"></i>${n}</span>`).join('');
  }

  let tileTimer = null;
  function refreshTiles() {
    clearTimeout(tileTimer);
    tileTimer = setTimeout(() => {
      const g = document.getElementById('c-sat-tiles');
      if (!g || !state.coursePrep || !state.vb) return;
      const svg = $('#course-svg');
      const v = state.vb;
      const mpp = Math.max(v[2] / (svg.clientWidth || 800), v[3] / (svg.clientHeight || 600));
      g.innerHTML = Rn.tiles(state.coursePrep.P, [v[0], v[1], v[0] + v[2], v[1] + v[3]], mpp);
    }, 150);
  }

  function setupPanZoom() {
    const svg = $('#course-svg');
    const pts = new Map();
    let moved = 0, downTarget = null, lastPinch = null, drag = null;
    const scale = () => {
      const v = state.vb;
      return Math.max(v[2] / svg.clientWidth, v[3] / svg.clientHeight);
    };
    const toSvg = (x, y) => {
      const r = svg.getBoundingClientRect();
      const v = state.vb, s = scale();
      // xMidYMid meet: content is centred in the element.
      const ox = (r.width - v[2] / s) / 2, oy = (r.height - v[3] / s) / 2;
      return [v[0] + (x - r.left - ox) * s, v[1] + (y - r.top - oy) * s];
    };
    const zoomAt = (cx, cy, f) => {
      const v = state.vb;
      const p = toSvg(cx, cy);
      const w0 = state.courseVB0 ? state.courseVB0[2] : v[2];
      f = Math.max(f, (w0 / 60) / v[2]);
      f = Math.min(f, (w0 * 3) / v[2]);
      state.vb = [p[0] - (p[0] - v[0]) * f, p[1] - (p[1] - v[1]) * f, v[2] * f, v[3] * f];
      applyVB();
    };
    svg.addEventListener('wheel', (e) => {
      if (!state.vb) return;
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, Math.exp(e.deltaY * 0.0015));
      refreshTiles();
    }, { passive: false });
    svg.addEventListener('pointerdown', (e) => {
      if (!state.vb) return;
      if (state.editCourse && pts.size === 0) {
        const el = e.target.closest('[data-f], [data-poi], .badge');
        if (el) {
          e.preventDefault();
          const els = el.dataset.f != null ? [...svg.querySelectorAll(`[data-f="${el.dataset.f}"]`)] : [el];
          drag = { el, els, id: e.pointerId, start: svgPt(svg, e.clientX, e.clientY), d: [0, 0] };
        }
      }
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      moved = 0; downTarget = e.target; lastPinch = null;
    });
    window.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      const prev = pts.get(e.pointerId);
      const cur = [e.clientX, e.clientY];
      if (drag && drag.id === e.pointerId && pts.size === 1) {
        const p = svgPt(svg, cur[0], cur[1]);
        drag.d = [p[0] - drag.start[0], p[1] - drag.start[1]];
        drag.els.forEach((n) => n.setAttribute('transform', `translate(${drag.d[0].toFixed(1)} ${drag.d[1].toFixed(1)})`));
        moved += Math.abs(cur[0] - prev[0]) + Math.abs(cur[1] - prev[1]);
        pts.set(e.pointerId, cur);
        return;
      }
      if (drag) { drag.els.forEach((n) => n.removeAttribute('transform')); drag = null; }
      if (pts.size === 1) {
        const s = scale();
        state.vb[0] -= (cur[0] - prev[0]) * s;
        state.vb[1] -= (cur[1] - prev[1]) * s;
        moved += Math.abs(cur[0] - prev[0]) + Math.abs(cur[1] - prev[1]);
        pts.set(e.pointerId, cur);
        applyVB();
      } else if (pts.size === 2) {
        pts.set(e.pointerId, cur);
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        if (lastPinch) {
          zoomAt(mid[0], mid[1], lastPinch.d / d);
          const s = scale();
          state.vb[0] -= (mid[0] - lastPinch.mid[0]) * s;
          state.vb[1] -= (mid[1] - lastPinch.mid[1]) * s;
          applyVB();
        }
        lastPinch = { d, mid };
        moved += 10;
      }
    });
    const up = (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      lastPinch = null;
      if (drag && moved >= 4) {
        const { el, d } = drag;
        drag = null;
        commitCourseDrag(el, d);
        return;
      }
      if (drag) { drag.els.forEach((n) => n.removeAttribute('transform')); drag = null; }
      if (pts.size === 0) {
        if (moved < 6 && downTarget) {
          const badge = downTarget.closest && downTarget.closest('.badge');
          if (badge) { state.holeIdx = +badge.dataset.hole; state.holeDirty = true; show('hole'); }
        }
        refreshTiles();
      }
    };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  function commitCourseDrag(el, d) {
    const P = state.coursePrep.P;
    const c = state.course;
    pushHistory();
    if (el.dataset.f != null) moveItem('features', +el.dataset.f, d, P);
    else if (el.dataset.poi != null) moveItem('pois', +el.dataset.poi, d, P);
    else if (el.dataset.hole != null) c.holes[+el.dataset.hole].badge = P.inv([+el.dataset.x + d[0], +el.dataset.y + d[1]]);
    changed();
  }

  // ----------------------------------------------------------- hole view
  function setupHoleDrag() {
    const svg = $('#hole-svg');
    let drag = null;
    svg.addEventListener('pointerdown', (e) => {
      if (!state.editHole || !state.holeGeo) return;
      const el = e.target.closest('[data-callout], .flag, [data-f]');
      if (!el) return;
      e.preventDefault();
      svg.setPointerCapture(e.pointerId);
      let type = 'f', els = [el];
      if (el.dataset.callout) type = 'callout';
      else if (el.classList.contains('flag')) type = 'flag';
      else els = [...svg.querySelectorAll(`[data-f="${el.dataset.f}"]`)];
      drag = { el, els, type, id: e.pointerId, start: svgPt(svg, e.clientX, e.clientY), d: [0, 0] };
    });
    svg.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const p = svgPt(svg, e.clientX, e.clientY);
      drag.d = [p[0] - drag.start[0], p[1] - drag.start[1]];
      // Map features live inside the rotated group: un-rotate the drag.
      const t = drag.type === 'f' ? G.rotate(drag.d, -state.holeGeo.rad, [0, 0]) : drag.d;
      drag.els.forEach((n) => n.setAttribute('transform', `translate(${t[0].toFixed(2)} ${t[1].toFixed(2)})`));
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const { type, el, d } = drag;
      drag = null;
      const g = state.holeGeo;
      if (Math.hypot(d[0], d[1]) < 3 * g.mpp) { renderHole(); return; }
      const c = state.course;
      const h = c.holes[state.holeIdx];
      const P = g.prep.P;
      pushHistory();
      if (type === 'callout') {
        c.layout = c.layout || {};
        c.layout.callouts = c.layout.callouts || {};
        const m = c.layout.callouts[h.ref] = c.layout.callouts[h.ref] || {};
        const o = m[el.dataset.callout] || [0, 0];
        m[el.dataset.callout] = [o[0] + d[0] / g.mpp, o[1] + d[1] / g.mpp];
      } else if (type === 'flag') {
        const e2 = el.querySelector('ellipse');
        const local = G.rotate([+e2.getAttribute('cx') + d[0], +e2.getAttribute('cy') + d[1]], -g.rad, g.tee);
        const ll = P.inv(local);
        if (g.pinIdx != null) c.features[g.pinIdx].coord = ll;
        else c.features.push({ id: 'u' + Date.now(), kind: 'pin', type: 'point', coord: ll, tags: { golf: 'pin' } });
      } else {
        moveItem('features', +el.dataset.f, G.rotate(d, -g.rad, [0, 0]), P);
      }
      changed();
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
  }

  function renderHole() {
    const c = state.course;
    const empty = $('#hole-empty');
    const card = $('.hole-card');
    renderChips();
    if (!c || !c.holes.length) {
      card.hidden = true; empty.hidden = false;
      empty.innerHTML = c ? 'This course has no hole lines yet. In <b>Find &amp; trace</b>, use <b>Hole line</b>: tap the tee, any dogleg points, then the green.'
        : 'Load a course first.';
      return;
    }
    card.hidden = false; empty.hidden = true;
    const svg = $('#hole-svg');
    const hSat = $('#h-sat').checked, hMode = $('#h-mode').value;
    const wantSmooth = !(hSat && hMode === 'outlines');
    if (!state.prep || state.prepSmooth !== wantSmooth) { state.prep = Rn.prepare(c, wantSmooth); state.prepSmooth = wantSmooth; }
    const r = Rn.hole(c, state.holeIdx, {
      prep: state.prep, pxHeight: svg.clientHeight || 760,
      labels: $('#h-labels').checked, yardages: $('#h-yards').checked,
      satellite: hSat, overlay: hMode, blend: +$('#h-blend').value,
      calloutOffsets: c.layout && c.layout.callouts && c.layout.callouts[c.holes[state.holeIdx].ref],
    });
    state.holeGeo = r ? r.geo : null;
    if (!r) { svg.innerHTML = ''; return; }
    svg.setAttribute('viewBox', r.viewBox.map((x) => x.toFixed(1)).join(' '));
    svg.innerHTML = r.svg;
    updateSwipe('hole');
    renderHoleInfo(r.info);
    state.holeDirty = false;
  }

  function renderChips() {
    const box = $('#hole-chips');
    const c = state.course;
    box.innerHTML = '';
    if (!c) return;
    c.holes.forEach((h, i) => {
      const b = document.createElement('button');
      b.className = 'chip' + (i === state.holeIdx ? ' active' : '');
      b.textContent = h.ref;
      b.onclick = () => { state.holeIdx = i; renderHole(); };
      box.appendChild(b);
    });
  }

  function renderHoleInfo(info) {
    const el = $('#hole-info');
    const list = (obj) => Object.entries(obj).map(([k, v]) =>
      `<li class="${v ? '' : 'zero'}">${Rn.esc(k)}${v > 1 ? ` <small>×${v}</small>` : ''}</li>`).join('');
    const card = state.course.scorecard && state.course.scorecard.find((s) => s.hole === info.ref);
    el.innerHTML = `
      <h2>Hole ${info.ref}</h2>
      <div class="hole-meta">
        <div>Par<b>${info.par || '–'}</b></div>
        <div>Yards<b>${info.yards ? info.yards : '–'}</b></div>
        <div>Handicap<b>${info.handicap || '–'}</b></div>
      </div>
      <div class="hole-cols">
        <div><h4>Polygons</h4><ul>${list(info.polygons)}</ul></div>
        <div><h4>Lines</h4><ul>${list(info.lines)}</ul><h4 style="margin-top:14px">Points</h4><ul>${list(info.points)}</ul></div>
      </div>
      <p class="hole-note">${info.yards !== info.yardsLine ? `Card yardage ${info.yards}; measured along the hole line ${info.yardsLine} yds. ` : 'Yardage measured along the mapped hole line. '}${card ? 'Par and handicap from the scorecard.' : ''}
      Trees on the edges are drawn for illustration; mapped trees and woods come from the data.</p>`;
  }

  // ----------------------------------------------------------- export
  function download(name, blob) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  const slug = () => (state.course ? state.course.name : 'course').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  function svgString(svgEl, withTiles) {
    const clone = svgEl.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
    const vb = clone.getAttribute('viewBox').split(/\s+/).map(Number);
    const w = 2400, h = Math.round((w * vb[3]) / vb[2]);
    clone.setAttribute('width', w);
    clone.setAttribute('height', h);
    clone.setAttribute('font-family', 'Inter, Segoe UI, system-ui, sans-serif');
    if (!withTiles) clone.querySelectorAll('image').forEach((n) => n.remove());
    return { text: new XMLSerializer().serializeToString(clone), w, h };
  }
  function exportSVG(svgEl, name) {
    if (!svgEl.innerHTML) return;
    download(name + '.svg', new Blob([svgString(svgEl, true).text], { type: 'image/svg+xml' }));
  }
  function exportPNG(svgEl, name) {
    if (!svgEl.innerHTML) return;
    const { text, w, h } = svgString(svgEl, false);
    const img = new Image();
    img.onload = () => {
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      cv.toBlob((b) => download(name + '.png', b), 'image/png');
    };
    img.onerror = () => status('PNG export failed', 'error');
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text);
    if (svgEl.querySelector('image')) status('PNG export leaves out satellite tiles; use SVG to keep them');
  }

  // ----------------------------------------------------------- import
  async function importFile(file) {
    try {
      const j = JSON.parse(await file.text());
      const r = S.importJSON(j);
      if (r.course) {
        if (!r.course.center) S.finalize(r.course);
        setCourse(r.course);
        status(`Imported ${r.course.name}`);
        show('course');
      } else if (r.oga) {
        await openOga(r.oga);
      }
    } catch (e) { status(e.message, 'error'); }
  }

  // ----------------------------------------------------------- wiring
  function wire() {
    $$('.tab').forEach((t) => t.addEventListener('click', () => show(t.dataset.view)));
    $('#search-form').addEventListener('submit', (e) => { e.preventDefault(); doSearch($('#search-input').value); });
    $('#btn-inview').onclick = coursesInView;
    $('#btn-demo').onclick = () => loadDemo();
    $$('.tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
    $('#btn-finish').onclick = finishDraft;
    $('#btn-undo').onclick = () => { state.draft.pop(); drawDraft(); };
    $('#btn-cancel').onclick = () => { state.draft = []; drawDraft(); };
    $('#btn-blank').onclick = () => {
      if (!map) return;
      const name = prompt('Course name', 'Untitled course');
      if (name === null) return;
      const ctr = map.getCenter();
      setCourse(blankCourse([ctr.lng, ctr.lat], name), { fit: false });
      if (map.getZoom() < 15) map.setZoom(16);
      setTool('boundary');
      status('Trace the course boundary, then fairways, greens and hole lines');
    };
    $('#btn-render').onclick = () => show('course');
    $$('.btn-undo').forEach((b) => { b.onclick = undo; });
    $('#c-edit').addEventListener('change', (e) => {
      state.editCourse = e.target.checked;
      $('#course-svg').classList.toggle('editing', state.editCourse);
      if (state.editCourse) status('Drag fairways, greens, bunkers, water, hole numbers or labels. Drag empty space to pan.');
    });
    $('#h-edit').addEventListener('change', (e) => {
      state.editHole = e.target.checked;
      $('#hole-svg').classList.toggle('editing', state.editHole);
      if (state.editHole) status('Drag labels, the flag, or any green, bunker, fairway, tee or hazard');
    });
    $('#h-reset').onclick = () => {
      const c = state.course;
      const h = c && c.holes[state.holeIdx];
      if (!h || !c.layout || !c.layout.callouts || !c.layout.callouts[h.ref]) return status('Labels are already in their automatic places');
      pushHistory();
      delete c.layout.callouts[h.ref];
      changed();
    };
    $('#file-import').addEventListener('change', (e) => { if (e.target.files[0]) importFile(e.target.files[0]); e.target.value = ''; });
    $('#btn-export-json').onclick = () => state.course && download(slug() + '.golfsimp.json', new Blob([JSON.stringify(state.course)], { type: 'application/json' }));
    $('#btn-export-geojson').onclick = () => state.course && download(slug() + '.geojson', new Blob([JSON.stringify(S.toGeoJSON(state.course))], { type: 'application/geo+json' }));
    $('#btn-save-settings').onclick = saveSettings;
    $('#btn-test-servers').onclick = async () => {
      saveSettings();
      const ul = $('#server-test');
      ul.hidden = false;
      ul.innerHTML = '';
      const rows = {};
      for (const url of [S.settings.proxy && S.settings.proxy.replace(/\/$/, '') + '/overpass', ...S.settings.overpass].filter(Boolean)) {
        const li = document.createElement('li');
        li.textContent = new URL(url).host + ': testing…';
        ul.appendChild(li); rows[url] = li;
      }
      await S.testOverpass((r) => {
        const li = rows[r.url];
        li.className = r.ok ? 'ok' : 'bad';
        li.textContent = new URL(r.url).host + ': ' + (r.ok ? 'OK, ' + (r.ms / 1000).toFixed(1) + ' s' : r.msg);
      });
    };
    $('#btn-clear-cache').onclick = async () => { await S.clearCache(); status('Saved downloads cleared'); };
    $('#btn-oga-id').onclick = async () => {
      const id = $('#oga-id').value.trim();
      if (!id) return;
      saveSettings();
      try {
        status('Loading OpenGolfAPI course…', 'busy');
        const base = S.settings.ogaBase.replace(/\/$/, '');
        const res = await fetch(`${base}/v1/courses/${encodeURIComponent(id)}`, { headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error('OpenGolfAPI ' + res.status);
        const j = await res.json();
        await openOga(S.ogaNormalize(j.data || j.course || j));
      } catch (e) { status(e.message, 'error'); }
    };

    ['#c-smooth', '#c-sat', '#c-blend', '#c-mode'].forEach((s) => $(s).addEventListener('input', () => { syncOverlayControls(); state.courseDirty = true; renderCourse(); }));
    $('#c-fit').onclick = () => { state.vb = state.courseVB0 ? state.courseVB0.slice() : null; applyVB(); refreshTiles(); };
    $('#c-svg').onclick = () => exportSVG($('#course-svg'), slug());
    $('#c-png').onclick = () => exportPNG($('#course-svg'), slug());

    ['#h-labels', '#h-yards', '#h-sat', '#h-blend', '#h-mode'].forEach((s) => $(s).addEventListener('input', () => { syncOverlayControls(); renderHole(); }));
    setupSwipe('course');
    setupSwipe('hole');
    $('#map-outlines').addEventListener('change', (e) => { state.mapOutlines = e.target.checked; drawMapCourse(); });
    ['#detect-kind', '#detect-tol'].forEach((s) => $(s).addEventListener('change', () => {
      if (state.detect && state.detect.seed && !state.detect.busy) runDetect(state.detect.seed);
    }));
    const step = (d) => { const n = state.course ? state.course.holes.length : 0; if (!n) return; state.holeIdx = (state.holeIdx + d + n) % n; renderHole(); };
    $('#h-prev').onclick = () => step(-1);
    $('#h-next').onclick = () => step(1);
    $('#h-svg').onclick = () => exportSVG($('#hole-svg'), slug() + '-hole-' + (state.course.holes[state.holeIdx] || {}).ref);
    $('#h-png').onclick = () => exportPNG($('#hole-svg'), slug() + '-hole-' + (state.course.holes[state.holeIdx] || {}).ref);
    document.addEventListener('keydown', (e) => {
      if (e.target.matches('input, textarea')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
      if (state.view === 'hole' && e.key === 'ArrowRight') step(1);
      if (state.view === 'hole' && e.key === 'ArrowLeft') step(-1);
      if (state.view === 'map' && e.key === 'Enter' && state.draft.length) finishDraft();
      if (state.view === 'map' && e.key === 'Escape') { state.draft = []; drawDraft(); }
    });
    let rt = null;
    window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (state.view === 'hole') renderHole(); if (state.view === 'course') { refreshTiles(); updateSwipe('course'); } }, 200); });

    syncOverlayControls();
  }

  function init() {
    loadSettings();
    initMap();
    wire();
    setupPanZoom();
    setupHoleDrag();
    let restored = null;
    try { restored = JSON.parse(localStorage.getItem(LS_COURSE) || 'null'); } catch (e) { /* ignore */ }
    const params = new URLSearchParams(location.search);
    if (params.get('osm')) {
      const [type, id] = params.get('osm').split('/');
      loadOsm(type, id).catch((e) => status(e.message, 'error'));
    } else if (params.get('demo') === 'sample') {
      setCourse(Demo.course(), { fit: true });
    } else if (restored && restored.features && !isSample(restored)) {
      setCourse(restored);
    } else {
      // First visit (or the old made-up demo was saved): show a real course.
      loadDemo(true);
    }
    const v = params.get('view');
    if (v) show(v);
  }

  window.GolfSimp = { state, setCourse, show, renderHole, renderCourse, undo,
    focus: (lonlat, z) => map && map.setView([lonlat[1], lonlat[0]], z || 19) };
  document.addEventListener('DOMContentLoaded', init);
})();
