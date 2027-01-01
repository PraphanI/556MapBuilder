"use strict";
// World units are model millimetres (1:56), y up like Blender. Item x,y = footprint CENTRE, rot = degrees CCW.
// WEB = the Netlify copy: no server, no Blender. Maps save to / open from the user's own computer (see "web build" below).
const WEB = !!window.WEB || /[?&]web=1/.test(location.search);
const WEB_WALLS = true;       // the online copy now carries the Walls tab (release 2026-12; set false to hide it online)
const BUST = () => WEB ? "" : "?t=" + Date.now();
const $ = s => document.querySelector(s);
const cv = $("#cv"), ctx = cv.getContext("2d");
let LIB = null, DEF = {}, IMG = {}, PLAN = {};
let items = [], sel = null, group = [], boxSel = null, uidN = 1, gidN = 1, filePath = null, renderCfg = {};
let view = { ox: 400, oy: 500, z: 1.2 };
let undoS = [], redoS = [], dirty = false;
let ghost = null, drag = null, pan = null, spaceDown = false, tilesRev = 0;
// PRINT SCALE. The map is laid out in 28 mm units (that is what snapping and the saved layout use); every size SHOWN is multiplied by k.
// 32 mm: the long straight is built at 168 mm.  15 mm: the long straight is built at 90 mm.  Every other size is derived from the 28 mm design
// by the same ratio (as the catalogue cards do), so only the long straight exists as a model at 32 mm and 15 mm.
const SCALES = { "28": { name: "28 mm", tile: 160, k: 1 }, "32": { name: "32 mm", tile: 168, k: 168 / 160 }, "15": { name: "15 mm", tile: 90, k: 90 / 160 } };
let scaleId = "28";
const SK = () => SCALES[scaleId].k;
const sz = v => { const x = v * SK(); return Math.abs(x - Math.round(x)) < 0.05 ? String(Math.round(x)) : x.toFixed(1); };
function setScale(id, quiet) {
  scaleId = SCALES[id] ? id : "28"; $("#scaleSel").value = scaleId;
  if (typeof buildPalette === "function" && LIB) buildPalette();
  if (!quiet) { dirty = true; changed(); }
}
const TOL = 3.5;                                    // edge bands are read off 3 px/mm pictures
const OBJ_COL = { "Residential Building": "#e0b84a", "Commercial Building": "#4a9be0", "Public Structure": "#3fb8a5", "Stretch Goal": "#c0607a" };

// ---------------------------------------------------------------- library
let BFAV = [];                                       // ready-made favourites shipped with the app (static/favs_builtin.json)
async function loadLib() {
  LIB = await (await fetch("library.json" + BUST())).json();
  try { BFAV = (await (await fetch("favs_builtin.json" + BUST())).json()).favourites || []; } catch (e) { BFAV = []; }
  if (WEB && !WEB_WALLS) LIB.objects = LIB.objects.filter(d => !d.wall);
  DEF = {}; IMG = {}; PLAN = {};
  for (const k in clsCache) delete clsCache[k];
  for (const d of [...LIB.tiles, ...LIB.objects]) {
    DEF[d.id] = d;
    if (d.img) { const im = new Image(); im.onload = draw; im.src = d.img + BUST(); IMG[d.id] = im; }
    if (d.plan) { const pm = new Image(); pm.src = d.plan + BUST(); PLAN[d.id] = pm; }      // road/footpath classes are read from the plan, not the picture
  }
}
async function init() {
  await loadLib();
  buildPalette();
  const qp = new URLSearchParams(location.search).get("open");              // ?open=<layout path> opens that layout instead of the saved draft
  if (WEB && !WEB_WALLS) { document.querySelector('.tabs button[data-t="wall"]').hidden = true; const vw = $("#vWalls"); if (vw) { vw.checked = false; vw.closest("label").hidden = true; } $("#lock_wall").closest("label").hidden = true; }
  if (WEB) { $("#bRender").hidden = true; $("#bRefresh").hidden = true; $("#bFeed").hidden = false; }
  if (qp && !WEB) { try { const o = await (await fetch("/api/open?path=" + encodeURIComponent(qp))).json(); if (!o.error) { load(o, qp); fit(); resize(); return; } } catch (e) {} }
  try { const s = localStorage.getItem("mb_draft"); if (s) { const o = JSON.parse(s); const wasDirty = !!o.dirty; load(o, o.filePath || null); dirty = wasDirty; fileLabel(); } } catch (e) {}
  fit(); resize();
  if (!WEB) try { const j = localStorage.getItem("mb_job"); if (j) watchJob(j, true); } catch (e) {}
}

// Tiles that join the road mouth of any parking lot tile (same face test the map uses). Worked out once, on first use, then kept.
let PARK_FIT = null;
function parkFit() {
  if (PARK_FIT) return PARK_FIT;
  PARK_FIT = new Set();
  for (const p of LIB.tiles) if (p.group === "Parking") for (const f of fitList({ uid: -1, id: p.id, x: 0, y: 0, rot: 0 }, true)) for (const t of f.tiles) if (t.group !== "Parking") PARK_FIT.add(t.id);
  return PARK_FIT;
}
// Plain-English tips for the Walls tab: what each piece is for (shown when the mouse rests on its card)
const WALL_TIP = {
  Corner: "Corner pillar: where two walls meet at 90 degrees (two faces at 90 degrees).",
  Straight: "Straight pillar: sits between two panels in a straight line (one panel on each side).",
  End: "End pillar: closes the free end of a wall (one face).",
  T: "T pillar: where a wall branches off another (three faces).",
  Cross: "Cross pillar: where two walls cross (four faces).",
  Full: "Full panel (62.6 mm): joins to a pillar or a gate at each end, never directly to another panel. Two Half panels plus a pillar make the same length.",
  Half: "Half panel (27.8 mm): joins to a pillar or a gate at each end, never directly to another panel.",
  Breached: "Breach panel: a damaged Full panel with a hole. Joins to a pillar or a gate at each end.",
  BreachedEnd: "End breach panel: has one joint only, so it ends a run next to a pillar.",
  Pedestrian: "Man gate: has its own pillars built in, so it joins panels directly. No extra pillar needed beside it.",
  Vehicle: "Vehicle gate: has its own pillars built in, so it joins panels directly. No extra pillar needed beside it."
};
const wallKey = id => { const m = /^wall_W0\d[CD]_([A-Za-z]+)/.exec(id); return m ? m[1] : ""; };
let palTab = "plain";                                   // first tab: the plain ground tiles; "tile" = the road tiles
function buildPalette() {
  $("#fCore").closest("label").hidden = palTab !== "tile";           // the parking lot filter only applies to the Roads tab
  if (palTab === "preset") return presetTab();
  if (palTab === "fav") return favTab();
  const q = $("#q").value.toLowerCase(), core = $("#fCore").checked && palTab === "tile", pf = palTab === "tile" ? parkFit() : new Set();
  const defs = (palTab === "plain" ? LIB.tiles.filter(d => d.group === "Plain ground" || d.ext === "plain" && d.sc === scaleId) : palTab === "tile" ? LIB.tiles.filter(d => d.group !== "Plain ground" && d.ext !== "plain" && (!d.ext || d.sc === scaleId)) : palTab === "prop" ? LIB.objects.filter(d => d.prop) : palTab === "wall" ? LIB.objects.filter(d => d.wall) : LIB.objects.filter(d => !d.prop && !d.wall)).filter(d =>
    (!q || (d.label + " " + d.sku + " " + (d.num || "")).toLowerCase().includes(q)) && (!core || d.group === "Parking" || pf.has(d.id)));
  const groups = {};
  defs.forEach(d => (groups[d.group] = groups[d.group] || []).push(d));
  const order = ["Street", "Offset street", "Median", "Roundabout", "Plain ground", "One-lane", "Alley", "Transition", "Parking", "Edge extension", "Residential Building", "Commercial Building", "Public Structure", "Stretch Goal", "Bins", "Cabinets", "Guardrails", "Skip and stacks", "Crates and stacks", "Craters and debris"];
  const keys = Object.keys(groups).sort((a, b) => (order.indexOf(a) + 99) % 99 - (order.indexOf(b) + 99) % 99);
  $("#list").innerHTML = keys.map(g => `<div class="grp">${g}</div>` + groups[g].map(d => {
    const badge = pf.has(d.id) ? `<span class="badge pk" title="Joins the road mouth of a parking lot tile">parking lot entry</span>` : "";
    const pic = d.img ? `<img src="${d.img}" draggable="false">` : `<img draggable="false" src="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" fill="#c7d3be"/></svg>')}">`;
    const tip = d.sku && d.sku.includes("Levelled") && d.ext ? "Levelled: the top is raised to footpath height, for use beside levelled plain tiles or a footpath. It makes a step beside a road or a standard plain tile." : d.id.startsWith("plainlv_") ? "Levelled: the top is raised to footpath height, so it sits flush beside a footpath. It makes a step beside a road." : d.id.startsWith("plain_") ? "Standard: the top is at road height, so it sits flush beside a road. It makes a step beside a footpath." : d.id === "obj_D09" ? "Has openable doors inside." : d.id === "obj_D03" ? "No openable doors inside. For those, use Residential Block B MkII." : "";
    return `<div class="card" data-id="${d.id}"${tip ? ` title="${tip}"` : ""}>${pic}<div><div class="t">${d.num ? d.num + " · " : ""}${d.label}${badge}</div><div class="s">${sz(d.w)} × ${sz(d.l)} mm${d.h ? " × " + sz(d.h) : ""}</div></div></div>`;
  }).join("")).join("");
}
document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => {
  document.querySelectorAll(".tabs button").forEach(x => x.classList.toggle("on", x === b));
  palTab = b.dataset.t; $("#palNote").hidden = palTab !== "prop"; $("#wallNote").hidden = palTab !== "wall"; buildPalette();
});
$("#q").oninput = $("#fCore").onchange = buildPalette;
$("#list").addEventListener("pointerdown", e => {
  const fc = e.target.closest(".fcard");                          // a favourite: drag the whole saved set onto the map
  if (fc) { if (e.target.closest("button")) return; const f = fc.dataset.b !== undefined ? BFAV[+fc.dataset.b] : favGet()[+fc.dataset.i], ok = f && f.items.filter(fitsScale); if (ok && ok.length) { drag = { fav: ok }; e.preventDefault(); } return; }
  const c = e.target.closest(".card"); if (!c) return;
  drag = { def: DEF[c.dataset.id], fromPal: true }; e.preventDefault();
});

// ---------------------------------------------------------------- geometry
const rad = d => d * Math.PI / 180;
function rot2(x, y, deg) {
  const k = ((deg % 360) + 360) % 360; let c, s;
  if (k === 0) { c = 1; s = 0 } else if (k === 90) { c = 0; s = 1 } else if (k === 180) { c = -1; s = 0 } else if (k === 270) { c = 0; s = -1 }
  else { c = Math.cos(rad(k)); s = Math.sin(rad(k)); }
  return [x * c - y * s, x * s + y * c];
}
function tileEdges(it) {
  const d = DEF[it.id], hw = d.w / 2, hl = d.l / 2;
  const L = [["Y0", -hw, -hl, hw, -hl, 0, -1], ["Y1", -hw, hl, hw, hl, 0, 1], ["X0", -hw, -hl, -hw, hl, -1, 0], ["X1", hw, -hl, hw, hl, 1, 0]];
  return L.map(([k, ax, ay, bx, by, nx, ny]) => {
    const [a0, a1] = rot2(ax, ay, it.rot), [b0, b1] = rot2(bx, by, it.rot), [n0, n1] = rot2(nx, ny, it.rot);
    const horiz = Math.abs(b0 - a0) > Math.abs(b1 - a1);
    const P0 = horiz ? a0 : a1, P1 = horiz ? b0 : b1, fixed = (horiz ? a1 : a0) + (horiz ? it.y : it.x);
    const off = horiz ? it.x : it.y, up = P1 > P0;
    let t = P0 + off, iv = [];
    for (const [type, w] of d.edges[k]) { iv.push(up ? [t, t + w, type] : [t - w, t, type]); t += up ? w : -w; }
    iv.sort((p, q) => p[0] - q[0]);
    return { key: k, axis: horiz ? "x" : "y", fixed: Math.round(fixed * 100) / 100, n: Math.round(horiz ? n1 : n0),
             lo: iv[0][0], hi: iv[iv.length - 1][1], iv, it };
  });
}
// Two faces join when their ROAD lines up. Kerb, footpath and bare ground are all just "ground" to each other:
// a closed face (a roundabout's retaining kerb, a dead end) sits against a plain tile or a footpath without fault.
const typeAt = (e, t) => { for (const v of e.iv) if (t >= v[0] && t < v[1]) return v[2] === "road" ? "road" : v[2] === "lot" ? "lot" : "ground"; return null; };   // "lot" = parking surface between lot tiles: joins only "lot"
const nearBound = (e, t) => e.iv.some(v => Math.abs(t - v[0]) < TOL || Math.abs(t - v[1]) < TOL);
function compare(a, b) {                              // -> {lo,hi,ok} or null
  if (a.axis !== b.axis || a.n !== -b.n || Math.abs(a.fixed - b.fixed) > 1) return null;
  const lo = Math.max(a.lo, b.lo), hi = Math.min(a.hi, b.hi);
  if (hi - lo < 1) return null;
  let ok = true;
  for (let t = lo + 0.5; t < hi; t += 1) {
    if (typeAt(a, t) !== typeAt(b, t) && !nearBound(a, t) && !nearBound(b, t)) { ok = false; break; }
  }
  return { lo, hi, ok };
}
// A road on a face has a footpath (10 mm or more, past its kerb) on BOTH sides. The offset tiles and diagonals run their road along one edge of the face
// (kerb at the very edge, no footpath), so a lot mouth, which has a footpath beside it, does not meet them properly.
function footEach(e, u) {
  const i = e.iv.indexOf(u), side = (step) => { let j = i + step; while (e.iv[j] && e.iv[j][2] === "kerb") j += step; const q = e.iv[j]; return !!q && q[2] === "path" && q[1] - q[0] >= 10; };
  return side(-1) && side(1);
}
// Parking lot fit list: for each road face of a parking lot tile (its entrance, and the exit of an extendable lot) the tiles that join it
// exactly, found with the same face test the map uses (every tile, all four turns, placed flush against the face).
function fitList(it, roadOnly) {
  const out = [];
  for (const f of tileEdges(it)) {
    const roads = f.iv.filter(v => v[2] === "road" || (!roadOnly && v[2] === "lot"));
    if (!roads.length) continue;
    const found = new Map();
    for (const d of LIB.tiles) {
      if (d.group === "Plain ground" || d.ext) continue;
      for (const rot of [0, 90, 180, 270]) {
        const ex = Math.abs(rot2(d.w, d.l, rot)[f.axis === "x" ? 1 : 0]), wd = Math.abs(rot2(d.w, d.l, rot)[f.axis === "x" ? 0 : 1]);
        // slide the candidate along the face, 1 mm steps, so a tile narrower than the face can meet a mouth that sits to one side
        let ok = false;
        for (let s = Math.round(f.lo - wd); s <= Math.round(f.hi + wd) && !ok; s++) {
          const c = { uid: -1, id: d.id, x: it.x, y: it.y, rot };
          if (f.axis === "x") { c.y = f.fixed + f.n * ex / 2; c.x = s; } else { c.x = f.fixed + f.n * ex / 2; c.y = s; }
          // the face test passes AND the candidate's road meets every road of this face AND sits IN LINE with it: that road is centred on the mouth (2 mm) and
          // the candidate's whole face lies within the lot's face, so it does not hang off to one side
          ok = tileEdges(c).some(e => { const r = compare(f, e); return r && r.ok && e.lo >= f.lo - 1 && e.hi <= f.hi + 1 && roads.every(v => { const m = (v[0] + v[1]) / 2, u = e.iv.find(q => q[2] === v[2] && m >= q[0] && m < q[1]); return r.lo <= v[0] + 1 && r.hi >= v[1] - 1 && u && Math.abs((u[0] + u[1]) / 2 - m) <= 2 && (v[2] !== "road" || footEach(e, u)); }); });
        }
        if (ok) { found.set(d.id, d); break; }
      }
    }
    out.push({ face: f.key, road: roads.map(v => Math.round(v[1] - v[0])), tiles: [...found.values()] });
  }
  return out;
}
function obb(it) {                                    // corners of a footprint, world
  const d = DEF[it.id], hw = d.w / 2, hl = d.l / 2;
  return [[-hw, -hl], [hw, -hl], [hw, hl], [-hw, hl]].map(([x, y]) => { const [a, b] = rot2(x, y, it.rot); return [a + it.x, b + it.y]; });
}
function satOverlap(A, B) {
  for (const P of [A, B]) for (let i = 0; i < 4; i++) {
    const [x1, y1] = P[i], [x2, y2] = P[(i + 1) % 4], nx = y2 - y1, ny = x1 - x2;
    const pr = Q => Q.map(([x, y]) => x * nx + y * ny), a = pr(A), b = pr(B), n = Math.hypot(nx, ny);
    const gap = Math.max(Math.min(...a) - Math.max(...b), Math.min(...b) - Math.max(...a)) / n;
    if (gap >= -1) return false;
  }
  return true;
}
function aabb(it) { const c = obb(it).map(p => p[0]), r = obb(it).map(p => p[1]); return [Math.min(...c), Math.min(...r), Math.max(...c), Math.max(...r)]; }

