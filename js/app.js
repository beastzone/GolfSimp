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
    tool: 'select', draft: [], selected: null,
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
    if (kind !== 'busy') statusTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? 7000 : 3000);
  }

  // ----------------------------------------------------------- settings
  function loadSettings() {
    try { Object.assign(S.settings, JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}')); } catch (e) { /* ignore */ }
    $('#set-overpass').value = S.settings.overpass.join('\n');
    $('#set-oga-on').checked = !!S.settings.ogaEnabled;
    $('#set-oga-base').value = S.settings.ogaBase;
    $('#set-oga-key').value = S.settings.ogaKey || '';
  }
  function saveSettings() {
    S.settings.overpass = $('#set-overpass').value.split(/\s+/).filter(Boolean);
    S.settings.ogaEnabled = $('#set-oga-on').checked;
    S.settings.ogaBase = $('#set-oga-base').value.trim() || 'https://api.opengolfapi.org';
    S.settings.ogaKey = $('#set-oga-key').value.trim();
    localStorage.setItem(LS_SETTINGS, JSON.stringify(S.settings));
    status('Settings saved');
  }

  // ----------------------------------------------------------- course state
  function setCourse(c, opts) {
    opts = opts || {};
    state.course = c;
    state.holeIdx = Math.min(state.holeIdx, Math.max(0, c.holes.length - 1));
    if (!opts.keepHole) state.holeIdx = 0;
    if (!opts.keepView) state.vb = null;
    state.courseDirty = state.holeDirty = true;
    state.prep = null;
    persist();
    $('#course-title').textContent = c.name;
    drawMapCourse();
    if (opts.fit !== false) fitMapToCourse();
    if (state.view === 'course') renderCourse();
    if (state.view === 'hole') renderHole();
  }
  function changed() {
    state.course.edited = true;
    S.finalize(state.course);
    setCourse(state.course, { fit: false, keepHole: true, keepView: true });
  }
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
  let map = null, courseLayer = null, resultLayer = null, draftLayer = null;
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
    map.on('click', onMapClick);
  }

  function drawMapCourse() {
    if (!map || !courseLayer) return;
    courseLayer.clearLayers();
    const c = state.course;
    if (!c) return;
    const ll = (p) => [p[1], p[0]];
    const sel = state.selected;
    const isSel = (coll, i) => sel && sel.coll === coll && sel.idx === i;
    if (c.boundary) {
      L.polygon(c.boundary.map((r) => r.map(ll)), { color: '#fbf3d9', weight: 2, dashArray: '6 6', fill: false, interactive: true })
        .on('click', (e) => pick(e, 'boundary', 0)).addTo(courseLayer);
    }
    const order = ['woods', 'rough', 'range', 'fescue', 'water', 'fairway', 'tee', 'green', 'bunker', 'building', 'creek', 'cartpath', 'bridge', 'treerow', 'tree', 'rock', 'pin'];
    const idx = c.features.map((f, i) => i).sort((a, b) => order.indexOf(c.features[a].kind) - order.indexOf(c.features[b].kind));
    idx.forEach((i) => {
      const f = c.features[i];
      const st = Object.assign({ weight: 1.5, fillOpacity: 0.55, opacity: 0.95 }, KIND_STYLE[f.kind] || { color: '#fff' });
      if (isSel('features', i)) Object.assign(st, { color: '#00c8e8', weight: 4 });
      let layer;
      if (f.type === 'polygon') layer = L.polygon(f.rings.map((r) => r.map(ll)), st);
      else if (f.type === 'line') layer = L.polyline(f.coords.map(ll), Object.assign(st, { weight: isSel('features', i) ? 5 : 3 }));
      else if (f.kind === 'tree' || f.kind === 'rock') layer = L.circleMarker(ll(f.coord), { radius: 3, color: isSel('features', i) ? '#00c8e8' : '#173016', weight: 1, fillColor: f.kind === 'tree' ? '#4b7c32' : '#999', fillOpacity: 0.9 });
      else return;
      layer.on('click', (e) => pick(e, 'features', i)).addTo(courseLayer);
    });
    c.holes.forEach((h, i) => {
      L.polyline(h.path.map(ll), { color: isSel('holes', i) ? '#00c8e8' : '#ffffff', weight: isSel('holes', i) ? 5 : 2.5, dashArray: '8 6' })
        .bindTooltip(String(h.ref), { permanent: true, direction: 'center', className: 'hole-tip' })
        .on('click', (e) => pick(e, 'holes', i)).addTo(courseLayer);
    });
    c.pois.forEach((p, i) => {
      L.circleMarker(ll(p.coord), { radius: 5, color: '#16301e', fillColor: '#fbf3da', fillOpacity: 1, weight: 2 })
        .bindTooltip(p.label, { direction: 'top' })
        .on('click', (e) => pick(e, 'pois', i)).addTo(courseLayer);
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
    try {
      if (it.source === 'opengolfapi') return await openOga(it);
      if (it.golfCourse || it.osmCourse) return await loadOsm(it.osm.type, it.osm.id);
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
    const c = await S.loadOsmCourse(type, id, (m) => status(m, 'busy'));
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
        if (it.osm.guess) { try { return await loadOsm('relation', it.osm.id, extra); } catch (e2) { /* fall through */ } }
      }
    }
    if (!it.center) throw new Error('This OpenGolfAPI record has no location or OSM id');
    status('Finding the course outline in OpenStreetMap…', 'busy');
    const near = await S.courseNear(it.center[1], it.center[0], it.name);
    if (near) return loadOsm(near.type, near.id, extra);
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
    if (!map) return status('Map unavailable', 'error');
    if (map.getZoom() < 10) return status('Zoom in closer (to a town or city) first', 'error');
    const b = map.getBounds();
    status('Looking for golf courses in view…', 'busy');
    try {
      const list = await S.coursesInBBox(b.getSouth(), b.getWest(), b.getNorth(), b.getEast());
      status(list.length ? `${list.length} course(s) found` : 'No golf courses mapped here');
      showResults(list.map((c) => ({ source: 'osm', name: c.name, detail: `OSM ${c.type} ${c.id}`, center: c.center, osm: { type: c.type, id: c.id }, osmCourse: true })));
    } catch (e) { status(e.message, 'error'); }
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
    $('#draw-actions').hidden = t === 'select' || toolKind(t) === 'point';
    if (map) {
      $('#map').classList.toggle('drawing', t !== 'select');
      if (t === 'select') map.doubleClickZoom.enable(); else map.doubleClickZoom.disable();
    }
    drawDraft();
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
    if (t === 'select') { state.selected = null; showSelection(); drawMapCourse(); return; }
    ensureCourse(e.latlng);
    const p = [e.latlng.lng, e.latlng.lat];
    const kind = toolKind(t);
    if (kind === 'point') {
      if (t === 'tree') state.course.features.push({ id: 'u' + Date.now(), kind: 'tree', type: 'point', coord: p, tags: { natural: 'tree' } });
      else {
        const label = prompt('Label text (e.g. CLUBHOUSE, RESTROOMS)');
        if (!label) return;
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
    state.draft = [];
    drawDraft();
    changed();
  }

  function pick(e, coll, idx) {
    if (state.tool !== 'select') return; // let the click reach the map for drawing
    L.DomEvent.stopPropagation(e);
    state.selected = { coll, idx };
    showSelection();
    drawMapCourse();
  }

  function showSelection() {
    const box = $('#selection');
    const s = state.selected, c = state.course;
    if (!s || !c) { box.hidden = true; return; }
    box.hidden = false;
    let label = '';
    if (s.coll === 'features') label = c.features[s.idx].kind;
    if (s.coll === 'holes') { const h = c.holes[s.idx]; label = `Hole ${h.ref} · par ${h.par || '?'}`; }
    if (s.coll === 'pois') label = 'Label: ' + c.pois[s.idx].label;
    if (s.coll === 'boundary') label = 'Course boundary';
    box.innerHTML = `<b></b><div class="row wrap"></div>`;
    box.firstChild.textContent = 'Selected: ' + label;
    const row = box.lastChild;
    const btn = (txt, fn) => { const b = document.createElement('button'); b.className = 'btn'; b.textContent = txt; b.onclick = fn; row.appendChild(b); };
    if (s.coll === 'holes') {
      btn('Edit number / par / handicap', () => {
        const h = c.holes[s.idx];
        const ans = prompt('Hole number, par, handicap', `${h.ref} ${h.par || ''} ${h.handicap || ''}`.trim());
        if (!ans) return;
        const [r, p, hc] = ans.split(/[\s,/]+/).map((v) => parseInt(v, 10));
        if (r) h.ref = r;
        h.par = p || h.par; h.handicap = hc || h.handicap;
        changed(); showSelection();
      });
      btn('Reverse direction', () => { c.holes[s.idx].path.reverse(); changed(); });
    }
    btn('Delete', () => {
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
      const r = Rn.course(c, { smooth: $('#c-smooth').checked, satellite: $('#c-sat').checked, blend: +$('#c-blend').value });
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
    let moved = 0, downTarget = null, lastPinch = null;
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
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      moved = 0; downTarget = e.target; lastPinch = null;
    });
    window.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      const prev = pts.get(e.pointerId);
      const cur = [e.clientX, e.clientY];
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

  // ----------------------------------------------------------- hole view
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
    if (!state.prep) state.prep = Rn.prepare(c, true);
    const r = Rn.hole(c, state.holeIdx, {
      prep: state.prep, pxHeight: svg.clientHeight || 760,
      labels: $('#h-labels').checked, yardages: $('#h-yards').checked,
      satellite: $('#h-sat').checked, blend: +$('#h-blend').value,
    });
    if (!r) { svg.innerHTML = ''; return; }
    svg.setAttribute('viewBox', r.viewBox.map((x) => x.toFixed(1)).join(' '));
    svg.innerHTML = r.svg;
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
    $('#btn-demo').onclick = () => { setCourse(Demo.course()); status('Demo course loaded (synthetic data)'); show('course'); };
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
    $('#file-import').addEventListener('change', (e) => { if (e.target.files[0]) importFile(e.target.files[0]); e.target.value = ''; });
    $('#btn-export-json').onclick = () => state.course && download(slug() + '.golfsimp.json', new Blob([JSON.stringify(state.course)], { type: 'application/json' }));
    $('#btn-export-geojson').onclick = () => state.course && download(slug() + '.geojson', new Blob([JSON.stringify(S.toGeoJSON(state.course))], { type: 'application/geo+json' }));
    $('#btn-save-settings').onclick = saveSettings;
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

    ['#c-smooth', '#c-sat', '#c-blend'].forEach((s) => $(s).addEventListener('input', () => { state.courseDirty = true; renderCourse(); }));
    $('#c-fit').onclick = () => { state.vb = state.courseVB0 ? state.courseVB0.slice() : null; applyVB(); refreshTiles(); };
    $('#c-svg').onclick = () => exportSVG($('#course-svg'), slug());
    $('#c-png').onclick = () => exportPNG($('#course-svg'), slug());

    ['#h-labels', '#h-yards', '#h-sat', '#h-blend'].forEach((s) => $(s).addEventListener('input', renderHole));
    const step = (d) => { const n = state.course ? state.course.holes.length : 0; if (!n) return; state.holeIdx = (state.holeIdx + d + n) % n; renderHole(); };
    $('#h-prev').onclick = () => step(-1);
    $('#h-next').onclick = () => step(1);
    $('#h-svg').onclick = () => exportSVG($('#hole-svg'), slug() + '-hole-' + (state.course.holes[state.holeIdx] || {}).ref);
    $('#h-png').onclick = () => exportPNG($('#hole-svg'), slug() + '-hole-' + (state.course.holes[state.holeIdx] || {}).ref);
    document.addEventListener('keydown', (e) => {
      if (e.target.matches('input, textarea')) return;
      if (state.view === 'hole' && e.key === 'ArrowRight') step(1);
      if (state.view === 'hole' && e.key === 'ArrowLeft') step(-1);
      if (state.view === 'map' && e.key === 'Enter' && state.draft.length) finishDraft();
      if (state.view === 'map' && e.key === 'Escape') { state.draft = []; drawDraft(); }
    });
    let rt = null;
    window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (state.view === 'hole') renderHole(); if (state.view === 'course') refreshTiles(); }, 200); });

    $('#legend').innerHTML = Rn.LEGEND.map(([n, fill, edge]) => `<span><i style="background:${fill};border-color:${edge}"></i>${n}</span>`).join('');
  }

  function init() {
    loadSettings();
    initMap();
    wire();
    setupPanZoom();
    let restored = null;
    try { restored = JSON.parse(localStorage.getItem(LS_COURSE) || 'null'); } catch (e) { /* ignore */ }
    const params = new URLSearchParams(location.search);
    if (params.get('osm')) {
      const [type, id] = params.get('osm').split('/');
      loadOsm(type, id).catch((e) => status(e.message, 'error'));
    } else if (restored && restored.features) {
      setCourse(restored);
    } else {
      setCourse(Demo.course(), { fit: true });
    }
    const v = params.get('view');
    if (v) show(v);
  }

  window.GolfSimp = { state, setCourse, show, renderHole, renderCourse };
  document.addEventListener('DOMContentLoaded', init);
})();