// class under a point of a tile: 'road' | 'kerb' | 'path' | 'plain'
const CLS = { road: [174, 182, 188], kerb: [90, 98, 105], path: [230, 224, 212], plain: [199, 211, 190], drain: [31, 111, 120] };
const clsCache = {};
function tileClass(d, lx, ly) {
  if (d.plain) return "plain";
  let g = clsCache[d.id];
  if (!g) {
    const im = PLAN[d.id]; if (!im || !im.complete || !im.naturalWidth) return "plain";
    const c = document.createElement("canvas"); c.width = im.width; c.height = im.height;
    const x = c.getContext("2d"); x.drawImage(im, 0, 0); g = clsCache[d.id] = { data: x.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height };
  }
  const px = Math.min(g.w - 1, Math.max(0, Math.floor(lx * 3))), py = Math.min(g.h - 1, Math.max(0, Math.floor((d.l - ly) * 3)));
  const i = (py * g.w + px) * 4; let best = "plain", bd = 1e9;
  for (const k in CLS) { const c = CLS[k], dd = (g.data[i] - c[0]) ** 2 + (g.data[i + 1] - c[1]) ** 2 + (g.data[i + 2] - c[2]) ** 2; if (dd < bd) { bd = dd; best = k; } }
  return best === "drain" ? "road" : best;
}
const onRoadCache = new Map();
function onRoad(it) {
  const key = `${it.x}|${it.y}|${it.rot}|${tilesRev}`, hit = onRoadCache.get(it.uid);
  if (hit && hit.key === key) return hit.v;
  const d = DEF[it.id]; let nRoad = 0, nHard = 0;
  const tiles = items.filter(t => DEF[t.id].kind === "tile").map(t => ({ t, b: aabb(t) }));
  const st = d.prop || d.wall ? 2 : 5;
  for (let u = -d.w / 2 + 1; u < d.w / 2; u += st) for (let v = -d.l / 2 + 1; v < d.l / 2; v += st) {
    const [rx, ry] = rot2(u, v, it.rot), wx = rx + it.x, wy = ry + it.y;
    for (const { t, b } of tiles) {
      if (wx < b[0] || wx > b[2] || wy < b[1] || wy > b[3]) continue;
      const td = DEF[t.id], [lx, ly] = rot2(wx - t.x, wy - t.y, -t.rot);
      const c = tileClass(td, lx + td.w / 2, ly + td.l / 2);
      if (c === "road") nRoad++; else if (c === "kerb" || c === "path") nHard++;
      break;
    }
  }
  // 2 = a building on the road surface (a fault, red); 1 = on the footpath or kerb, or a prop anywhere on the road (fine, yellow warning)
  const level = d.prop ? (nRoad + nHard >= 2 ? 1 : 0) : nRoad >= 2 ? 2 : nHard >= 2 ? 1 : 0;
  onRoadCache.set(it.uid, { key, v: level });
  return level;
}

// ---------------------------------------------------------------- analysis
function analyse(skip) {
  const tiles = items.filter(i => DEF[i.id].kind === "tile" && i !== skip);
  const E = tiles.map(tileEdges), joins = [], covered = new Map();
  for (let i = 0; i < tiles.length; i++) for (let j = i + 1; j < tiles.length; j++)
    for (const a of E[i]) for (const b of E[j]) {
      const c = compare(a, b); if (!c) continue;
      joins.push({ a, b, ...c });
      for (const e of [a, b]) { const l = covered.get(e) || []; l.push([c.lo, c.hi]); covered.set(e, l); }
    }
  const open = [];
  for (const es of E) for (const e of es) for (const v of e.iv) {
    if (v[2] !== "road") continue;
    const cov = covered.get(e) || [];
    if (!cov.some(([lo, hi]) => lo < v[1] - 1 && hi > v[0] + 1)) open.push({ e, v });
  }
  const over = new Set();
  for (let i = 0; i < tiles.length; i++) for (let j = i + 1; j < tiles.length; j++) {
    const A = aabb(tiles[i]), B = aabb(tiles[j]);
    if (Math.min(A[2], B[2]) - Math.max(A[0], B[0]) > 2 && Math.min(A[3], B[3]) - Math.max(A[1], B[1]) > 2) { over.add(tiles[i]); over.add(tiles[j]); }
  }
  const objs = items.filter(i => DEF[i.id].kind === "object");
  for (let i = 0; i < objs.length; i++) for (let j = i + 1; j < objs.length; j++)
    if (satOverlap(obbBody(objs[i]), obbBody(objs[j]))) { over.add(objs[i]); over.add(objs[j]); }
  const road = new Set(objs.filter(o => onRoad(o) === 2)), foot = new Set(objs.filter(o => onRoad(o) === 1));
  return { joins, open, over, road, foot, wj: wallJoints(objs) };
}
let A = analyse();

// ---------------------------------------------------------------- snapping
// WALLS: a panel's tongue slides into a post's (or gate frame's) groove.  d.m = tongue sides, d.f = groove sides (piece frame, wall run along +X),
// d.inset = how far the tongue sits inside the groove's face.  A dragged piece jumps to the nearest fitting joint and turns to fit.
function wallEnds(d, rot) {
  const out = [], add = (side, type, ok) => {
    const ax = side[1] === "X", sg = side[0] === "+" ? 1 : -1, [nx, ny] = rot2(ax ? sg : 0, ax ? 0 : sg, rot);
    out.push({ type, ok, nx, ny, half: (type === "F" && d.jhalf) || (ax ? d.w : d.l) / 2, inset: d.inset || 2.9 });   // a post's groove face is jhalf from its centre (the sprite box includes the cap overhang)
  };
  for (const s of d.m || []) add(s, "M", true);                                   // panels: a tongue at each end
  if (d.f) for (const s of ["+X", "-X", "+Y", "-Y"]) add(s, "F", d.f.includes(s));  // posts and gates: any face can be butted against, only some have the groove
  return out;
}
function isWall(o) { return DEF[o.id].wall && (DEF[o.id].m || DEF[o.id].f); }
// where the centre of piece A sits when its end a is joined to end b of piece B (a tongue goes `inset` into the groove's face)
function wallGap(a, b) { return a.half + b.half - (a.type === "F" ? a.inset : b.inset); }
function snapWall(it, wx, wy) {
  const d = DEF[it.id]; if (!d.m && !d.f) return null;
  const thr = Math.max(16, 30 / view.z), others = items.filter(o => o !== it && isWall(o));
  let best = null;
  for (const rot of [0, 90, 180, 270]) for (const a of wallEnds(d, rot)) for (const o of others) for (const b of wallEnds(DEF[o.id], o.rot)) {
    if (a.type === b.type || Math.abs(a.nx + b.nx) > .01 || Math.abs(a.ny + b.ny) > .01) continue;      // a tongue end against a post or gate face, facing each other
    const ok = a.type === "F" ? a.ok : b.ok, gap = wallGap(a, b), x = o.x + b.nx * gap, y = o.y + b.ny * gap;
    const raw = Math.hypot(x - wx, y - wy), score = raw + (rot === ((it.rot % 360) + 360) % 360 ? 0 : 6) + (ok ? 0 : 8);   // a fitting joint wins over a wrong side when both are in reach
    if (raw < thr && (!best || score < best.score)) best = { score, x, y, rot };
  }
  if (!best) return null;
  it.rot = best.rot; return [best.x, best.y];
}
// Block version of snapWall: one wall piece of a moving block, kept at its own rotation, against the walls that are NOT moving.
// Returns the shift {score, dx, dy} that would seat its end in the other piece's end, or null when nothing is in reach.
function wallSnapDelta(it, px, py, excl) {
  const d = DEF[it.id]; if (!isWall(it) || (!d.m && !d.f)) return null;
  const thr = Math.max(16, 30 / view.z); let best = null;
  for (const a of wallEnds(d, it.rot)) for (const o of items) {
    if (excl.has(o) || !isWall(o)) continue;
    for (const b of wallEnds(DEF[o.id], o.rot)) {
      if (a.type === b.type || Math.abs(a.nx + b.nx) > .01 || Math.abs(a.ny + b.ny) > .01) continue;
      const ok = a.type === "F" ? a.ok : b.ok, gap = wallGap(a, b), x = o.x + b.nx * gap, y = o.y + b.ny * gap, raw = Math.hypot(x - px, y - py), score = raw + (ok ? 0 : 8);
      if (raw < thr && (!best || score < best.score)) best = { score, dx: x - px, dy: y - py };
    }
  }
  return best;
}
// the wall joints of a list of pieces: where a tongue end sits in a post's or gate's face, and whether that face has the groove
function wallJoints(list) {
  const ws = list.filter(isWall), out = [];
  for (let i = 0; i < ws.length; i++) for (let j = 0; j < ws.length; j++) {
    if (i === j) continue;
    const A = ws[i], B = ws[j];
    for (const a of wallEnds(DEF[A.id], A.rot)) if (a.type === "M") for (const b of wallEnds(DEF[B.id], B.rot)) {
      if (b.type !== "F" || Math.abs(a.nx + b.nx) > .01 || Math.abs(a.ny + b.ny) > .01) continue;
      const gap = wallGap(a, b);
      if (Math.hypot(A.x - (B.x + b.nx * gap), A.y - (B.y + b.ny * gap)) < 1.2) out.push({ x: B.x + b.nx * b.half, y: B.y + b.ny * b.half, ok: b.ok, a: A, b: B });
    }
  }
  return out;
}
// footprint used for the overlap test: a panel's tongues are meant to sit inside the post, so only its body counts
function obbBody(it) {
  const d = DEF[it.id];
  if (d.jhalf) { const h = d.jhalf; return [[-h, -h], [h, -h], [h, h], [-h, h]].map(([x, y]) => { const [p, q] = rot2(x, y, it.rot); return [p + it.x, q + it.y]; }); }   // a post: its body, not the cap overhang
  if (!d.m) return obb(it);
  const hw = d.w / 2 - (d.inset || 2.9), hl = d.l / 2;
  return [[-hw, -hl], [hw, -hl], [hw, hl], [-hw, hl]].map(([x, y]) => { const [p, q] = rot2(x, y, it.rot); return [p + it.x, q + it.y]; });
}
function snapTile(it, wx, wy, alt, excl, strict) {               // excl: pieces that move with this one (never snapped to); strict: return null when nothing is near, instead of the 10 mm grid
  const base = { ...it, x: wx, y: wy };
  if (alt) return [wx, wy];
  const thr = Math.max(14, 28 / view.z), mine = tileEdges(base);
  let best = null;
  for (const o of items) {
    if (o === it || (excl && excl.has(o)) || DEF[o.id].kind !== "tile") continue;
    for (const b of tileEdges(o)) for (const a of mine) {
      if (a.axis !== b.axis || a.n !== -b.n) continue;
      const dp = b.fixed - a.fixed;
      for (const [da, pen] of [[b.lo - a.lo, 0], [b.hi - a.hi, 0], [((b.lo + b.hi) - (a.lo + a.hi)) / 2, 0], [0, 8]]) {
        const dx = a.axis === "x" ? da : dp, dy = a.axis === "x" ? dp : da, dist = Math.hypot(dx, dy);
        if (dist > thr) continue;
        const moved = { ...it, x: wx + dx, y: wy + dy };
        if (pen && !tileEdges(moved).some(m => compare(m, b))) continue;
        const good = tileEdges(moved).some(m => { const c = compare(m, b); return c && c.ok; });
        const score = dist + pen + (good ? 0 : 12);
        if (!best || score < best.score) best = { score, x: moved.x, y: moved.y };
      }
    }
  }
  return best ? [Math.round(best.x * 100) / 100, Math.round(best.y * 100) / 100] : strict ? null : [Math.round(wx / 10) * 10, Math.round(wy / 10) * 10];
}
// A strip with sockets on one face only (19.2 mm) is turned round when it is dropped with that face pointing away from the tile it touches.
function turnStrip(it) {
  const d = DEF[it.id]; if (!d || !d.sockets || d.sockets.length !== 1) return;
  const touches = side => [-.3, 0, .3].some(f => {
    const [dx, dy] = rot2(f * d.w, side * (d.l / 2 + 1), it.rot), x = it.x + dx, y = it.y + dy;
    return items.some(o => { if (o === it || DEF[o.id].kind !== "tile") return false; const b = aabb(o); return x > b[0] && x < b[2] && y > b[1] && y < b[3]; });
  });
  if (!touches(-1) && touches(1)) it.rot = (it.rot + 180) % 360;
}
const snapObj = (x, y, alt, g = 5) => alt ? [x, y] : [Math.round(x / g) * g, Math.round(y / g) * g];

// ---------------------------------------------------------------- drawing
const toS = (x, y) => [view.ox + x * view.z, view.oy - y * view.z];
const toW = (sx, sy) => [(sx - view.ox) / view.z, (view.oy - sy) / view.z];
const ARROW_FLIP = new Set(["obj_A08"]);   // models whose front door faces the other way: their arrow goes on the opposite side (picture and model unchanged)
function drawItem(c, it, a, extra) {
  const d = DEF[it.id]; c.save(); c.translate(it.x, it.y); c.rotate(rad(it.rot));
  c.save(); c.scale(1, -1);
  if (d.kind === "tile") {
    if (!IMG[d.id]) { c.fillStyle = "rgb(199,211,190)"; c.fillRect(-d.w / 2, -d.l / 2, d.w, d.l); }
    else c.drawImage(IMG[d.id], -d.w / 2, -d.l / 2, d.w, d.l);
    c.strokeStyle = a.over.has(it) ? "#e5384f" : "rgba(0,0,0,.35)"; c.lineWidth = (a.over.has(it) ? 3 : 1) / view.z; c.strokeRect(-d.w / 2, -d.l / 2, d.w, d.l);
  } else {
    const col = d.prop ? "#7fb069" : d.wall ? "#b79a78" : OBJ_COL[d.group] || "#999", bad = a.over.has(it) || a.road.has(it), warn = !bad && a.foot.has(it);
    c.globalAlpha = extra && extra.ghost ? .7 : .93; c.fillStyle = col; c.fillRect(-d.w / 2, -d.l / 2, d.w, d.l); c.globalAlpha = 1;
    c.strokeStyle = bad ? "#e5384f" : warn ? "#e0a800" : "rgba(0,0,0,.6)"; c.lineWidth = (bad || warn ? 3 : 1.5) / view.z; c.strokeRect(-d.w / 2, -d.l / 2, d.w, d.l);
    if (!d.wall) {
      c.fillStyle = "rgba(0,0,0,.55)"; const m = ARROW_FLIP.has(d.id) ? -1 : 1;                 // the arrow marks the side away from the front door
      c.beginPath(); c.moveTo(-8, -m * d.l / 2); c.lineTo(8, -m * d.l / 2); c.lineTo(0, -m * (d.l / 2 - 12)); c.fill();
    } else if (d.f) {                                                // wall pieces have no front; a post or gate shows where its GROOVES are (drawing frame is mirrored in y)
      c.fillStyle = "#1d1d22"; c.strokeStyle = "#fff"; c.lineWidth = 0.8 / view.z;
      for (const sd of d.f) {
        const ax = sd[1] === "X", sg = sd[0] === "+" ? 1 : -1, dp = Math.min(3.6, (ax ? d.w : d.l) * 0.3), wd = Math.min(6, (ax ? d.l : d.w) * 0.5);
        const x0 = ax ? (sg > 0 ? d.w / 2 - dp : -d.w / 2) : -wd / 2, y0 = ax ? -wd / 2 : (sg > 0 ? -d.l / 2 : d.l / 2 - dp);
        c.fillRect(x0, y0, ax ? dp : wd, ax ? wd : dp); c.strokeRect(x0, y0, ax ? dp : wd, ax ? wd : dp);
      }
    }
  }
  c.restore();
  if (d.kind === "object") {
    if (d.w * view.z < 20 || d.wall) { c.restore(); return; }                       // too small on screen to carry a label (wall pieces are thin: no label)                  // too small on screen to carry a label
    c.rotate(-rad(it.rot)); c.scale(1, -1);
    c.fillStyle = "#111"; c.textAlign = "center";
    const fits = (txt) => c.measureText(txt).width * view.z < d.w * view.z - 6 && c.measureText(txt).width * view.z < d.l * view.z * 3;   // only words that fit inside the box
    c.font = `600 ${Math.max(9, 11 / view.z * 1.15)}px system-ui`;
    const showNum = fits(d.num);
    if (showNum) c.fillText(d.num, 0, -2 / view.z);
    c.font = `${Math.max(8, 9.5 / view.z * 1.1)}px system-ui`;
    if (fits(d.label) && d.l * view.z > 26) c.fillText(d.label, 0, (showNum ? 11 : 3) / view.z);
  }
  c.restore();
}
function render(c, W, H, v, opt = {}) {
  const k = opt.dpr || 1; c.setTransform(1, 0, 0, 1, 0, 0); c.fillStyle = getComputedStyle(document.body).backgroundColor; if (opt.bg) c.fillStyle = opt.bg; c.fillRect(0, 0, W * k, H * k);
  c.setTransform(v.z * k, 0, 0, -v.z * k, v.ox * k, v.oy * k);
  if (!opt.plain) {
    const [x0, y0] = [(0 - v.ox) / v.z, (v.oy - H) / v.z], [x1, y1] = [(W - v.ox) / v.z, (v.oy) / v.z];
    c.lineWidth = 1 / v.z;
    for (let g = Math.floor(x0 / 80) * 80; g < x1; g += 80) { c.strokeStyle = g % 160 ? "rgba(128,128,140,.12)" : "rgba(128,128,140,.25)"; c.beginPath(); c.moveTo(g, y0); c.lineTo(g, y1); c.stroke(); }
    for (let g = Math.floor(y0 / 80) * 80; g < y1; g += 80) { c.strokeStyle = g % 160 ? "rgba(128,128,140,.12)" : "rgba(128,128,140,.25)"; c.beginPath(); c.moveTo(x0, g); c.lineTo(x1, g); c.stroke(); }
  }
  const gl = ghost ? (ghost.items || (ghost.item ? [ghost.item] : [])) : [];       // what is being dragged in: one piece, or a whole favourite
  const all = gl.length ? [...items, ...gl] : items;
  const ana = A;
  for (const it of all) if (DEF[it.id].kind === "tile") drawItem(c, it, ana, { ghost: gl.includes(it) });
  if (!opt.plain) {
    const showOk = $("#showJoins").checked;               // good joins are hidden by default now that the tiles are pictures
    for (const j of A.joins) {
      if (j.ok && !showOk) continue;
      c.strokeStyle = j.ok ? "#1a9d55" : "#e5384f"; c.lineWidth = (j.ok ? 3 : 5) / v.z; c.beginPath();
      if (j.a.axis === "x") { c.moveTo(j.lo, j.a.fixed); c.lineTo(j.hi, j.a.fixed); } else { c.moveTo(j.a.fixed, j.lo); c.lineTo(j.a.fixed, j.hi); }
      c.stroke();
    }
    c.strokeStyle = "#e69a00"; c.lineWidth = 4 / v.z; c.setLineDash([6 / v.z, 4 / v.z]);
    for (const { e, v: iv } of A.open) { c.beginPath(); if (e.axis === "x") { c.moveTo(iv[0], e.fixed); c.lineTo(iv[1], e.fixed); } else { c.moveTo(e.fixed, iv[0]); c.lineTo(e.fixed, iv[1]); } c.stroke(); }
    c.setLineDash([]);
  }
  for (const it of all) if (DEF[it.id].kind === "object") drawItem(c, it, A, { ghost: gl.includes(it) });
  if (!opt.plain) for (const j of (ghost && ghost.item && DEF[ghost.item.id].wall ? wallJoints([...items, ghost.item]) : A.wj)) {      // wall joints: green = groove faces the tongue, red = wrong side
    const r = Math.max(3.2, 6 / v.z); c.beginPath(); c.arc(j.x, j.y, r, 0, 7); c.fillStyle = j.ok ? "#1a9d55" : "#e5384f"; c.fill(); c.lineWidth = 1.5 / v.z; c.strokeStyle = "#fff"; c.stroke();
    if (!j.ok) { c.beginPath(); c.moveTo(j.x - r * .5, j.y - r * .5); c.lineTo(j.x + r * .5, j.y + r * .5); c.moveTo(j.x - r * .5, j.y + r * .5); c.lineTo(j.x + r * .5, j.y - r * .5); c.stroke(); }
  }
  if (!opt.plain) for (const s of selected()) {
    const d = DEF[s.id]; c.save(); c.translate(s.x, s.y); c.rotate(rad(s.rot)); c.strokeStyle = "#6c4cff"; c.lineWidth = 3 / v.z; c.setLineDash([8 / v.z, 5 / v.z]);
    c.strokeRect(-d.w / 2 - 3, -d.l / 2 - 3, d.w + 6, d.l + 6); c.restore();
  }
  if (!opt.plain && boxSel) {
    c.save(); c.setLineDash([6 / v.z, 4 / v.z]); c.lineWidth = 1.5 / v.z; c.strokeStyle = "#6c4cff"; c.fillStyle = "rgba(108,76,255,.10)";
    c.fillRect(boxSel.x0, boxSel.y0, boxSel.x1 - boxSel.x0, boxSel.y1 - boxSel.y0); c.strokeRect(boxSel.x0, boxSel.y0, boxSel.x1 - boxSel.x0, boxSel.y1 - boxSel.y0); c.restore();
  }
}
const groupItems = () => group.filter(i => items.includes(i));                  // shift+click / shift+drag: several items selected at once (stale entries after undo drop out)
// Grouping: an item (building, prop, wall piece) whose centre lies on a tile rides with that tile when the tile is moved, turned or copied.
// Switch it off with the "Move objects with their tile" box. Riders are found when the move starts.
const rideOn = () => { const c = $("#rideOn"); return !c || c.checked; };
function ridersOf(list) {
  if (!rideOn()) return [];
  const tl = list.filter(i => DEF[i.id].kind === "tile"), out = [];
  if (!tl.length) return out;
  for (const o of items) {
    if (list.includes(o) || DEF[o.id].kind === "tile") continue;
    if (tl.some(t => { const d = DEF[t.id], [lx, ly] = rot2(o.x - t.x, o.y - t.y, -t.rot); return Math.abs(lx) <= d.w / 2 && Math.abs(ly) <= d.l / 2; })) out.push(o);
  }
  return out;
}
// Layer locking: a locked layer cannot be clicked, dragged or box-selected, so props and buildings can be placed over road tiles without moving the ground.
const layerOf = d => d.kind === "tile" ? "tile" : d.prop ? "prop" : d.wall ? "wall" : "building";
const isLocked = it => { const c = $("#lock_" + layerOf(DEF[it.id])); return !!(c && c.checked); };
function lockChanged() {
  $("#lockTog").classList.toggle("on", ["tile", "building", "wall", "prop"].some(k => $("#lock_" + k).checked));
  try { localStorage.setItem("mb_lock", JSON.stringify(["tile", "building", "wall", "prop"].filter(k => $("#lock_" + k).checked))); } catch (e) {}
  if (sel && isLocked(sel)) sel = null; group = group.filter(i => !isLocked(i)); updateUI(); draw();
}
const withRiders = list => [...list, ...ridersOf(list)];
const selected = () => { const g = groupItems(); return g.length > 1 ? g : sel ? [sel] : []; };
// Saved groups: pieces sharing a gid are one unit. Clicking any member selects them all, so they move, turn (with the map), copy and delete together.
// Group / Ungroup are on the toolbar (after Redo), the right-click menu and Ctrl+G / Ctrl+Shift+G.
const grpOf = it => it.gid ? items.filter(i => i.gid === it.gid && !isLocked(i)) : [it];
function tidyGroups() {                                           // a group of one piece is no group: drop its gid
  const n = {}; for (const i of items) if (i.gid) n[i.gid] = (n[i.gid] || 0) + 1;
  for (const i of items) if (i.gid && n[i.gid] < 2) delete i.gid;
}
const canGroup = () => { const s = selected(); return s.length > 1 && !s.every(i => i.gid && i.gid === s[0].gid); };
const canUngroup = () => selected().some(i => i.gid);
function groupSel() { if (!canGroup()) return; const s = selected(), id = gidN++; for (const i of s) i.gid = id; tidyGroups(); group = s.slice(); commit(); }
function ungroupSel() { if (!canUngroup()) return; const s = selected(); for (const i of s) delete i.gid; group = s.length > 1 ? s.slice() : []; commit(); }
function draw() { render(ctx, cv.width / devicePixelRatio, cv.height / devicePixelRatio, view, { dpr: devicePixelRatio }); }
function resize() {
  const r = cv.getBoundingClientRect(); cv.width = r.width * devicePixelRatio; cv.height = r.height * devicePixelRatio;
  draw();
}
addEventListener("resize", resize);

function fit(W, H, v) {
  const r = cv.getBoundingClientRect(); W = W || r.width; H = H || r.height;
  if (!items.length) { view = { ox: W / 2 - 320, oy: H / 2 + 200, z: 1.2 }; return view; }
  const bs = items.map(aabb), x0 = Math.min(...bs.map(b => b[0])), y0 = Math.min(...bs.map(b => b[1])), x1 = Math.max(...bs.map(b => b[2])), y1 = Math.max(...bs.map(b => b[3]));
  const z = Math.min((W - 80) / (x1 - x0), (H - 80) / (y1 - y0), 3);
  const nv = { z, ox: W / 2 - (x0 + x1) / 2 * z, oy: H / 2 + (y0 + y1) / 2 * z };
  if (!v) { view = nv; draw(); }
  return nv;
}

// ---------------------------------------------------------------- state
// a snapshot carries the print scale too: a scale change drops that scale's edge strips, so Undo has to bring back both
function snapshot() { return JSON.stringify({ sc: scaleId, items: items.map(({ uid, id, x, y, rot, gid }) => ({ uid, id, x, y, rot, gid })) }); }
function commit() {
  undoS.push(lastSnap); redoS = []; lastSnap = snapshot(); changed();
}
let lastSnap = "[]";
function changed() {
  tilesRev++; A = analyse(); dirty = true; updateUI(); draw();
  try { localStorage.setItem("mb_draft", JSON.stringify({ ...serialise(), filePath, dirty })); } catch (e) {}
  fileLabel();
}
function restore(s) { const o = JSON.parse(s); items = Array.isArray(o) ? o : o.items; if (o.sc && o.sc !== scaleId) setScale(o.sc, true); sel = null; group = []; lastSnap = s; changed(); }
$("#bUndo").onclick = () => { if (undoS.length) { redoS.push(lastSnap); restore(undoS.pop()); } };
$("#bRedo").onclick = () => { if (redoS.length) { undoS.push(lastSnap); restore(redoS.pop()); } };
$("#bFit").onclick = () => fit();
// Turn the whole map 90 degrees about the middle of what is on it. Every position and every item's rotation moves together,
// so joins are untouched; the centre is rounded to the 10 mm grid so everything stays on it.
function rotateMap(dir) {
  if (!items.length) return;
  const bs = items.map(aabb), cx = Math.round((Math.min(...bs.map(b => b[0])) + Math.max(...bs.map(b => b[2]))) / 20) * 10,
    cy = Math.round((Math.min(...bs.map(b => b[1])) + Math.max(...bs.map(b => b[3]))) / 20) * 10;
  for (const it of items) {
    const dx = it.x - cx, dy = it.y - cy;
    it.x = Math.round((cx - dir * dy) * 100) / 100; it.y = Math.round((cy + dir * dx) * 100) / 100;
    it.rot = ((it.rot + dir * 90) % 360 + 360) % 360;
  }
  commit(); fit();
}
$("#bRotL").onclick = () => rotateMap(1);
$("#bRotR").onclick = () => rotateMap(-1);
$("#bNew").onclick = () => { if (!dirty || !items.length || confirm("Discard the unsaved changes and start a new map?")) { ["tile", "building", "wall", "prop"].forEach(k => $("#lock_" + k).checked = false); lockChanged(); items = []; sel = null; undoS = []; redoS = []; lastSnap = snapshot(); $("#edgeMsg").hidden = true; filePath = null; renderCfg = {}; $("#name").value = "Untitled layout"; $("#notes").value = ""; changed(); dirty = false; fileLabel(); fit(); } };

function serialise() {
  return { name: $("#name").value, notes: $("#notes").value, unit: "mm at 1:56, y up, x,y = footprint centre, rot = degrees CCW", view,
    render: renderCfg, scale: scaleId,
    items: items.map(i => { const d = DEF[i.id]; return { uid: i.uid, id: i.id, kind: d.kind, ...(d.kind === "tile" ? { sku: d.sku } : { num: d.num, label: d.label }), x: i.x, y: i.y, rot: i.rot, ...(i.gid ? { gid: i.gid } : {}), w: d.w, l: d.l }; }) };
}
function load(o, path) {
  const LG = (LIB && LIB.legacy) || {};
  items = (o.items || []).map(i => ({ ...i, id: LG[i.id] || i.id })).filter(i => DEF[i.id]).map(i => ({ uid: i.uid || uidN++, id: i.id, x: i.x, y: i.y, rot: i.rot, ...(i.gid ? { gid: i.gid } : {}) }));
  gidN = Math.max(gidN, ...items.map(i => (i.gid || 0) + 1)); tidyGroups();
  const lost = (o.items || []).length - items.length;
  uidN = Math.max(uidN, ...items.map(i => i.uid + 1), 1); sel = null; undoS = []; redoS = [];
  filePath = path || null; renderCfg = o.render || {}; setScale(o.scale || "28", true); lastSnap = snapshot(); $("#edgeMsg").hidden = true;
  $("#name").value = o.name || "Untitled layout"; $("#notes").value = o.notes || ""; changed(); dirty = false; fileLabel(); updateUI(); fit();
  if (lost) flash(lost + " item(s) skipped: no longer in the library");
}
function fileLabel() {
  const l = $("#fileLbl"); l.textContent = filePath ? filePath.split("\\").pop() : "not saved yet"; l.title = filePath || "Not saved yet: Save will ask where";
}
function thumb(w = 640) {
  const c = document.createElement("canvas"); const h = Math.round(w * .625); c.width = w; c.height = h;
  const v = fit(w, h, true); render(c.getContext("2d"), w, h, v, { plain: true, bg: "#f2f3f7" }); return c.toDataURL("image/png");
}
const post = (u, b) => fetch(u, { method: "POST", body: JSON.stringify(b) }).then(r => r.json());
async function writeTo(path) {
  const r = await post("/api/save", { path, data: serialise(), thumb: thumb() });
  filePath = r.path; dirty = false; fileLabel();
  try { localStorage.setItem("mb_draft", JSON.stringify({ ...serialise(), filePath, dirty })); } catch (e) {}
  updateUI(); return r.path;
}
async function saveAs() {
  if (WEB) return webSave(true);
  const stem = ($("#name").value.trim() || "Untitled layout").replace(/[\\/:*?"<>|]/g, "_");
  const r = await post("/api/pick", { kind: "save", file: stem + ".json" });
  if (!r.path) return false;
  $("#name").value = r.path.split("\\").pop().replace(/\.json$/i, "");
  await writeTo(r.path); flash("Saved " + r.path); return true;
}
async function save(quiet) {
  if (WEB) return webSave(false, quiet);
  if (!filePath) return saveAs();               // the first save asks where
  await writeTo(filePath); if (!quiet) flash("Saved"); return true;
}
function flash(t) { const s = $("#status"); s.textContent = t; setTimeout(updateUI, 1800); }
$("#bSave").onclick = () => save();
$("#bSaveAs").onclick = () => saveAs();
$("#bPng").onclick = () => {
  const a = document.createElement("a"); const c = document.createElement("canvas"); c.width = 2400; c.height = 1500;
  render(c.getContext("2d"), 2400, 1500, fit(2400, 1500, true), { plain: true, bg: "#f2f3f7" }); a.href = c.toDataURL("image/png"); a.download = ($("#name").value || "layout") + ".png"; a.click();
};
async function openList() {
  if (WEB) return webOpenList();
  const R = await (await fetch("/api/recent")).json();
  $("#saved").innerHTML = `<p><button id="bBrowse">Browse for a layout…</button></p>` + (R.recent.length ? R.recent.map(l => `<div class="row"><img src="${l.thumb ? "/api/thumb?path=" + encodeURIComponent(l.path) + "&t=" + Date.now() : ""}"><div class="n"><b>${l.name}</b><br><span class="mut">${l.items} items · ${l.saved}<br>${l.path}</span></div><button data-o="${l.path}">Open</button><button data-f="${l.path}" title="Remove from this list (the file stays)">✕</button></div>`).join("") : "<p class=mut>No recent layouts.</p>");
}
async function openPath(p) {
  if (dirty && items.length && !confirm("Discard the unsaved changes?")) return;
  if (WEB) return webOpenPath(p);
  const d = await (await fetch("/api/open?path=" + encodeURIComponent(p))).json();
  if (d.error) return alert(d.error);
  load(d, p); $("#dOpen").close();
}
$("#bOpen").onclick = async () => { await openList(); $("#dOpen").showModal(); };
$("#saved").onclick = async e => {
  if (WEB) return webSavedClick(e);
  if (e.target.id === "bBrowse") { const r = await post("/api/pick", { kind: "open" }); if (r.path) openPath(r.path); }
  if (e.target.dataset.o) openPath(e.target.dataset.o);
  if (e.target.dataset.f) { await post("/api/forget", { path: e.target.dataset.f }); openList(); }
};

// ---------------------------------------------------------------- web build: save to / open from the user's own computer
// Chrome and Edge can pick a file and save back into it; other browsers download a .json and open one with a file chooser.
// The last 8 maps are also kept in this browser (a list for quick re-opening), and Showcase ships with the site.
let webHandle = null;
const JSON_TYPES = [{ description: "Map Builder layout", accept: { "application/json": [".json"] } }];
const webStem = () => ($("#name").value.trim() || "Untitled layout").replace(/[\\/:*?"<>|]/g, "_");
function webDownload(name, text, type) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: type || "application/json" })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const webRecents = () => { try { return JSON.parse(localStorage.getItem("mb_recent") || "[]"); } catch (e) { return []; } };
function webRemember(data, name) {
  let r = webRecents().filter(x => x.name !== name);
  r.unshift({ id: "r" + Date.now(), name, items: data.items.length, saved: new Date().toLocaleString(), thumb: thumb(240), data });
  while (r.length) { try { localStorage.setItem("mb_recent", JSON.stringify(r.slice(0, 8))); return; } catch (e) { r.pop(); } }
}
async function webSave(ask, quiet) {
  const data = serialise(), text = JSON.stringify(data, null, 1);
  let name = webStem() + ".json";
  if (window.showSaveFilePicker) {
    try {
      if (ask || !webHandle) webHandle = await showSaveFilePicker({ suggestedName: name, types: JSON_TYPES });
      const w = await webHandle.createWritable(); await w.write(text); await w.close(); name = webHandle.name;
    } catch (e) { if (e && e.name === "AbortError") return false; webHandle = null; webDownload(name, text); }
  } else webDownload(name, text);
  filePath = name; $("#name").value = name.replace(/\.json$/i, ""); dirty = false; fileLabel();
  try { localStorage.setItem("mb_draft", JSON.stringify({ ...serialise(), filePath, dirty })); } catch (e) {}
  webRemember(serialise(), name); updateUI();
  if (!quiet) flash(window.showSaveFilePicker && webHandle ? "Saved " + name : "Downloaded " + name + " (keep it to open the map again)");
  return true;
}
function webOpenList() {
  const rec = webRecents();
  $("#saved").innerHTML = `<p><button id="bBrowse">Open a file from this computer…</button></p>` +
    `<div class="row"><div class="n"><b>Showcase</b><br><span class="mut">Example map, ready to look at</span></div><button data-o="ex:Showcase">Open</button></div>` +
    (rec.length ? rec.map(l => `<div class="row"><img src="${l.thumb || ""}"><div class="n"><b>${l.name}</b><br><span class="mut">${l.items} items · ${l.saved}<br>kept in this browser</span></div><button data-o="mb:${l.id}">Open</button><button data-f="${l.id}" title="Remove from this list (your file stays)">✕</button></div>`).join("") : "<p class=mut>Maps you save appear here.</p>");
}
async function webOpenPath(p) {
  let d, name;
  if (p.startsWith("ex:")) { name = p.slice(3) + ".json"; d = await (await fetch("examples/" + name)).json(); webHandle = null; }
  else { const r = webRecents().find(x => "mb:" + x.id === p); if (!r) return; d = r.data; name = r.name; webHandle = null; }
  load(d, name); $("#dOpen").close();
}
async function webSavedClick(e) {
  if (e.target.id === "bBrowse") {
    if (dirty && items.length && !confirm("Discard the unsaved changes?")) return;
    let text, name;
    if (window.showOpenFilePicker) {
      try { const [h] = await showOpenFilePicker({ types: JSON_TYPES }); const f = await h.getFile(); text = await f.text(); name = f.name; webHandle = h; } catch (x) { return; }
    } else {
      const f = await new Promise(res => { const i = document.createElement("input"); i.type = "file"; i.accept = ".json,application/json"; i.onchange = () => res(i.files[0]); i.click(); });
      if (!f) return; text = await f.text(); name = f.name; webHandle = null;
    }
    try { load(JSON.parse(text), name); $("#dOpen").close(); } catch (x) { alert("That file is not a Map Builder layout."); }
  }
  if (e.target.dataset.o) openPath(e.target.dataset.o);
  if (e.target.dataset.f) { localStorage.setItem("mb_recent", JSON.stringify(webRecents().filter(x => x.id !== e.target.dataset.f))); webOpenList(); }
}

// ---------------------------------------------------------------- render
const RATIO = () => $("#rRatio").value === "custom" ? [Math.max(1, +$("#rA").value || 1), Math.max(1, +$("#rB").value || 1)] : $("#rRatio").value.split(":").map(Number);
function renderSize() {
  const [a, b] = RATIO(), L = +$("#rLong").value, ev = n => Math.max(2, Math.round(n / 2) * 2);
  return a >= b ? [ev(L), ev(L * b / a)] : [ev(L * a / b), ev(L)];
}
function sizeLabel() { const [w, h] = renderSize(); $("#rSize").textContent = `${w} × ${h} px`; $("#rCust").hidden = $("#rRatio").value !== "custom"; }
["#rRatio", "#rLong", "#rA", "#rB"].forEach(q => { $(q).oninput = sizeLabel; });
const stemOf = () => (filePath ? filePath.split("\\").pop().replace(/\.json$/i, "") : "layout");
function defaultFile() { return `${stemOf()}_${$("#rStyle").value}_${$("#rCam").value}`; }
$("#rStyle").onchange = $("#rCam").onchange = () => { if (!$("#rFile").dataset.edited) $("#rFile").value = defaultFile(); };
$("#rFile").oninput = () => { $("#rFile").dataset.edited = "1"; };
$("#bRender").onclick = async () => {
  if (!items.length) return alert("The map is empty.");
  if (!filePath || dirty) { if (!(await save(true))) return; }      // the render builds from the saved file
  const R = await (await fetch("/api/recent")).json(), c = renderCfg || {};
  $("#rCam").value = c.camera || "diamond"; $("#rTurn").value = c.turn || "0"; $("#rStyle").value = c.style || "painted";
  $("#rRatio").value = c.ratio || "16:9"; $("#rLong").value = c.long || "1920"; $("#rA").value = c.a || 16; $("#rB").value = c.b || 9;
  $("#rQ").value = c.samples || "256"; $("#rDir").value = c.folder || R.render_dir;
  $("#rFile").dataset.edited = ""; $("#rFile").value = defaultFile(); sizeLabel();
  $("#dRender").showModal();
};
$("#rBrowse").onclick = async () => { const r = await post("/api/pick", { kind: "folder", dir: $("#rDir").value, title: "Save renders to" }); if (r.path) $("#rDir").value = r.path; };
$("#rGo").onclick = async e => {
  const [w, h] = renderSize();
  renderCfg = { camera: $("#rCam").value, turn: $("#rTurn").value, style: $("#rStyle").value, ratio: $("#rRatio").value, long: $("#rLong").value, a: $("#rA").value, b: $("#rB").value, samples: $("#rQ").value, folder: $("#rDir").value.trim() };
  await writeTo(filePath);                                           // keeps the chosen settings with the layout
  const r = await post("/api/render", { layout: filePath, settings: { ...renderCfg, width: w, height: h, samples: +renderCfg.samples, filename: $("#rFile").value.trim() || defaultFile() } });
  if (r.error) return alert(r.error);
  try { localStorage.setItem("mb_job", r.id); } catch (e) {}
  watchJob(r.id);
};
const mmss = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
function watchJob(id) {
  const box = $("#job"); box.hidden = false;
  const STG = { build: "1 Build scene", paint: "2 Paint roads", render: "3 Render" };
  const timer = setInterval(async () => {
    let j; try { j = await (await fetch("/api/job?id=" + id)).json(); } catch (e) { return; }
    if (j.error) { clearInterval(timer); box.hidden = true; try { localStorage.removeItem("mb_job"); } catch (e) {} return; }
    $("#jTitle").textContent = j.state === "running" ? (j.layout ? "Rendering" : "Rendering tile pictures") : j.state === "done" ? "Render finished" : j.state === "cancelled" ? "Render cancelled" : "Render failed";
    $("#jBar").style.width = j.pct + "%"; $("#jBar").style.background = j.state === "error" ? "var(--bad)" : "";
    $("#jText").innerHTML = `${Object.entries(STG).map(([k, v]) => k === j.stage && j.state === "running" ? `<b>${v}</b>` : v).join(" · ")}<br>${j.text} · ${Math.round(j.pct)}% · ${mmss(j.elapsed)}` +
      (j.state === "error" ? `<br><span class="bad">${j.log.slice(-3).join("<br>")}</span>` : j.state === "done" ? `<br>${j.output}` : "");
    const btn = [];
    if (j.state === "running") btn.push(`<button data-c="cancel">Cancel</button>`);
    else { if (j.state === "done") btn.push(`<button class="primary" data-c="img">Open image</button><button data-c="dir">Show in folder</button>`); btn.push(`<button data-c="close">Close</button>`); clearInterval(timer); try { localStorage.removeItem("mb_job"); } catch (e) {} if (j.state === "done" && !j.output) { await loadLib(); buildPalette(); draw(); } }
    $("#jBtns").innerHTML = btn.join("");
    $("#jBtns").onclick = ev => {
      const c = ev.target.dataset.c;
      if (c === "cancel") post("/api/cancel", { id });
      if (c === "img") post("/api/reveal", { path: j.output });
      if (c === "dir") post("/api/reveal", { path: j.output, select: true });
      if (c === "close") box.hidden = true;
    };
  }, 800);
}

// ---------------------------------------------------------------- library refresh
$("#bRefresh").onclick = () => { $("#rfOut").textContent = ""; $("#rfGo").disabled = false; $("#dRefresh").showModal(); };
$("#rfGo").onclick = async e => {
  e.preventDefault(); $("#rfGo").disabled = true; $("#rfOut").textContent = "Reading the atlas and catalogue…";
  const r = await post("/api/refresh", { atlas: $("#rfAtlas").checked, pictures: $("#rfPics").checked });
  if (r.error) { $("#rfOut").innerHTML = `<span class="bad">${r.error}</span><br>${(r.log || "").slice(-600)}`; $("#rfGo").disabled = false; return; }
  await loadLib();
  const gone = items.filter(i => !DEF[i.id]); items = items.filter(i => DEF[i.id]); sel = null; changed(); buildPalette();
  const S = r.summary, li = (t, a) => a && a.length ? `<br><b>${t}:</b> ${a.join(", ")}` : "";
  $("#rfOut").innerHTML = `${S.tiles} tiles and ${S.objects} buildings in the library.` + li("New", S.added) + li("Changed size", S.changed) + li("No longer in the catalogue", S.removed) +
    (gone.length ? `<br><span class="bad">${gone.length} item(s) on the map were removed because they left the catalogue.</span>` : "") +
    (S.added.length + S.removed.length + S.changed.length === 0 ? "<br>Nothing new." : "") + (S.warnings.length ? `<br><span class="warn"><b>Needs attention:</b><br>${S.warnings.join("<br>")}</span>` : "");
  if (r.picture_job) { try { localStorage.setItem("mb_job", r.picture_job); } catch (e) {} watchJob(r.picture_job); }
  $("#rfGo").disabled = false;
};

// ---------------------------------------------------------------- UI
// map size: the assembled model at 28 mm scale, shown in mm, cm, inches and feet (all items count, so an overhanging prop is included)
function mapSize() {
  if (!items.length) return null;
  const bs = items.map(aabb);
  return [Math.max(...bs.map(b => b[2])) - Math.min(...bs.map(b => b[0])), Math.max(...bs.map(b => b[3])) - Math.min(...bs.map(b => b[1]))];
}
function sizeHtml() {
  const m0 = mapSize(); if (!m0) return `<div class="sz empty">Nothing on the map yet.</div>`;
  const m = m0.map(v => v * SK());
  const f = (v, u) => v.toFixed(u.d).replace(/\.0+$/, "");
  const U = [{ n: "mm", k: 1, d: 0 }, { n: "cm", k: 0.1, d: 1 }, { n: "inches", k: 1 / 25.4, d: 1 }, { n: "feet", k: 1 / 304.8, d: 2 }];
  return U.map(u => `<div class="sz"><b>${f(m[0] * u.k, u)} × ${f(m[1] * u.k, u)}</b><span>${u.n}</span></div>`).join("") + `<div class="szcap">${SCALES[scaleId].name} scale · a long tile edge is ${SCALES[scaleId].tile} mm</div>`;
}
function updateUI() {
  { const b = $("#bLevel"), t = lvlTargets(); b.hidden = !t.length; if (t.length) { const up = t.some(i => !isLevelled(i)), some = selected().some(i => lvlTwin(i.id)); b.textContent = (up ? "Level " : "Unlevel ") + (some ? "selected edges" : "edges"); b.title = (up ? "Swap " : "Swap back ") + (some ? "the selected plain edge strips and corners" : "all plain edge strips and corners") + (up ? " to the levelled versions" : " to the standard versions") + ". Road strips have no levelled version."; } }
  { const mb = $("#bSelMir"); mb.hidden = !(sel && groupItems().length <= 1 && TWIN[sel.id]); }
  { const g = $("#bGroup"), u = $("#bUngroup"); if (g) { g.disabled = !canGroup(); u.disabled = !canUngroup(); const none = !selected().length; $("#bFav").disabled = none; for (const id of ["bSelRot", "bSelDup", "bSelDel"]) $("#" + id).disabled = none; } }
  // ONE SCALE PER MAP: the scale can be changed at any time, but it always changes the WHOLE map (every size is multiplied by the same ratio),
  // so pieces of 15, 28 and 32 mm are never mixed.
  { const sel = $("#scaleSel"); sel.disabled = false;
    sel.parentElement.title = items.length ? "Change the print scale of the whole map: every piece changes size together, so scales are never mixed." : "Choose the print scale."; }
  $("#sizeBox").innerHTML = sizeHtml();
  const tiles = items.filter(i => DEF[i.id].kind === "tile"), objs = items.filter(i => DEF[i.id].kind === "object");
  const ok = A.joins.filter(j => j.ok).length, bad = A.joins.length - ok;
  const st = {}; items.forEach(i => { const d = DEF[i.id]; if (d.set === "stretch") st[d.group] = (st[d.group] || 0) + 1; });
  $("#stats").innerHTML = `${tiles.length} tiles · ${objs.filter(o => !DEF[o.id].prop && !DEF[o.id].wall).length} buildings · ${objs.filter(o => DEF[o.id].wall).length} wall pieces · ${objs.filter(o => DEF[o.id].prop).length} props<br><span class="ok">${ok} joins OK</span> · <span class="${bad ? "bad" : "mut"}">${bad} mismatched</span><br><span class="${A.open.length ? "warn" : "mut"}">${A.open.length} open road ends</span><br>` +
    (A.over.size ? `<span class="bad">${A.over.size} overlapping</span><br>` : "") + (A.road.size ? `<span class="bad">${A.road.size} building(s) on the road</span><br>` : "") +
    (A.foot.size ? `<span class="warn">${A.foot.size} item(s) on the footpath or road (allowed)</span><br>` : "") +
    (A.wj.filter(j => j.ok).length ? `<span class="ok">${A.wj.filter(j => j.ok).length} wall joint(s) fit</span><br>` : "") + (A.wj.filter(j => !j.ok).length ? `<span class="bad">${A.wj.filter(j => !j.ok).length} wall joint(s) on the wrong side: the groove is not facing the tongue</span><br>` : "") +
    "";
  $("#status").innerHTML = `${bad ? `<span class="bad">${bad} mismatch</span> · ` : ""}${A.open.length ? `<span class="warn">${A.open.length} open</span> · ` : ""}<span class="ok">${ok} joined</span>${dirty ? " · unsaved" : ""}`;
  const b = $("#inspBody");
  if (groupItems().length > 1) { const gs = groupItems(); b.className = "mut"; b.textContent = gs.length + (gs.every(i => i.gid && i.gid === gs[0].gid) ? " items, grouped (Ungroup splits them). " : " items selected (Group, Ctrl+G, keeps them together). ") + "Drag one to move them all, arrow keys nudge them (Shift = bigger steps), Ctrl+D copies them, Delete removes them. Click empty space to let go."; return; }
  if (!sel) { b.className = "mut"; b.textContent = "Nothing selected"; return; }
  const d = DEF[sel.id]; b.className = "";
  const warn = [A.over.has(sel) && "overlaps another item", A.road.has(sel) && "a building stands on the road"].filter(Boolean);
  const note = A.foot.has(sel) ? (d.prop ? "stands on the footpath or road" : "stands on the footpath") : "";
  b.innerHTML = `<b>${d.num ? d.num + " · " : ""}${d.label}</b><div class="mut">${d.sku || d.folder} · ${sz(d.w)} × ${sz(d.l)} mm</div>
   <label>x <input type="number" id="ix" value="${Math.round(sel.x * 10) / 10}"></label><label>y <input type="number" id="iy" value="${Math.round(sel.y * 10) / 10}"></label>
   <label>rotation <input type="number" id="ir" step="${d.kind === "tile" ? 90 : 5}" value="${sel.rot}"></label>
   ${d.group === "Parking" ? fitHtml(sel) : ""}
   ${warn.length ? `<p class="bad">⚠ ${warn.join(", ")}</p>` : ""}${note ? `<p class="warn">⚠ ${note} (allowed)</p>` : ""}`;
  const set = () => { sel.x = +$("#ix").value; sel.y = +$("#iy").value; sel.rot = ((+$("#ir").value % 360) + 360) % 360; if (d.kind === "tile") sel.rot = Math.round(sel.rot / 90) * 90 % 360; commit(); };
  ["#ix", "#iy", "#ir"].forEach(s => $(s).onchange = set);
}
// Mirror twins: tiles that are exact left/right images of each other (same size, edges reversed; checked in the browser). The button swaps one for the other.
// The offset tees (offteeR/L, offolteeR/L) are NOT mirror images (different road widths and ends), so they are left out.
const TWIN = {};
for (const [a, b] of [["shiftL", "shiftR"], ["diagR", "diagL"], ["mergeAL", "mergeAR"], ["mergeBL", "mergeBR"], ["olteeR", "olteeL"], ["olshiftL", "olshiftR"],
  ["offdead", "offdeadR"], ["oloffdead", "oloffdeadR"], ["ltransR", "ltransL"], ["oldiagR", "oldiagL"],
  ["parking", "parkingR"], ["parking_ext_entry", "parking_ext_entryR"], ["parking_ext_mid", "parking_ext_midR"], ["parking_ext_end", "parking_ext_endR"],
  ["parking_side_entry", "parking_side_entryR"], ["parking_side_mid", "parking_side_midR"], ["parking_side_end", "parking_side_endR"]]) { TWIN[a] = b; TWIN[b] = a; }
function mirrorSel() {
  if (!sel || !TWIN[sel.id] || !DEF[TWIN[sel.id]]) return;
  sel.id = TWIN[sel.id]; tilesRev++; commit();
}
function turnWithRiders(t, deg) { for (const o of ridersOf([t])) { const [nx, ny] = rot2(o.x - t.x, o.y - t.y, deg); o.x = Math.round((t.x + nx) * 10) / 10; o.y = Math.round((t.y + ny) * 10) / 10; o.rot = (o.rot + deg + 360) % 360; } }
function fitHtml(it) {
  const fl = fitList(it); if (!fl.length) return "";
  return "<h3>Tiles that fit this lot</h3>" + fl.map((f, i) => {
    const by = {}; for (const t of f.tiles) (by[t.group] = by[t.group] || []).push(t.label.replace(/ \((?:left|right)\)$/, ""));
    const names = Object.entries(by).map(([g, l]) => `<b>${g}</b>: ${[...new Set(l)].join(", ")}`).join("<br>");
    return `<details${fl.length === 1 ? " open" : ""}><summary>${fl.length > 1 ? "Road face " + (i + 1) + " (" + f.road.join(" + ") + " mm of road)" : "Road face (" + f.road.join(" + ") + " mm of road)"}: ${f.tiles.length} tiles</summary><div class="mut" style="font-size:11px;line-height:1.5">${names || "none in the library"}</div></details>`;
  }).join("");
}
function rotSel(deg) {
  const g = selected(); if (!g.length) return;
  if (g.length > 1) {                                              // several selected: turn the block about its middle (10 mm grid), every piece and what stands on it
    const xs = g.map(i => i.x), ys = g.map(i => i.y), cx = Math.round((Math.min(...xs) + Math.max(...xs)) / 20) * 10, cy = Math.round((Math.min(...ys) + Math.max(...ys)) / 20) * 10;
    for (const o of withRiders(g)) { const [nx, ny] = rot2(o.x - cx, o.y - cy, deg); o.x = Math.round((cx + nx) * 10) / 10; o.y = Math.round((cy + ny) * 10) / 10; o.rot = (o.rot + deg + 360) % 360; }
    commit(); return;
  }
  if (!sel) return; if (DEF[sel.id].kind === "tile") turnWithRiders(sel, deg); sel.rot = (sel.rot + deg + 360) % 360; commit();
}
function del() { const g = selected(); if (!g.length) return; items = items.filter(i => !g.includes(i)); tidyGroups(); sel = null; group = []; commit(); }
function dup() {
  const g0 = selected(); if (!g0.length) return; const g = withRiders(g0); const ns = g.map(o => ({ ...o, uid: uidN++, x: o.x + 20, y: o.y - 20 }));
  const gm = {}; for (const n of ns) if (n.gid) n.gid = gm[n.gid] = gm[n.gid] || gidN++;       // a copy of a group is its own new group
  const cnt = {}; for (const n of ns) if (n.gid) cnt[n.gid] = (cnt[n.gid] || 0) + 1; for (const n of ns) if (n.gid && cnt[n.gid] < 2) delete n.gid;
  items.push(...ns); const n0 = ns.slice(0, g0.length); sel = n0[n0.length - 1]; group = n0.length > 1 ? n0 : []; commit(); }
addEventListener("keydown", e => {
  const tg = e.target;                                            // only typing fields keep their keys; a ticked checkbox or button must not freeze the shortcuts
  if (tg.matches("textarea,select") || (tg.matches("input") && !/^(checkbox|radio|button|range|color)$/.test(tg.type))) return;
  if (e.code === "Space" && tg.matches("input,button")) return;
  if (e.code === "Space") { spaceDown = true; e.preventDefault(); }
  const k = e.key.toLowerCase();
  if (k === "r" && !ghost && selected().length > 1) rotSel(e.shiftKey ? -90 : 90);
  else if (k === "r") { const t = ghost && ghost.item ? ghost.item : sel; if (t) { if (t === sel && DEF[t.id].kind === "tile") turnWithRiders(t, e.shiftKey ? -90 : 90); t.rot = (t.rot + (e.shiftKey ? -90 : 90) + 360) % 360; if (t === sel) commit(); else draw(); } }
  else if (k === "m" && !e.ctrlKey && !e.metaKey) mirrorSel();
  else if (k === "[") rotateMap(1);
  else if (k === "]") rotateMap(-1);
  else if (k === "delete" || k === "backspace") del();
  else if ((e.ctrlKey || e.metaKey) && k === "d") { e.preventDefault(); dup(); }
  else if ((e.ctrlKey || e.metaKey) && k === "g") { e.preventDefault(); e.shiftKey ? ungroupSel() : groupSel(); }
  else if (k === "escape") closeCtx();
  else if ((e.ctrlKey || e.metaKey) && k === "s") { e.preventDefault(); e.shiftKey ? saveAs() : save(); }
  else if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); $("#bUndo").onclick(); }
  else if ((e.ctrlKey || e.metaKey) && k === "y") { e.preventDefault(); $("#bRedo").onclick(); }
  else if (k.startsWith("arrow") && selected().length) { e.preventDefault(); const s = e.shiftKey ? 20 : 5; for (const o of withRiders(selected())) { o.x += k === "arrowright" ? s : k === "arrowleft" ? -s : 0; o.y += k === "arrowup" ? s : k === "arrowdown" ? -s : 0; } commit(); }
});
addEventListener("keyup", e => { if (e.code === "Space") spaceDown = false; });

// ---------------------------------------------------------------- pointer
function hit(wx, wy) {
  for (const kind of ["object", "tile"]) for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i], d = DEF[it.id]; if (d.kind !== kind || isLocked(it)) continue;
    const [lx, ly] = rot2(wx - it.x, wy - it.y, -it.rot);
    if (Math.abs(lx) <= d.w / 2 && Math.abs(ly) <= d.l / 2) return it;
  }
  return null;
}
const pos = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
const overCanvas = e => { const r = cv.getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; };
cv.addEventListener("pointerdown", e => {
  const [sx, sy] = pos(e), [wx, wy] = toW(sx, sy);
  if (e.button === 1 || spaceDown) { pan = { sx, sy, ox: view.ox, oy: view.oy }; return; }
  if (e.button === 2) return;                                 // right button: the context menu decides the selection
  const h = hit(wx, wy);
  if (e.shiftKey) {                                          // shift+click adds or removes one item (a whole group at once); shift+drag on empty space draws a box that adds everything inside it
    if (h) {
      let g = groupItems(); if (sel && !g.includes(sel)) g = [...g, sel];
      const mem = grpOf(h);
      group = g.includes(h) ? g.filter(i => !mem.includes(i)) : [...g, ...mem.filter(i => !g.includes(i))]; sel = group.includes(h) ? h : group[group.length - 1] || null;
      if (group.length < 2) group = [];
    } else { boxSel = { x0: wx, y0: wy, x1: wx, y1: wy, base: selected().slice() }; cv.setPointerCapture(e.pointerId); }
    updateUI(); draw(); return;
  }
  if (h) {
    if (!groupItems().includes(h)) { sel = h; group = h.gid ? grpOf(h) : []; if (group.length < 2) group = []; }
    else sel = h;
    const g = groupItems();
    const all = withRiders(selected());
    drag = { it: h, dx: wx - h.x, dy: wy - h.y, moved: false, mates: g.length > 1 ? all.filter(i => i !== h).map(i => ({ it: i, ox: i.x - h.x, oy: i.y - h.y })) : null,
             riders: g.length > 1 ? null : all.filter(i => i !== h).map(i => ({ it: i, ox: i.x - h.x, oy: i.y - h.y })) };
    cv.setPointerCapture(e.pointerId);
  }
  else { sel = null; group = []; pan = { sx, sy, ox: view.ox, oy: view.oy }; cv.setPointerCapture(e.pointerId); }
  updateUI(); draw();
});
// Edge scrolling: while a tile, a selection or a box is being dragged and the pointer is near the map's edge, the map scrolls that way
// (faster the closer to the edge) and the dragged thing follows, so a tile can be carried farther than one screen.
let lastPtr = null, edgeRaf = 0, edgeT = 0;
const EDGE = 48, EDGE_MAX = 16;
function edgeStep(e) {
  const r = cv.getBoundingClientRect(); if (!overCanvas(e)) return [0, 0];
  const k = (d) => d < EDGE ? Math.min(1, (EDGE - d) / EDGE) * EDGE_MAX : 0;
  return [k(e.clientX - r.left) - k(r.right - e.clientX), k(e.clientY - r.top) - k(r.bottom - e.clientY)];
}
function edgeTick() {
  if (edgeRaf || !lastPtr || !(drag || boxSel)) return;
  const [dx, dy] = edgeStep(lastPtr); if (!dx && !dy) return;
  edgeRaf = requestAnimationFrame(t => {
    edgeRaf = 0;
    if (!lastPtr || !(drag || boxSel)) return;
    const [ex, ey] = edgeStep(lastPtr); if (!ex && !ey) { edgeT = 0; return; }
    const f = edgeT ? Math.min(t - edgeT, 100) / 16.7 : 1; edgeT = t;          // scroll speed is per second, not per frame
    view.ox += ex * f; view.oy += ey * f; onMove(lastPtr); edgeTick();
  });
}
addEventListener("pointermove", e => { lastPtr = e; onMove(e); edgeTick(); });
function onMove(e) {
  if (boxSel) {
    const [wx, wy] = toW(...pos(e)); boxSel.x1 = wx; boxSel.y1 = wy;
    const x0 = Math.min(boxSel.x0, wx), x1 = Math.max(boxSel.x0, wx), y0 = Math.min(boxSel.y0, wy), y1 = Math.max(boxSel.y0, wy);
    const inside = [...new Set(items.filter(i => !isLocked(i) && i.x >= x0 && i.x <= x1 && i.y >= y0 && i.y <= y1).flatMap(grpOf))];
    group = [...new Set([...boxSel.base, ...inside])]; sel = group[group.length - 1] || null; if (group.length < 2) group = []; updateUI(); draw(); return;
  }
  if (pan) { const [sx, sy] = pos(e); view.ox = pan.ox + sx - pan.sx; view.oy = pan.oy + sy - pan.sy; draw(); return; }
  if (!drag) return;
  const [sx, sy] = pos(e), [wx, wy] = toW(sx, sy);
  if (drag.fav) {
    if (!overCanvas(e)) { ghost = null; draw(); return; }
    const st = e.altKey ? 1 : 20, ox = Math.round(wx / st) * st, oy = Math.round(wy / st) * st;     // the first piece follows the pointer (20 mm steps, Alt = 1 mm)
    ghost = { items: drag.fav.map(i => ({ ...i, uid: 0, x: ox + i.x, y: oy + i.y })) }; draw();
  } else if (drag.fromPal) {
    if (!overCanvas(e)) { ghost = null; draw(); return; }
    const d = drag.def, base = ghost && ghost.item ? ghost.item : { uid: 0, id: d.id, x: 0, y: 0, rot: 0 };
    const [x, y] = d.kind === "tile" ? snapTile(base, wx, wy, e.altKey) : (d.wall && !e.altKey && snapWall(base, wx, wy)) || snapObj(wx, wy, e.altKey, d.prop || d.wall ? 2 : 5);
    base.x = x; base.y = y; ghost = { item: base }; draw();
  } else if (drag.it) {
    const it = drag.it; drag.moved = true;
    if (drag.mates) {                                        // a whole selection moves as one block: free movement on a 1 mm step, no snapping
      let nx = Math.round(wx - drag.dx), ny = Math.round(wy - drag.dy);
      if (!e.altKey) {                                       // the block's tiles still snap to the tiles that are NOT moving (buildings and props on top ride along), and its wall pieces to the walls that are not moving; Alt = no snap
        const mv = [{ it, ox: 0, oy: 0 }, ...drag.mates], excl = new Set(mv.map(m => m.it)); let best = null;
        for (const m of mv) {
          if (DEF[m.it.id].kind === "tile") {
            const s = snapTile(m.it, nx + m.ox, ny + m.oy, false, excl, true); if (!s) continue;
            const dx = s[0] - (nx + m.ox), dy = s[1] - (ny + m.oy), d = Math.hypot(dx, dy); if (!best || d < best.d) best = { d, dx, dy };
          } else {                                          // a wall piece: its tongue or groove end seats against a wall piece that is not moving
            const w = wallSnapDelta(m.it, nx + m.ox, ny + m.oy, excl); if (w && (!best || w.score < best.d)) best = { d: w.score, dx: w.dx, dy: w.dy };
          }
        }
        if (best) { nx += best.dx; ny += best.dy; }
      }
      it.x = nx; it.y = ny;
      for (const m of drag.mates) { m.it.x = nx + m.ox; m.it.y = ny + m.oy; }
      tilesRev++; A = analyse(); draw(); return;
    }
    const [x, y] = DEF[it.id].kind === "tile" ? snapTile(it, wx - drag.dx, wy - drag.dy, e.altKey) : (DEF[it.id].wall && !e.altKey && snapWall(it, wx - drag.dx, wy - drag.dy)) || snapObj(wx - drag.dx, wy - drag.dy, e.altKey, DEF[it.id].prop || DEF[it.id].wall ? 2 : 5);
    it.x = x; it.y = y; for (const m of drag.riders || []) { m.it.x = x + m.ox; m.it.y = y + m.oy; }
    tilesRev++; A = analyse(); draw();
  }
}
addEventListener("pointerup", e => {
  pan = null; lastPtr = null; edgeT = 0;
  if (boxSel) { boxSel = null; updateUI(); draw(); return; }
  if (drag && drag.fav && ghost && ghost.items && overCanvas(e)) { const ns = ghost.items.map(i => ({ ...i, uid: uidN++ })); items.push(...ns); sel = ns[ns.length - 1]; group = ns.length > 1 ? ns : []; commit(); }
  else if (drag && drag.fromPal && ghost && ghost.item && overCanvas(e)) { const n = { ...ghost.item, uid: uidN++ }; if (!e.altKey) turnStrip(n); items.push(n); sel = n; commit(); }
  else if (drag && drag.it && drag.moved) { if (!drag.mates && !e.altKey) turnStrip(drag.it); commit(); }
  ghost = null; drag = null; draw();
});
cv.addEventListener("wheel", e => {
  e.preventDefault(); const [sx, sy] = pos(e), [wx, wy] = toW(sx, sy), f = Math.exp(-e.deltaY * .0015);
  view.z = Math.min(6, Math.max(.2, view.z * f)); view.ox = sx - wx * view.z; view.oy = sy + wy * view.z; draw();
}, { passive: false });
cv.addEventListener("dblclick", e => { const [wx, wy] = toW(...pos(e)), h = hit(wx, wy); if (h) { sel = h; rotSel(90); } });
// ---------------------------------------------------------------- FILL EDGES: add the edge extension strips that bring the road tiles to a classic table size.
// Each scale has its own strips and recipe: a side of so much tiling takes strips to 24" / 48" / 72"; a smaller map gets plain ground up to the next of these first.
// [tile side, strip depths on the low side (inner first), on the high side, inches], all in layout (28 mm) units; 32 and 15 mm depths are real / k.
const E32a = 20.5714, E32b = 41.1429, E15 = 43.7333;
const EDGE_BANDS = {
  "28": [[560, [], [49.6], 24], [1120, [49.6], [49.6], 48], [1200, [], [19.2], 48], [1760, [19.2], [49.6], 72]],
  "32": [[560, [], [E32a], 24], [1120, [E32a], [E32a], 48], [1680, [E32a], [E32b], 72]],
  "15": [[1040, [], [E15], 24], [2080, [E15], [E15], 48], [3120, [E15], [E15, E15], 72]],
};
function fillEdges() {
  const say = t => { const m = $("#edgeMsg"); m.textContent = t; m.hidden = false; clearTimeout(m.t); m.t = setTimeout(() => { m.hidden = true; }, 15000); };
  const BANDS = EDGE_BANDS[scaleId], real = v => Math.round(v * SK());
  if ($("#lock_tile").checked) return say("Tiles are locked. Untick the tiles lock, then fill.");
  // strips already on the map: leave a complete table alone, otherwise take them off and fill again (one Undo brings them back)
  const kept = items.slice(), all0 = items.filter(i => DEF[i.id].kind === "tile"), old = all0.filter(i => DEF[i.id].ext).length, foreign = all0.some(i => DEF[i.id].ext && DEF[i.id].sc !== scaleId);
  if (old) {
    const b = all0.map(aabb), sz = [0, 1].map(a => Math.max(...b.map(v => v[a + 2])) - Math.min(...b.map(v => v[a])));
    const over = b.some((u, i) => b.some((v, j) => j > i && Math.min(u[2], v[2]) - Math.max(u[0], v[0]) > .5 && Math.min(u[3], v[3]) - Math.max(u[1], v[1]) > .5));
    const E = all0.map(tileEdges), stale = all0.some((p, i) => DEF[p.id].ext && E.some((f, j) => j !== i && E[i].some(x => f.some(y => { const r = compare(x, y); return r && !r.ok; }))));
    const full = !foreign && !over && !stale && sz.every(v => [609.6, 1219.2, 1828.8].some(t => Math.abs(t - v * SK()) < .5)) && Math.abs(b.reduce((t, v) => t + (v[2] - v[0]) * (v[3] - v[1]), 0) - sz[0] * sz[1]) < 100;
    if (full) return say(`The map is already ${sz.map(v => Math.round(v * SK() / 25.4) + '"').join(" × ")} with no gaps.`);
    for (let i = items.length - 1; i >= 0; i--) if (DEF[items[i].id].ext) items.splice(i, 1);
  }
  const fail = t => { items.splice(0, items.length, ...kept); say(t); };
  let tiles = items.filter(i => DEF[i.id].kind === "tile");
  if (!tiles.length) return fail("Place road or plain tiles first.");
  let boxes = tiles.map(aabb);
  const lo = [0, 1].map(a => Math.min(...boxes.map(b => b[a]))), hi = [0, 1].map(a => Math.max(...boxes.map(b => b[a + 2])));
  const band = [0, 1].map(a => BANDS.find(b => b[0] >= hi[a] - lo[a] - .5));
  if (!band[0] || !band[1]) return fail(`Tiles are ${real(hi[0] - lo[0])} × ${real(hi[1] - lo[1])} mm: bigger than 72" (${real(BANDS[BANDS.length - 1][0])} mm of tiles), so there is nothing to fill to.`);
  // too small for its table size: plain ground first, on a side no road runs out of where there is one (right / top otherwise)
  const onGrid = boxes.every(b => [b[0] - lo[0], b[2] - lo[0], b[1] - lo[1], b[3] - lo[1]].every(v => Math.abs(v - Math.round(v / 80) * 80) < .5));
  if (!onGrid) return fail(`Some tiles are off the ${real(80)} mm grid, so plain ground cannot be added. Snap them into place first.`);
  const faces = tiles.flatMap(tileEdges);
  for (const a of [0, 1]) {
    const extra = band[a][0] - (hi[a] - lo[a]); if (extra < 1) continue;
    const roadOn = side => faces.some(f => f.axis === (a ? "x" : "y") && f.n === side && Math.abs(f.fixed - (side < 0 ? lo[a] : hi[a])) < .5 && f.iv.some(v => v[2] === "road"));
    // no road either way: centred (in 80 mm steps); a road on one side only: all on the other; roads on both: all right / top
    if (!roadOn(1) && !roadOn(-1)) { const low = Math.floor(Math.round(extra / 80) / 2) * 80; lo[a] -= low; hi[a] += extra - low; }
    else if (roadOn(1) && !roadOn(-1)) lo[a] -= extra; else hi[a] += extra;
  }
  const nx = band[0][0] / 80, ny = band[1][0] / 80, used = new Set();
  boxes.forEach(b => { for (let x = Math.round((b[0] - lo[0]) / 80); x < Math.round((b[2] - lo[0]) / 80); x++) for (let y = Math.round((b[1] - lo[1]) / 80); y < Math.round((b[3] - lo[1]) / 80); y++) used.add(x + "," + y); });
  const plainDef = (w, l) => LIB.tiles.find(d => d.group === "Plain ground" && d.w === w && d.l === l);
  const free = (x, y, w, h) => { for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) if (i >= nx || j >= ny || used.has(i + "," + j)) return false; return true; };
  let ground = 0; const before = items.length;
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    for (const [w, h, d, rot] of [[2, 2, plainDef(160, 160), 0], [2, 1, plainDef(160, 80), 0], [1, 2, plainDef(160, 80), 90], [1, 1, plainDef(80, 80), 0]]) {
      if (!d || !free(x, y, w, h)) continue;
      items.push({ uid: uidN++, id: d.id, x: lo[0] + (x + w / 2) * 80, y: lo[1] + (y + h / 2) * 80, rot }); ground++;
      for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) used.add(i + "," + j);
      break;
    }
  }
  tiles = items.filter(i => DEF[i.id].kind === "tile"); boxes = tiles.map(aabb);
  const strips = LIB.tiles.filter(d => d.ext && d.sc === scaleId && !d.sku.startsWith("ExtenderCorner"));
  const raw = (e, t) => { const v = e.iv.find(q => t >= q[0] && t < q[1]); return v && v[2]; };
  const edges = tiles.flatMap(tileEdges), add = []; let gap = 0;
  const levelled = d => d.sku.includes("Levelled");          // a levelled tile takes levelled strips and corners, so there is no step
  // the best strip for the stretch a..b of a tile face: its road must line up; then the one whose surface matches most of the face
  const best = (face, a, b, depth, rot, centre) => {
    let pick = null;
    for (const d of strips) for (const turn of (d.sockets || []).includes("Y1") ? [0, 180] : [0]) {
      if (levelled(d) !== levelled(DEF[face.it.id]) || Math.abs(d.l - depth) > .1 || Math.abs(d.w - (b - a)) > .5) continue;
      const it = { uid: 0, id: d.id, rot: (rot + turn) % 360, x: centre[0], y: centre[1] };
      const e = tileEdges(it).find(q => q.axis === face.axis && q.n === -face.n), c = compare(face, e); if (!c || (!c.ok && !d.plain)) continue;
      let same = 0, n = 0; for (let t = a + .5; t < b; t += 1, n++) if (raw(face, t) === raw(e, t)) same++;
      const score = (c.ok ? 10 : 0) + same / n + (d.plain ? .001 : 0) - (turn ? .0001 : 0);
      if (!pick || score > pick.score) pick = { score, ok: c.ok, it };
    }
    return pick;
  };
  for (const axis of [0, 1]) {
    if (!band[axis]) continue;
    for (const side of [-1, 1]) {
      const depths = band[axis][side < 0 ? 1 : 2]; if (!depths.length) continue;
      const at = side < 0 ? lo[axis] : hi[axis], rot = axis === 0 ? (side < 0 ? 90 : 270) : (side < 0 ? 180 : 0);
      let off = 0;
      for (const depth of depths) {                  // a second strip on a side lies outside the first: same pick, moved out
        let covered = 0;
        for (const f of edges) {
          if (f.axis !== (axis === 0 ? "y" : "x") || f.n !== side || Math.abs(f.fixed - at) > .5) continue;
          const centre = m => axis === 0 ? [at + side * depth / 2, m] : [m, at + side * depth / 2];
          const one = best(f, f.lo, f.hi, depth, rot, centre((f.lo + f.hi) / 2));
          let set = one && one.ok ? [one] : null;
          if (!set && f.hi - f.lo > 120) { const m = (f.lo + f.hi) / 2, two = [best(f, f.lo, m, depth, rot, centre((f.lo + m) / 2)), best(f, m, f.hi, depth, rot, centre((m + f.hi) / 2))]; if (two.every(p => p && p.ok)) set = two; }
          if (!set && one) set = [one];
          if (!set) continue;
          set.forEach(p => { if (axis === 0) p.it.x += side * off; else p.it.y += side * off; add.push(p.it); });
          covered += f.hi - f.lo;
        }
        if (band[1 - axis][0] - covered > 1) gap++;
        off += depth;
      }
    }
  }
  const corners = LIB.tiles.filter(q => q.ext && q.sc === scaleId && q.sku.startsWith("ExtenderCorner")), near = (p, q) => Math.abs(p - q) < .1;
  if (band[0] && band[1]) for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    const Dx = band[0][sx < 0 ? 1 : 2], Dy = band[1][sy < 0 ? 1 : 2];
    const cx = sx < 0 ? lo[0] : hi[0], cy = sy < 0 ? lo[1] : hi[1];
    if (!boxes.some(b => cx - sx > b[0] && cx - sx < b[2] && cy - sy > b[1] && cy - sy < b[3])) continue;
    const at = tiles[boxes.findIndex(b => cx - sx > b[0] && cx - sx < b[2] && cy - sy > b[1] && cy - sy < b[3])], set = corners.filter(q => levelled(q) === levelled(DEF[at.id]));
    let ox = 0;
    for (const dx of Dx) {
      let oy = 0;
      for (const dy of Dy) {
        const flat = set.find(q => near(q.w, dx) && near(q.l, dy)), d = flat || set.find(q => near(q.w, dy) && near(q.l, dx));
        if (d) add.push({ uid: 0, id: d.id, rot: flat ? 0 : 90, x: cx + sx * (ox + dx / 2), y: cy + sy * (oy + dy / 2) });
        oy += dy;
      }
      ox += dx;
    }
  }
  if (!add.length) return fail("No tile faces reach the edge of the map.");
  add.forEach(i => items.push({ uid: uidN++, id: i.id, x: Math.round(i.x * 100) / 100, y: Math.round(i.y * 100) / 100, rot: i.rot }));
  sel = null; group = []; commit(); fit();
  const all = items.filter(i => DEF[i.id].kind === "tile").map(i => ({ i, e: tileEdges(i) })), fresh = new Set(items.slice(before)); let off = 0;
  all.forEach((p, k) => all.slice(k + 1).forEach(q => { if ((fresh.has(p.i) || fresh.has(q.i)) && p.e.some(x => q.e.some(y => { const r = compare(x, y); return r && !r.ok; }))) off++; }));
  const inch = band.map(b => b[3] + '"').join(" × ");
  say([`Filled to ${inch}: ${old ? "old edge pieces replaced, " : ""}${ground ? `${ground} plain ground and ` : ""}${add.length} edge pieces`, off ? `${off} places where a road runs into plain ground or a strip does not match (marked on the map)` : "", gap ? "some edges have gaps in the tiles" : "", items.filter(i => DEF[i.id].kind === "tile").map(aabb).some((u, i, b) => b.some((v, j) => j > i && Math.min(u[2], v[2]) - Math.max(u[0], v[0]) > .5 && Math.min(u[3], v[3]) - Math.max(u[1], v[1]) > .5)) ? "some tiles lie on top of each other" : ""].filter(Boolean).join(" · "));
}
$("#bEdges").onclick = fillEdges;
// Plain edge strips and corners have a levelled twin of the same size (road strips do not). Acts on the selected ones, else on all of them.
const lvlTwin = id => { const to = id.includes("levelled_") || id.includes("plainlevelled") ? id.replace("cornerlevelled_", "corner_").replace("plainlevelled", "plain") : id.replace("extendercorner_", "extendercornerlevelled_").replace("_extender_plain", "_extender_plainlevelled"); return to !== id && DEF[id] && DEF[id].ext && DEF[to] ? to : null; };
const lvlTargets = () => { const s = selected().filter(i => lvlTwin(i.id)); return s.length ? s : items.filter(i => lvlTwin(i.id)); };
const isLevelled = i => DEF[i.id].sku.includes("Levelled");
function levelEdges() {
  if ($("#lock_tile").checked) { alert("Tiles are locked. Untick the tiles lock first."); return; }
  const t = lvlTargets(), up = t.some(i => !isLevelled(i));
  for (const i of t) if (isLevelled(i) !== up) i.id = lvlTwin(i.id);
  commit();
}
$("#bLevel").onclick = levelEdges;

$("#notes").oninput = () => { dirty = true; };
$("#showJoins").onchange = draw;
addEventListener("beforeunload", e => { if (dirty && items.length) { e.preventDefault(); } });
init();

// the right pane folds away to a thin strip; open by default, remembered between visits
function inspOpen(on) {
  $("#insp").classList.toggle("collapsed", !on); $("#inspToggle").textContent = on ? "›" : "‹"; $("#inspToggle").setAttribute("aria-expanded", on);
  try { localStorage.setItem("mb_insp_open", on ? "1" : "0"); } catch (e) {}
  setTimeout(() => { resize(); }, 170);                                  // the map canvas takes the freed space
}
$("#inspToggle").onclick = () => inspOpen($("#insp").classList.contains("collapsed"));
{ let o = true; try { o = localStorage.getItem("mb_insp_open") !== "0"; } catch (e) {} if (!o) { $("#insp").classList.add("collapsed"); $("#inspToggle").textContent = "‹"; } }

// DARK / LIGHT: follows the computer's setting the first time, then remembers the button. ?theme=dark|light overrides (handy for screenshots).
function setTheme(t, keep) {
  document.documentElement.dataset.theme = t; $("#bTheme").textContent = t === "dark" ? "Light look" : "Dark look";
  $("#bTheme").title = t === "dark" ? "Switch to the light look" : "Switch to the dark look";
  if (keep) { try { localStorage.setItem("mb_theme", t); } catch (e) {} }
  if (typeof draw === "function") draw();
}
$("#bTheme").onclick = () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
{ let t = new URLSearchParams(location.search).get("theme"); try { t = t || localStorage.getItem("mb_theme"); } catch (e) {}
  setTheme(t === "dark" || t === "light" ? t : "dark"); }          // dark is the default until the user picks the light look

$("#scaleSel").onchange = () => {
  const to = $("#scaleSel").value;
  if (to === scaleId) return;
  if (items.length && !confirm("Change the whole map from " + SCALES[scaleId].name + " to " + SCALES[to].name + "?\n\nEvery tile, building and prop changes size together, so nothing is mixed. The layout itself stays the same, and so do the pictures." + (items.some(i => DEF[i.id].ext) ? "\n\nEdge extension pieces are removed (each scale has its own sizes): press Fill edges again afterwards (any plain ground it added stays)." : ""))) { $("#scaleSel").value = scaleId; return; }
  items = items.filter(i => !DEF[i.id].ext || DEF[i.id].sc === to); sel = null; group = [];
  setScale(to);
  if (items.length || undoS.length) commit(); else lastSnap = snapshot();
};

// MENUS (File, Settings) and the help button
function closeMenus() { document.querySelectorAll(".mlist").forEach(m => { m.hidden = true; }); }
document.querySelectorAll(".mbtn").forEach(b => { b.onclick = e => { e.stopPropagation(); const m = $("#" + b.dataset.menu), was = m.hidden; closeMenus(); m.hidden = !was; }; });
addEventListener("click", closeMenus);
addEventListener("keydown", e => { if (e.key === "Escape") closeMenus(); });
try { const l = JSON.parse(localStorage.getItem("mb_lock") || "[]"); for (const k of l) { const c = $("#lock_" + k); if (c) c.checked = true; } } catch (e) {}
["tile", "building", "wall", "prop"].forEach(k => { const c = $("#lock_" + k); if (c) c.onchange = lockChanged; });
$("#lockTog").classList.toggle("on", ["tile", "building", "wall", "prop"].some(k => $("#lock_" + k).checked));
$("#bHelp").onclick = () => { $("#hint").hidden = !$("#hint").hidden; };

// ---------------------------------------------------------------- favourite layouts
// A favourite is a named set of pieces kept in this browser (localStorage) with positions relative to its first piece, so the
// tiles stay lined up. It can be put into any map at the middle of the view, exported as a small .json file, and imported.
const favGet = () => { try { return JSON.parse(localStorage.getItem("mb_favs") || "[]"); } catch (e) { return []; } };
const favPut = l => { try { localStorage.setItem("mb_favs", JSON.stringify(l)); return true; } catch (e) { alert("The browser has no room left to keep favourites."); return false; } };
function favFromSelection(name) {
  const g = selected(); if (!g.length) return null;
  const o = g[0];
  return { name, items: g.map(i => { const { uid, x, y, gid, ...rest } = i; return { ...rest, x: Math.round((x - o.x) * 10) / 10, y: Math.round((y - o.y) * 10) / 10 }; }) };
}
const fitsScale = i => DEF[i.id] && (!DEF[i.id].ext || DEF[i.id].sc === scaleId);      // edge strips of another scale stay out
function favInsert(f) {
  const ok = f.items.filter(fitsScale); if (!ok.length) { alert("None of these pieces exist in this version's library at this print scale."); return; }
  const [cx, cy] = toW(cv.width / devicePixelRatio / 2, cv.height / devicePixelRatio / 2), ox = Math.round(cx / 20) * 20, oy = Math.round(cy / 20) * 20;
  const ns = ok.map(i => ({ ...i, uid: uidN++, x: ox + i.x, y: oy + i.y }));
  items.push(...ns); sel = ns[ns.length - 1]; group = ns.length > 1 ? ns : []; commit();
  if (ok.length < f.items.length) alert((f.items.length - ok.length) + " piece(s) were left out: not in this library, or edge strips of another print scale.");
}
function favRender() {
  const l = favGet(), box = $("#favList");
  box.innerHTML = l.length ? "" : '<p class="mut">No favourites yet.</p>';
  l.forEach((f, i) => {
    const row = document.createElement("div"); row.style.cssText = "display:flex;gap:6px;align-items:center;margin:4px 0";
    row.innerHTML = `<span style="flex:1"><b></b> <span class="mut">${f.items.length} piece${f.items.length > 1 ? "s" : ""}</span></span><button type="button">Put in map</button><button type="button">Export</button><button type="button">Delete</button>`;
    row.querySelector("b").textContent = f.name;
    const [bi, be, bd] = row.querySelectorAll("button");
    bi.onclick = () => { $("#dFav").close(); favInsert(f); };
    be.onclick = () => favExport(f);
    bd.onclick = () => { const n = favGet(); n.splice(i, 1); favPut(n); favRender(); };
    box.appendChild(row);
  });
  $("#favSave").disabled = !selected().length;
  if (palTab === "fav") buildPalette();                           // keep the Favourites tab in step with the list
}
// A small plan-view picture of a favourite (each piece as its footprint rectangle) for the ready-made cards.
function favThumb(its) {
  const bx = its.map(i => { const d = DEF[i.id], r = rot2(d.w / 2, d.l / 2, i.rot), r2 = rot2(d.w / 2, -d.l / 2, i.rot); return [Math.max(Math.abs(r[0]), Math.abs(r2[0])), Math.max(Math.abs(r[1]), Math.abs(r2[1]))]; });
  const ex = Math.max(...its.map((i, k) => Math.abs(i.x) + bx[k][0])), ey = Math.max(...its.map((i, k) => Math.abs(i.y) + bx[k][1])), sc = 26 / Math.max(ex, ey);
  const r = its.map((i, k) => { const d = DEF[i.id], gate = /_(Pedestrian|Vehicle)$/.test(i.id), pil = /_(Straight|Corner|End|T|Cross)$/.test(i.id), w = (i.rot % 180 ? d.l : d.w) * sc, h = (i.rot % 180 ? d.w : d.l) * sc;
    return `<rect x="${(28 + i.x * sc - w / 2).toFixed(1)}" y="${(28 - i.y * sc - h / 2).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="${!i.id.startsWith("wall_") ? "#e0b84a" : gate ? "#e8a24a" : pil ? "#6b6b6b" : "#b88a6a"}"/>`; }).join("");
  return "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" fill="#dfe6d6"/>${r}</svg>`);
}
// The Preset tab in the left pane: the ready-made sets shipped with the app (walls, parking lots), grouped by kind.
function presetTab() {
  const q = $("#q").value.toLowerCase(), box = $("#list"); box.innerHTML = "";
  const bf = BFAV.map((f, i) => [f, i]).filter(([f]) => f.items.every(i => DEF[i.id]) && (!q || (f.name + " " + (f.keywords || "")).toLowerCase().includes(q)));
  if (!bf.length) { box.innerHTML = '<p class="mut">No preset matches the search.</p>'; return; }
  let last = null;
  for (const [f, i] of bf) {
    const kind = /^parking/i.test(f.name) ? "Parking lots" : "Walls";
    if (kind !== last) { box.insertAdjacentHTML("beforeend", `<div class="grp">${kind}</div>`); last = kind; }
    const row = document.createElement("div"); row.className = "fcard"; row.dataset.b = i; row.title = (f.note ? f.note + " " : "") + "Drag onto the map, or press Put in map.";
    row.innerHTML = `<img src="${favThumb(f.items)}" draggable="false"><div style="flex:1;min-width:0"><div class="t"></div><div class="s">${f.items.length} pieces${f.note ? " · " + f.note.split(";")[0] : ""}</div><div class="fb"><button type="button">Put in map</button></div></div>`;
    row.querySelector(".t").textContent = f.name;
    row.querySelector("button").onclick = () => favInsert(f);
    box.appendChild(row);
  }
}
// The Favourites tab in the left pane: the same saved sets as the Favourites dialog (one shared list), with save, put in map, export, delete and import.
function favTab() {
  const q = $("#q").value.toLowerCase(), l = favGet(), box = $("#list");
  box.innerHTML = '<div class="mut" style="font-size:11px;margin-bottom:6px">Select pieces on the map (<kbd>Shift</kbd> + left click for several), name them and save. Saved sets can be put into any map.</div>' +
    '<div style="display:flex;gap:6px"><input id="favName2" placeholder="Name for the selected pieces" spellcheck="false" style="flex:1;min-width:0;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)"><button id="favSave2" class="primary" type="button">Save</button></div>' +
    '<div style="margin:6px 0 10px"><button id="favImport2" type="button">Import file…</button></div>';
  $("#favSave2").onclick = () => {
    if (!selected().length) { alert("Select some pieces on the map first (Shift + left click for several)."); return; }
    const name = $("#favName2").value.trim() || "Favourite " + (favGet().length + 1), f = favFromSelection(name);
    const n = favGet().filter(x => x.name !== name); n.push(f); if (favPut(n)) buildPalette();
  };
  $("#favName2").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); $("#favSave2").click(); } });
  $("#favImport2").onclick = () => $("#favFile").click();
  const shown = l.map((f, i) => [f, i]).filter(([f]) => !q || f.name.toLowerCase().includes(q));
  if (!shown.length) { box.insertAdjacentHTML("beforeend", `<p class="mut">${l.length ? "No favourite matches the search." : "No favourites yet."}</p>`); return; }
  for (const [f, i] of shown) {
    const d0 = DEF[f.items[0] && f.items[0].id], row = document.createElement("div"); row.className = "fcard"; row.dataset.i = i; row.title = "Drag onto the map";
    row.innerHTML = `${d0 && d0.img ? `<img src="${d0.img}" draggable="false">` : "<span class=\"nopic\"></span>"}<div style="flex:1;min-width:0"><div class="t"></div><div class="s">${f.items.length} piece${f.items.length > 1 ? "s" : ""}</div>` +
      `<div class="fb"><button type="button">Put in map</button><button type="button">Export</button><button type="button">Delete</button></div></div>`;
    row.querySelector(".t").textContent = f.name;
    const [bi, be, bd] = row.querySelectorAll("button");
    bi.onclick = () => favInsert(f); be.onclick = () => favExport(f);
    bd.onclick = () => { if (!confirm("Delete the favourite \"" + f.name + "\"?")) return; const n = favGet(); n.splice(i, 1); favPut(n); buildPalette(); };
    box.appendChild(row);
  }
}
function favExport(f) {
  const a = document.createElement("a"), safe = f.name.replace(/[^\w\- ]+/g, "").trim() || "favourite";
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ mapbuilder_favourite: 1, name: f.name, items: f.items }, null, 1)], { type: "application/json" }));
  a.download = safe + ".favourite.json"; document.body.appendChild(a); a.click(); a.remove();
}
$("#bFav").onclick = () => {                                      // the toolbar star only ADDS a favourite; the Fav tab in the left pane lists them and drags them onto the map
  if (!selected().length) { alert("Select some pieces on the map first (Shift + left click for several)."); return; }
  const inp = $("#favNameIn"); inp.value = "Favourite " + (favGet().length + 1); $("#dFavName").showModal(); inp.focus(); inp.select();
};
$("#favNameCancel").onclick = () => $("#dFavName").close();
$("#favNameForm").onsubmit = () => {                               // Save (or Enter): store the selection under that name; the form closes the dialog itself
  const nm = $("#favNameIn").value.trim() || "Favourite " + (favGet().length + 1), f = favFromSelection(nm); if (!f) return;
  const l = favGet().filter(x => x.name !== nm); l.push(f);
  if (favPut(l)) { favRender(); flash("Saved to Fav: " + nm + " (" + f.items.length + " piece" + (f.items.length > 1 ? "s" : "") + ")"); }
};
$("#favSave").onclick = () => {
  const name = $("#favName").value.trim() || "Favourite " + (favGet().length + 1), f = favFromSelection(name); if (!f) return;
  const l = favGet().filter(x => x.name !== name); l.push(f); if (favPut(l)) { $("#favName").value = ""; favRender(); }
};
$("#favName").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); $("#favSave").click(); } });
$("#favImport").onclick = () => $("#favFile").click();
$("#favFile").onchange = async e => {
  const fl = e.target.files[0]; e.target.value = ""; if (!fl) return;
  try {
    const j = JSON.parse(await fl.text()), arr = Array.isArray(j) ? j : [j], l = favGet(); let n = 0;
    for (const f of arr) {
      if (!f || !Array.isArray(f.items) || !f.items.length || f.items.length > 2000 || !f.items.every(i => i && typeof i.id === "string" && DEF[i.id] && isFinite(i.x) && isFinite(i.y) && Math.abs(i.x) <= 20000 && Math.abs(i.y) <= 20000)) continue;   // at least one piece, known ids, coordinates within a 20 m map
      const items2 = f.items.map(i => ({ id: i.id, x: +i.x, y: +i.y, rot: ((+i.rot || 0) % 360 + 360) % 360 }));
      const name = String(f.name || "Imported").slice(0, 60);
      const k = l.findIndex(x => x.name === name); if (k >= 0) l.splice(k, 1); l.push({ name, items: items2 }); n++;
    }
    if (!n) throw 0; favPut(l); favRender();
  } catch (x) { alert("That file is not a favourite layout from the Map Builder."); }
};

// ---------------------------------------------------------------- group / ungroup: toolbar buttons and the right-click menu
$("#bGroup").onclick = groupSel; $("#bUngroup").onclick = ungroupSel;
$("#bSelRot").onclick = () => rotSel(90); $("#bSelMir").onclick = mirrorSel; $("#bSelDup").onclick = dup; $("#bSelDel").onclick = del;
let ctxEl = null;
function closeCtx() { if (ctxEl) { ctxEl.remove(); ctxEl = null; } }
cv.addEventListener("contextmenu", e => {
  e.preventDefault(); closeCtx();
  const [wx, wy] = toW(...pos(e)), h = hit(wx, wy);
  if (h && !selected().includes(h)) { sel = h; group = h.gid ? grpOf(h) : []; if (group.length < 2) group = []; }
  updateUI(); draw();
  const m = document.createElement("div"); m.id = "ctx";
  for (const [label, key, on, fn] of [["Group", "Ctrl+G", canGroup(), groupSel], ["Ungroup", "Ctrl+Shift+G", canUngroup(), ungroupSel]]) {
    const b = document.createElement("button"); b.type = "button"; b.disabled = !on; b.innerHTML = `<span>${label}</span><kbd>${key}</kbd>`;
    b.onclick = () => { closeCtx(); fn(); }; m.appendChild(b);
  }
  document.body.appendChild(m); ctxEl = m;
  m.style.left = Math.min(e.clientX, innerWidth - m.offsetWidth - 4) + "px"; m.style.top = Math.min(e.clientY, innerHeight - m.offsetHeight - 4) + "px";
});
addEventListener("pointerdown", e => { if (ctxEl && !ctxEl.contains(e.target)) closeCtx(); }, true);
addEventListener("wheel", closeCtx, { passive: true }); addEventListener("blur", closeCtx);

// The tip sits just under the toolbar (which can wrap to two rows), where people look while they build.
{ const mt = $("#mapTools"), tp = $("#tipBar"), place = () => { tp.style.top = (mt.offsetTop + mt.offsetHeight + 6) + "px"; };
  if (window.ResizeObserver) new ResizeObserver(place).observe(mt); place(); }

// Both side panes can be dragged wider or narrower; the widths are remembered in this browser (double-click an edge to reset).
function paneGrip(pane, grip, key, def, minW, side) {          // side "l": the pane is on the left of its grip; "r": on the right
  const lim = w => Math.max(minW, Math.min(w, Math.round(innerWidth * 0.45), 640));
  const setW = (w, save) => { pane.style.transition = "none"; pane.style.width = lim(w) + "px"; if (save) { try { localStorage.setItem(key, String(lim(w))); } catch (e) {} } resize(); draw(); };
  try { const v = +localStorage.getItem(key); if (v) pane.style.width = lim(v) + "px"; } catch (e) {}
  grip.addEventListener("pointerdown", e => { if (pane.classList.contains("collapsed")) return; grip.setPointerCapture(e.pointerId); grip.classList.add("on"); e.preventDefault(); });
  grip.addEventListener("pointermove", e => { if (grip.classList.contains("on")) setW(side === "l" ? e.clientX - pane.getBoundingClientRect().left : pane.getBoundingClientRect().right - e.clientX, false); });
  const done = () => { if (!grip.classList.contains("on")) return; grip.classList.remove("on"); setW(pane.getBoundingClientRect().width, true); };
  grip.addEventListener("pointerup", done); grip.addEventListener("pointercancel", done);
  grip.addEventListener("dblclick", () => { if (!pane.classList.contains("collapsed")) setW(def, true); });
}
paneGrip($("#pal"), $("#palGrip"), "mb_pal_w", 310, 220, "l");
paneGrip($("#insp"), $("#inspGrip"), "mb_insp_w", 340, 250, "r");

// ---------------------------------------------------------------- walls: hovering a card shows the full-size picture beside the left pane (mouse only)
if (WEB) document.body.classList.add("web");            // the free hosting adds a badge in the bottom right corner; style.css keeps clear of it
{ const box = document.createElement("div"); box.id = "wallPeek"; box.hidden = true; box.innerHTML = '<img alt=""><div class="n"></div><div class="d"></div>'; document.body.appendChild(box);
  const img = box.querySelector("img"); let card = null, timer = 0;
  const hide = () => { clearTimeout(timer); card = null; box.hidden = true; };
  const CROPS = new Map();                           // the piece alone (no cast shadow), cut to its own outline so it sits in the middle
  const cropped = id => { if (!CROPS.has(id)) CROPS.set(id, new Promise((res, rej) => { const im = new Image(); im.onerror = rej; im.onload = () => {
    const bd = splitSprite(im).bd, w = bd.width, h = bd.height, D = bd.getContext("2d").getImageData(0, 0, w, h).data;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (D[(y * w + x) * 4 + 3] > 60) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) return rej();
    const m = Math.round(Math.max(x1 - x0, y1 - y0) * .08), out = document.createElement("canvas"); out.width = x1 - x0 + 1 + 2 * m; out.height = y1 - y0 + 1 + 2 * m;
    out.getContext("2d").drawImage(bd, x0, y0, x1 - x0 + 1, y1 - y0 + 1, m, m, x1 - x0 + 1, y1 - y0 + 1); res(out.toDataURL("image/png")); };
    im.src = "img/sprites/" + id + "_0.webp"; })); return CROPS.get(id); };
  const place = () => { if (!card || !card.isConnected) return hide(); const p = $("#pal").getBoundingClientRect(), r = card.getBoundingClientRect(), h = box.offsetHeight;
    box.style.left = (p.right + 10) + "px"; box.style.top = Math.max(8, Math.min(r.top + r.height / 2 - h / 2, innerHeight - h - 8)) + "px"; };
  const show = () => { const d = card && DEF[card.dataset.id]; if (!d) return hide();
    box.querySelector(".n").textContent = (d.num ? d.num + " · " : "") + d.label + " (" + sz(d.w) + " × " + sz(d.l) + (d.h ? " × " + sz(d.h) : "") + " mm)";
    box.querySelector(".d").textContent = WALL_TIP[wallKey(d.id)] || "";
    img.onload = () => { box.hidden = false; place(); }; img.onerror = hide;
    cropped(d.id).then(url => { if (card && card.dataset.id === d.id) img.src = url; }, hide); };
  $("#list").addEventListener("pointerover", e => { if (e.pointerType !== "mouse" || drag) return; const c = e.target.closest(".card"), d = c && DEF[c.dataset.id];
    if (!d || !d.wall) return hide(); if (c === card) return; hide(); card = c; timer = setTimeout(show, 150); });
  $("#list").addEventListener("pointerleave", hide); $("#list").addEventListener("scroll", hide); $("#pal").addEventListener("scroll", hide);
  document.addEventListener("pointerdown", hide, true); window.addEventListener("blur", hide); }
