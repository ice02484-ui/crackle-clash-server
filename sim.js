// Crackle Clash: shared match simulation.
// The server runs it authoritatively; the browser reuses the same code for movement prediction, bot matches and offline play.
'use strict';
const DT = 1 / 30, S = 34, N = 5, SQ3 = Math.sqrt(3);
const PR = 20;                                   // player radius
const ACC = 1150, DRAG = 4.2, DASH_DRAG = 1.3;   // default movement (arenas can override acc / drag)
const BR = 17, SH_T = 6, SHOCK_R = 125;           // bumper radius, shield seconds, shockwave radius
const DASH_V = 640, DASH_V_CH = 900, DASH_T = .16, DASH_CD = 1.1, DASH_BRAKE = .4;
const KNOCK = 140, KNOCK_CH = 420, STUN = .28;
const CRACK_T = 1.1;                             // a cracked tile falls after this
const WIN = 3, MAX_ROUNDS = 9, COUNT_T = 2.2, OVER_T = 1.9, FALL_T = .7;
const ERODE_START = 7, ERODE_EVERY = .36, ERODE_FAST_AT = 24, ERODE_FAST = .18;
const ORB_FIRST = 3.2, ORB_EVERY = 5.5;

/* ---------- hex arena (pointy-top axial coordinates) ---------- */
const TILES = [];
const W2 = 2 * N + 1, LUT = new Int16Array(W2 * W2).fill(-1);
for (let r = -N; r <= N; r++) for (let q = -N; q <= N; q++) {
  if (Math.abs(q + r) > N) continue;
  const ring = Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r));
  LUT[(q + N) * W2 + (r + N)] = TILES.length;
  TILES.push({ q, r, ring, x: S * SQ3 * (q + r / 2), y: S * 1.5 * r });
}
const NT = TILES.length;
const hd = (q, r, a, b) => Math.max(Math.abs(q - a), Math.abs(r - b), Math.abs(q - a + r - b));
const CORNERS = [[5, 0], [-5, 0], [0, 5], [0, -5], [5, -5], [-5, 5]];
const bump3 = [90, 210, 330].map(a => ({ x: Math.round(Math.cos(a * Math.PI / 180) * 108), y: Math.round(Math.sin(a * Math.PI / 180) * 108) }));
// Arena variants. Rotate between rounds (order comes from the match seed, so server and clients agree).
const ARENAS = [
  { id: 0, name: 'Classic', sub: 'Full hex floor', solid: () => true, drag: DRAG, acc: ACC, bumpers: [], safeMin: 6, tint: 0 },
  { id: 1, name: 'Donut', sub: 'Mind the hole!', solid: t => t.ring >= 2, drag: DRAG, acc: ACC, bumpers: [], safeMin: 5, tint: 1 },
  { id: 2, name: 'Crossroads', sub: 'Narrow bridges', solid: t => t.ring <= 2 || Math.min(Math.abs(t.q), Math.abs(t.r), Math.abs(t.q + t.r)) === 0 || (t.ring >= 4 && CORNERS.some(c => hd(t.q, t.r, c[0], c[1]) <= 2)), drag: DRAG, acc: ACC, bumpers: [], safeMin: 3, tint: 2 },
  { id: 3, name: 'Bumper Bay', sub: 'Bouncy posts', solid: () => true, drag: DRAG, acc: ACC, bumpers: bump3, safeMin: 6, tint: 3 },
  { id: 4, name: 'Ice Rink', sub: 'Slippery floor!', solid: () => true, drag: 1.7, acc: 520, bumpers: [], safeMin: 5, tint: 4 },
];
// Sumo: one big round platform for up to 11 players (no hex tiles); its edge crumbles inward over time
const SUMO_MAX = 11, SUMO_R0 = 430, SUMO_RMIN = 95, SUMO_SHRINK_AT = 6, SUMO_FAST_AT = 34, SUMO_MAXT = 80, SUMO_KB = 1.3;
const SUMO_ARENA = { id: 5, name: 'Sumo Ring', sub: 'Push everyone off!', solid: () => true, drag: DRAG, acc: ACC, bumpers: [], safeMin: 6, tint: 5, ring: true };
// deterministic arena order from the match seed (separate from the gameplay random numbers)
function arenaFor(seed, round, first) {
  let s = ((seed >>> 0) ^ 0x9E3779B9) >>> 0; const perm = [0, 1, 2, 3, 4];
  for (let i = 4; i > 0; i--) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; const j = (s >>> 8) % (i + 1); const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
  if (first != null) { const k = perm.indexOf(first); perm[k] = perm[0]; perm[0] = first; }
  return perm[(round - 1) % 5];
}
function applyArena(st) {
  if (st.mode === 'sumo') { st.ar = SUMO_ARENA; st.tiles.fill(0); st.tt.fill(0); st.dirty = true; st.ring = SUMO_R0; return; }
  st.ar = ARENAS[arenaFor(st.seed0, st.round, st.first)];
  for (let i = 0; i < NT; i++) st.tiles[i] = st.ar.solid(TILES[i]) ? 0 : 2;
  st.tt.fill(0); st.dirty = true;
}
function tileAt(x, y) {
  const fq = (SQ3 / 3 * x - y / 3) / S, fr = (2 / 3 * y) / S, fs = -fq - fr;
  let q = Math.round(fq), r = Math.round(fr), s = Math.round(fs);
  const dq = Math.abs(q - fq), dr = Math.abs(r - fr), ds = Math.abs(s - fs);
  if (dq > dr && dq > ds) q = -r - s; else if (dr > ds) r = -q - s;
  if (q < -N || q > N || r < -N || r > N) return -1;
  return LUT[(q + N) * W2 + (r + N)];
}
// true if a body standing at x,y would be on a tile that still holds (solid or cracking)
function solidAt(st, x, y) { if (st && st.ring) return x * x + y * y < st.ring * st.ring; const i = tileAt(x, y); return i >= 0 && st.tiles[i] !== 2; }

function rnd(st) { // mulberry32, state kept in the match so server and replays agree
  let t = (st.seed = (st.seed + 0x6D2B79F5) >>> 0);
  t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function mkPlayer(i) { return { x: 0, y: 0, vx: 0, vy: 0, f: 0, dt: 0, cd: 0, ch: 0, chd: 0, fall: 0, stun: 0, sh: 0, sw: 0 }; }

/* ---------- game modes: classic (knockout), tnt (TNT tag), hide (hide & seek) ---------- */
const MODES = ['classic', 'tnt', 'hide', 'sumo'];
const normMode = m => MODES.includes(m) ? m : 'classic';
const TNT_FUSE = 18, PASS_IMM = 3, HIDE_T = 60, SEEKER_VIS = 150, HIDER_VIS = 330;
const MODE_INFO = { classic: { name: 'Classic', win: WIN }, tnt: { name: 'TNT Tag', win: 2 }, hide: { name: 'Hide & Seek', win: 2 }, sumo: { name: 'Sumo', win: 1 } };
// hide & seek layout: solid walls + bushes (bushes hide the hider). Symmetric so both spawns are fair.
// houses: walls are a chain of small posts (h: 1) with two doors each; a hider inside is under the roof (unseen from outside)
const HIDE_HOUSES = [{ x: 0, y: -212, w: 132, h: 84, doors: 'se' }, { x: 0, y: 212, w: 132, h: 84, doors: 'nw' }];
const HOUSE_POSTS = [];
for (const H of HIDE_HOUSES) {
  const x0 = H.x - H.w / 2, x1 = H.x + H.w / 2, y0 = H.y - H.h / 2, y1 = H.y + H.h / 2;
  const side = (ax, ay, bx, by, door) => { const L = Math.hypot(bx - ax, by - ay), n = Math.round(L / 11);
    for (let k = 0; k <= n; k++) { const x = ax + (bx - ax) * k / n, y = ay + (by - ay) * k / n; if (door && Math.hypot(x - (ax + bx) / 2, y - (ay + by) / 2) < 34) continue; if (!HOUSE_POSTS.some(q => Math.hypot(q.x - x, q.y - y) < 4)) HOUSE_POSTS.push({ x: Math.round(x), y: Math.round(y), r: 8, h: 1 }); } };
  side(x0, y0, x1, y0, H.doors.includes('n')); side(x0, y1, x1, y1, H.doors.includes('s')); side(x0, y0, x0, y1, H.doors.includes('w')); side(x1, y0, x1, y1, H.doors.includes('e'));
}
const HIDE_WALLS = [[-95, -95, 20], [95, 95, 20], [95, -95, 20], [-95, 95, 20]].map(w => ({ x: w[0], y: w[1], r: w[2] })).concat(HOUSE_POSTS);
const HIDE_BUSHES = [[-235, -120], [235, 120], [-235, 120], [235, -120], [-120, 0], [120, 0], [-165, -195], [165, 195], [165, -195], [-165, 195]].map(b => ({ x: b[0], y: b[1], r: 33 }));
const inBush = (st, x, y) => st.bushes.some(b => Math.hypot(b.x - x, b.y - y) < b.r);
const inHouse = (st, x, y) => { const H = st.houses || []; for (let k = 0; k < H.length; k++) if (Math.abs(x - H[k].x) < H[k].w / 2 - 4 && Math.abs(y - H[k].y) < H[k].h / 2 - 4) return k; return -1; };
const roofHides = (st, a, b, d) => { const hb = inHouse(st, b.x, b.y); return hb >= 0 && inHouse(st, a.x, a.y) !== hb && d > 45; };
function segHitsCircle(x1, y1, x2, y2, cx, cy, r) {
  const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy; let t = l2 ? ((cx - x1) * dx + (cy - y1) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(x1 + dx * t - cx, y1 + dy * t - cy) < r;
}
// can player `viewer` see player `target`? (hide & seek: walls block sight, bushes hide the hider unless the seeker is very close)
function canSee(st, viewer, target) {
  if (st.mode !== 'hide' || viewer === target) return true;
  const a = st.p[viewer], b = st.p[target];
  if (a.fall > 0 || b.fall > 0) return true;
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  if (viewer === st.seeker) {   // the seeker only sees a small circle; walls and bushes hide the hider
    if (d > SEEKER_VIS) return false;
    if (st.walls.some(w => segHitsCircle(a.x, a.y, b.x, b.y, w.x, w.y, w.r))) return false;
    if (inBush(st, b.x, b.y) && d > 62) return false;
    if (roofHides(st, a, b, d)) return false;
  } else {                      // the hider sees much further, but not through walls
    if (d > HIDER_VIS) return false;
    if (st.walls.some(w => segHitsCircle(a.x, a.y, b.x, b.y, w.x, w.y, w.r))) return false;
  }
  return true;
}
function setupMode(st) {
  const md = st.mode;
  st.walls = md === 'hide' ? HIDE_WALLS : []; st.bushes = md === 'hide' ? HIDE_BUSHES : []; st.houses = md === 'hide' ? HIDE_HOUSES : [];
  if (md === 'classic' || md === 'sumo') return;
  if (md === 'tnt') {   // rotates through all arenas exactly like Classic (applyArena already ran for this round)
    st.holder = ((st.seed0 >>> 3) + st.round) & 1; st.fuse = TNT_FUSE; st.imm = 0;
  } else {
    st.ar = ARENAS[0]; for (let i = 0; i < NT; i++) st.tiles[i] = 0; st.tt.fill(0); st.dirty = true;
    st.seeker = ((st.seed0 >>> 3) + st.round) & 1; st.left = HIDE_T; st.caught = false;
  }
  for (const p of st.p) for (const w of st.walls) { const dx = p.x - w.x, dy = p.y - w.y, d = Math.hypot(dx, dy); if (d < PR + w.r) { p.y += (dy >= 0 ? 1 : -1) * (PR + w.r - d + 2); } }
}
// dash contact between the two players in the tag modes
function tagContact(st, dashing) {
  if (!dashing) return;
  if (st.mode === 'tnt') {
    if (st.imm > 0) return;
    st.holder = 1 - st.holder; st.imm = PASS_IMM; st.ev.push(['pass', st.holder]);
  } else if (st.mode === 'hide' && !st.caught) {
    st.caught = true; st.catchT = st.playT; st.ev.push(['caught', st.seeker, Math.round(st.playT * 10) / 10]);
  }
}
function endRound(st, w) { st.rw = w; st.ph = 'over'; st.pt = OVER_T; st.ev.push(['roundEnd', w]); }
function modeStep(st) {   // called each play step, after falls are known
  if (st.mode === 'sumo') return sumoStep(st);
  const f0 = st.p[0].fall, f1 = st.p[1].fall, fell = f0 >= FALL_T || f1 >= FALL_T;
  if (st.mode === 'tnt') {
    st.imm = Math.max(0, st.imm - DT);
    st.fuse -= DT;
    if (fell) { let w = -1; if (!(f0 > 0 && f1 > 0)) w = f0 > 0 ? 1 : 0; if (w >= 0) st.sc[w]++; endRound(st, w); return; }
    if (st.fuse <= 0) { st.fuse = 0; const w = 1 - st.holder; st.sc[w]++; st.ev.push(['boom', st.holder]); endRound(st, w); }
    return;
  }
  // hide
  st.left = Math.max(0, HIDE_T - st.playT);
  const seeker = st.seeker, hider = 1 - seeker;
  if (st.caught) { st.sc[seeker]++; st.catch[seeker] = Math.min(st.catch[seeker], st.playT); endRound(st, seeker); return; }
  if (fell) {   // falling off loses the round for whoever fell
    let w = -1; if (!(f0 > 0 && f1 > 0)) w = f0 > 0 ? 1 : 0; if (w >= 0) st.sc[w]++; endRound(st, w); return;
  }
  if (st.left <= 0) { st.sc[hider]++; st.ev.push(['survive', hider]); endRound(st, hider); }
}

// sumo: places are handed out as players drop (ties share a place); last one standing wins. Time cap: closest to the middle wins.
function sumoStep(st) {
  const P = st.p, n = P.length, newly = [];
  let alive = 0, sinking = 0;
  for (let i = 0; i < n; i++) {
    const p = P[i]; if (p.lhT > 0) p.lhT -= DT;
    if (p.fall > 0) { if (!st.place[i]) newly.push(i); if (p.fall < FALL_T) sinking++; } else alive++;
  }
  for (const i of newly) { const p = P[i], by = p.lhT > 0 && p.lh !== i ? p.lh : -1; st.place[i] = alive + 1; if (by >= 0) st.kos[by]++; st.ev.push(['out', i, alive + 1, by]); }
  const timeUp = st.playT >= SUMO_MAXT;
  if (!((alive <= 1 && !sinking) || timeUp)) return;
  let w = -1;
  if (timeUp && alive > 1) {
    const al = []; for (let i = 0; i < n; i++) if (!(P[i].fall > 0)) al.push(i);
    al.sort((x, y) => Math.hypot(P[x].x, P[x].y) - Math.hypot(P[y].x, P[y].y)); al.forEach((i, k) => { st.place[i] = k + 1; }); w = al[0];
  } else {
    w = P.findIndex(p => !(p.fall > 0));
    if (w < 0) { let b = 1e9; for (let i = 0; i < n; i++) if (st.place[i] < b) { b = st.place[i]; w = i; } for (let i = 0; i < n; i++) if (i !== w && st.place[i] === 1) st.place[i] = 2; }
  }
  st.place[w] = 1; st.sc[w] = 1; endRound(st, w);
}
function sumoShrink(st) {   // the edge crumbles inward: slow at first, faster later
  if (st.playT < SUMO_SHRINK_AT) return;
  st.ring = Math.max(SUMO_RMIN, st.ring - (st.playT > SUMO_FAST_AT ? 13 : 6.5) * DT);
}
const SPAWN_X = S * SQ3 * 3;
function placePlayers(st) {
  if (st.mode === 'sumo') {   // evenly around the ring, facing the middle
    const n = st.p.length, a0 = (st.seed0 % 360) * Math.PI / 180;
    st.p.forEach((p, i) => { Object.assign(p, mkPlayer(i)); const a = a0 + i / n * Math.PI * 2; p.x = Math.round(Math.cos(a) * SUMO_R0 * .62); p.y = Math.round(Math.sin(a) * SUMO_R0 * .62); p.f = a + Math.PI; });
    return;
  }
  st.p.forEach((p, i) => {
    Object.assign(p, mkPlayer(i));
    p.x = i ? SPAWN_X : -SPAWN_X; p.y = 0; p.f = i ? Math.PI : 0;
  });
}
function newMatch(seed, opts) {
  const md = normMode(opts && opts.mode), n = md === 'sumo' ? Math.max(2, Math.min(SUMO_MAX, (opts.n | 0) || SUMO_MAX)) : 2;
  const st = { mode: md, place: new Array(n).fill(0), kos: new Array(n).fill(0), ring: 0, seed: (seed >>> 0) || 1, seed0: (seed >>> 0) || 1, first: opts && opts.first != null ? opts.first : null, ar: ARENAS[0], tick: 0, ph: 'count', pt: COUNT_T, round: 1, sc: new Array(n).fill(0), p: Array.from({ length: n }, (_, i) => mkPlayer(i)),
    catch: [1e9, 1e9], caught: false, catchT: 0, tiles: new Uint8Array(NT), tt: new Float32Array(NT), orb: null, orbT: ORB_FIRST, et: 0, playT: 0, winner: -1, rw: -1, ev: [], dirty: true };
  applyArena(st); placePlayers(st); setupMode(st); return st;
}
function resetRound(st) {
  applyArena(st); st.orb = null; st.orbT = ORB_FIRST; st.et = 0; st.playT = 0; st.rw = -1;
  placePlayers(st); setupMode(st); st.ph = 'count'; st.pt = COUNT_T;
}
function crack(st, i) { if (i >= 0 && st.tiles[i] === 0) { st.tiles[i] = 1; st.tt[i] = CRACK_T; st.dirty = true; } }

// Moves one player for one step. Also used alone by the browser to predict its own player.
function movePlayer(st, p, inp, dt, ev) {
  if (p.fall > 0) { p.x += p.vx * dt * .5; p.y += p.vy * dt * .5; p.vx *= .9; p.vy *= .9; return; }
  let mx = 0, my = 0, dash = 0;
  if (inp && !(p.stun > 0)) { mx = +inp.mx || 0; my = +inp.my || 0; dash = inp.d ? 1 : 0; }
  const m = Math.hypot(mx, my); if (m > 1) { mx /= m; my /= m; }
  if (m > .2) p.f = Math.atan2(my, mx);
  if (dash && p.cd <= 0) {
    const dx = m > .2 ? mx / Math.min(1, m) : Math.cos(p.f), dy = m > .2 ? my / Math.min(1, m) : Math.sin(p.f);
    const dl = Math.hypot(dx, dy) || 1, sp = p.ch ? DASH_V_CH : DASH_V;
    p.vx = dx / dl * sp + p.vx * .2; p.vy = dy / dl * sp + p.vy * .2;
    p.f = Math.atan2(dy, dx); p.dt = DASH_T; p.cd = DASH_CD; p.chd = p.ch; p.ch = 0; if (p.sw === 1) p.sw = 2;
    if (ev) ev.push(['dash', st.p.indexOf(p), p.chd]);
  }
  const A = (st && st.ar) || ARENAS[0];
  p.vx += mx * A.acc * dt; p.vy += my * A.acc * dt;
  const k = Math.max(0, 1 - (p.dt > 0 ? DASH_DRAG : A.drag) * dt); p.vx *= k; p.vy *= k;
  p.x += p.vx * dt; p.y += p.vy * dt;
  const WL = st && st.walls; if (WL) for (let b = 0; b < WL.length; b++) {   // solid walls (hide & seek): block, no bounce
    const o = WL[b]; let dx = p.x - o.x, dy = p.y - o.y; const d = Math.hypot(dx, dy) || .01;
    if (d < PR + o.r) { dx /= d; dy /= d; p.x = o.x + dx * (PR + o.r); p.y = o.y + dy * (PR + o.r); const vn = p.vx * dx + p.vy * dy; if (vn < 0) { p.vx -= vn * dx; p.vy -= vn * dy; } }
  }
  for (let b = 0; b < A.bumpers.length; b++) {   // bouncy posts
    const o = A.bumpers[b]; let dx = p.x - o.x, dy = p.y - o.y; const d = Math.hypot(dx, dy) || .01;
    if (d < PR + BR) {
      dx /= d; dy /= d; p.x = o.x + dx * (PR + BR); p.y = o.y + dy * (PR + BR);
      const vn = p.vx * dx + p.vy * dy;
      if (vn < 380) { const out = Math.max(-vn * .9 + 60, 380) - vn; p.vx += dx * out; p.vy += dy * out; p.dt = 0; if (ev) ev.push(['bmp', b, Math.round(o.x), Math.round(o.y)]); }
    }
  }
  if (p.dt > 0 && p.dt - dt <= 0) { p.vx *= DASH_BRAKE; p.vy *= DASH_BRAKE; }   // dashes stop crisply
  p.dt = Math.max(0, p.dt - dt); p.cd = Math.max(0, p.cd - dt); p.stun = Math.max(0, p.stun - dt); p.sh = Math.max(0, p.sh - dt);
  if (p.dt <= 0) p.chd = 0;
}

function collide(st) {
  const n = st.p.length;
  if (n === 2) return collidePair(st, 0, 1);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) collidePair(st, i, j);
}
function collidePair(st, ia, ib) {
  const a = st.p[ia], b = st.p[ib];
  if (a.fall > 0 || b.fall > 0) return;
  let dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
  if (d >= PR * 2) return;
  if (d < 1e-4) { dx = 1; dy = 0; d = 1; }
  const nx = dx / d, ny = dy / d, ov = PR * 2 - d;
  a.x -= nx * ov / 2; a.y -= ny * ov / 2; b.x += nx * ov / 2; b.y += ny * ov / 2;
  const rv = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
  const tag = st.mode === 'tnt' || st.mode === 'hide';
  if (tag) {   // tag modes: bodies bump softly (little bounce) so a pass / catch does not launch the rival off the floor
    if (rv < 0) { const j = -(1 + .25) * rv / 2; a.vx -= j * nx; a.vy -= j * ny; b.vx += j * nx; b.vy += j * ny; }
    tagContact(st, a.dt > 0 || b.dt > 0); return;
  }
  if (rv >= 0) { if ((st.mode === 'tnt' || st.mode === 'hide') && (a.dt > 0 || b.dt > 0)) tagContact(st, true); return; }   // dashing into someone who moves away still tags
  const ma = (a.dt > 0 ? 2.2 : 1) * (a.sh > 0 ? 2 : 1), mb = (b.dt > 0 ? 2.2 : 1) * (b.sh > 0 ? 2 : 1);
  const j = -(1 + .9) * rv / (1 / ma + 1 / mb);
  a.vx -= j / ma * nx; a.vy -= j / ma * ny; b.vx += j / mb * nx; b.vy += j / mb * ny;
  let power = 0;
  // A (dashing) hits B. sx = +1 when B lies on the +normal side.
  const hit = (A, B, sx) => {
    if (B.sh > 0) { B.sh = 0; A.vx = -sx * nx * 300; A.vy = -sx * ny * 300; A.stun = .18; A.dt = 0; return 3; }   // shield soaks the hit and bounces the attacker
    const k = (A.chd ? KNOCK_CH : KNOCK) * (st.ring ? SUMO_KB : 1); B.lh = A === a ? ia : ib; B.lhT = 3; B.vx += sx * nx * k; B.vy += sx * ny * k; B.stun = STUN; A.vx *= .35; A.vy *= .35; A.dt = 0; return A.chd ? 2 : 1;
  };
  if (tag) { tagContact(st, a.dt > 0 || b.dt > 0); }
  else if (a.dt > 0 && !(b.dt > 0)) power = hit(a, b, 1);
  else if (b.dt > 0 && !(a.dt > 0)) power = hit(b, a, -1);
  else if (a.dt > 0 && b.dt > 0) {
    a.vx -= nx * 220; a.vy -= ny * 220; b.vx += nx * 220; b.vy += ny * 220; a.dt = b.dt = 0; a.stun = b.stun = STUN * .6; power = 1;
  }
  const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
  if (!st.ring && (power === 1 || power === 2)) { // hard hits crack the floor at the impact point (charged hits crack a whole patch)
    const c = tileAt(cx, cy); crack(st, c);
    if (power > 1 && c >= 0) for (let i = 0; i < NT; i++) if (Math.hypot(TILES[i].x - TILES[c].x, TILES[i].y - TILES[c].y) < S * 2) crack(st, i);
  }
  if (!tag) st.ev.push(['bump', Math.round(cx), Math.round(cy), power, Math.round(-rv)]);
}

// One fixed step for the whole match. ins = [input0, input1], each {mx, my, d} or null.
function step(st, ins) {
  st.tick++;
  const ev = st.ev;
  if (st.ph === 'count') {
    st.pt -= DT;
    if (st.pt <= 0) { st.ph = 'play'; st.pt = 0; ev.push(['go']); }
    return;
  }
  if (st.ph === 'end') return;
  tickTiles(st);
  if (st.ph === 'over') {
    for (const p of st.p) movePlayer(st, p, null, DT, null), (p.fall > 0 && (p.fall += DT));
    st.pt -= DT;
    if (st.pt <= 0) {
      if (matchOver(st)) {
        st.ph = 'end'; st.winner = finalWinner(st); ev.push(['end', st.winner]);
      } else { st.round++; resetRound(st); ev.push(['round', st.round, st.ar.id]); }
    }
    return;
  }
  // play
  st.playT += DT;
  const NP = st.p.length;
  for (let i = 0; i < NP; i++) movePlayer(st, st.p[i], ins && ins[i], DT, ev);
  collide(st);
  if (st.mode === 'sumo') sumoShrink(st);
  else if (st.playT > (st.mode === 'tnt' ? 13 : ERODE_START) && st.mode !== 'hide') {
    st.et -= DT;
    if (st.et <= 0) {
      st.et = st.playT > ERODE_FAST_AT ? ERODE_FAST : ERODE_EVERY;
      let best = -1, cand = [];
      for (let i = 0; i < NT; i++) if (st.tiles[i] === 0) { const r = TILES[i].ring; if (r > best) { best = r; cand = [i]; } else if (r === best) cand.push(i); }
      if (cand.length) crack(st, cand[Math.floor(rnd(st) * cand.length)]);
    }
  }
  // shockwave: armed by a pickup, fires when the dash it was used on ends (or hits)
  for (let i = 0; i < 2 && !st.ring; i++) {
    const p = st.p[i];
    if (p.sw === 2 && p.dt <= 0 && p.fall <= 0) {
      p.sw = 0; const o = st.p[1 - i], d = Math.hypot(o.x - p.x, o.y - p.y); let hitO = 0;
      if (o.fall <= 0 && d < SHOCK_R) {
        if (o.sh > 0) { o.sh = 0; hitO = 2; }
        else { const k = 330 * (1 - .45 * d / SHOCK_R) / (d || 1); o.vx += (o.x - p.x) * k; o.vy += (o.y - p.y) * k; o.stun = .3; o.dt = 0; hitO = 1; }
      }
      for (let t = 0; t < NT; t++) { const dd = Math.hypot(TILES[t].x - p.x, TILES[t].y - p.y); if (dd > 30 && dd < 100) crack(st, t); }
      ev.push(['shock', Math.round(p.x), Math.round(p.y), i, hitO]);
    }
  }
  // pickups: 0 mega-dash orb, 1 shield, 2 shockwave
  if (st.mode && st.mode !== 'classic') { st.orb = null; }   // no pickups in the tag modes
  else if (st.orb) {
    if (!solidAt(st, st.orb.x, st.orb.y)) { st.orb = null; st.orbT = ORB_EVERY / 2; }
    else for (let i = 0; i < 2; i++) {
      const p = st.p[i], k = st.orb.k;
      if (p.fall <= 0 && canTake(p, k) && Math.hypot(p.x - st.orb.x, p.y - st.orb.y) < PR + 14) {
        if (k === 0) p.ch = 1; else if (k === 1) p.sh = SH_T; else p.sw = 1;
        st.orb = null; st.orbT = ORB_EVERY; ev.push(['orb', i, k]); break;
      }
    }
  } else {
    st.orbT -= DT;
    if (st.orbT <= 0) {
      const cand = [], bp = st.ar.bumpers;
      for (let i = 0; i < NT; i++) if (st.tiles[i] === 0 && TILES[i].ring <= 3 && st.p.every(p => Math.hypot(p.x - TILES[i].x, p.y - TILES[i].y) > 90) && bp.every(b => Math.hypot(b.x - TILES[i].x, b.y - TILES[i].y) > 50)) cand.push(i);
      if (cand.length) { const t = TILES[cand[Math.floor(rnd(st) * cand.length)]]; const r = rnd(st); st.orb = { x: t.x, y: t.y, k: r < .38 ? 0 : r < .69 ? 1 : 2 }; ev.push(['orbSpawn', st.orb.k]); }
      st.orbT = 1;
    }
  }
  // falls
  for (let i = 0; i < NP; i++) {
    const p = st.p[i];
    if (p.fall > 0) p.fall += DT;
    else if (p.dt <= 0 && !solidAt(st, p.x, p.y)) { p.fall = DT; p.dt = 0; ev.push(['fall', i]); }
  }
  if (st.mode && st.mode !== 'classic') { modeStep(st); return; }
  const f0 = st.p[0].fall, f1 = st.p[1].fall;
  if (f0 >= FALL_T || f1 >= FALL_T) {
    let w = -1;
    if (f0 > 0 && f1 > 0) w = -1; else w = f0 > 0 ? 1 : 0;
    if (w >= 0) st.sc[w]++;
    st.rw = w; st.ph = 'over'; st.pt = OVER_T; ev.push(['roundEnd', w]);
  }
}
function matchOver(st) {
  if (st.mode === 'sumo') return true;   // one round: last one standing
  if (st.mode === 'hide') {   // always two rounds (one per role); a 2-0 lead ends it
    if (st.round >= 2) return true;
    return false;
  }
  const need = st.mode === 'tnt' ? 2 : WIN;
  return Math.max(st.sc[0], st.sc[1]) >= need || st.round >= (st.mode === 'tnt' ? 3 : MAX_ROUNDS);
}
// final winner incl. hide & seek tie-break: fastest catch wins (Infinity = never caught)
function finalWinner(st) {
  if (st.mode === 'sumo') return st.rw;
  if (st.sc[0] !== st.sc[1]) return st.sc[0] > st.sc[1] ? 0 : 1;
  if (st.mode === 'hide' && st.catch[0] !== st.catch[1]) return st.catch[0] < st.catch[1] ? 0 : 1;
  return -1;
}
function canTake(p, k) { return k === 0 ? !p.ch : k === 1 ? !(p.sh > 0) : !p.sw; }
function tickTiles(st) {
  for (let i = 0; i < NT; i++) if (st.tiles[i] === 1) { st.tt[i] -= DT; if (st.tt[i] <= 0) { st.tiles[i] = 2; st.dirty = true; } }
}

/* ---------- compact network snapshot ---------- */
const r1 = v => Math.round(v * 10) / 10;
function packPlayer(p) { return [r1(p.x), r1(p.y), r1(p.vx), r1(p.vy), Math.round(p.f * 100) / 100, r1(p.dt * 100) / 100, Math.round(p.cd * 100) / 100, p.ch, p.chd, Math.round(p.fall * 100) / 100, Math.round(p.stun * 100) / 100, Math.round(p.sh * 100) / 100, p.sw]; }
function unpackPlayer(p, a) { p.x = a[0]; p.y = a[1]; p.vx = a[2]; p.vy = a[3]; p.f = a[4]; p.dt = a[5]; p.cd = a[6]; p.ch = a[7]; p.chd = a[8]; p.fall = a[9]; p.stun = a[10]; p.sh = a[11] || 0; p.sw = a[12] || 0; return p; }
function tilesStr(st) { let s = ''; for (let i = 0; i < NT; i++) s += st.tiles[i]; return s; }


/* ---------- bots for the tag modes ---------- */
// hide & seek navigation graph for the hider bot: 6 outer lanes (outside the wall ring, between the walls), 2 spots in each of the 4 inner pockets, plus the bushes
const HIDE_NODES = (() => {
  const out = [], gaps = [30, 90, 150, 210, 270, 330];
  const add = (x, y) => out.push([x, y]);
  for (const g of gaps) add(Math.cos(g * Math.PI / 180) * 215, Math.sin(g * Math.PI / 180) * 215);
  for (const g of [60, 120, 240, 300]) for (const r of [72, 112]) add(Math.cos(g * Math.PI / 180) * r, Math.sin(g * Math.PI / 180) * r);
  for (const b of HIDE_BUSHES) add(b.x, b.y);
  for (const H of HIDE_HOUSES) {   // inside (2 spots) + both sides of each door
    add(H.x - 32, H.y); add(H.x + 32, H.y);
    for (const dr of H.doors) { const v = { n: [0, -1], s: [0, 1], w: [-1, 0], e: [1, 0] }[dr], ex = H.w / 2, ey = H.h / 2; const bx = H.x + v[0] * ex, by = H.y + v[1] * ey; add(bx - v[0] * 24, by - v[1] * 24); add(bx + v[0] * 30, by + v[1] * 30); }
  }
  return out;
})();
const hSegWall = (x1, y1, x2, y2) => HIDE_WALLS.some(w => segHitsCircle(x1, y1, x2, y2, w.x, w.y, w.r + PR * .6));
const NH = HIDE_NODES.length, HIDE_BLK = new Uint8Array(NH * NH);   // static walls: node-to-node blocking computed once
for (let u = 0; u < NH; u++) for (let v = 0; v < NH; v++) HIDE_BLK[u * NH + v] = hSegWall(HIDE_NODES[u][0], HIDE_NODES[u][1], HIDE_NODES[v][0], HIDE_NODES[v][1]) ? 1 : 0;
// shortest route (node graph) from (sx,sy) to (gx,gy) that avoids walls, preferring to keep walls between the route and the seeker `sk`
function hidePath(sx, sy, gx, gy, sk) {
  const nodes = HIDE_NODES.concat([[sx, sy], [gx, gy]]), S0 = nodes.length - 2, G0 = nodes.length - 1, n = nodes.length;
  const dist = new Array(n).fill(1e9), prev = new Array(n).fill(-1), done = new Array(n).fill(false); dist[S0] = 0;
  for (let it = 0; it < n; it++) {
    let u = -1; for (let k = 0; k < n; k++) if (!done[k] && (u < 0 || dist[k] < dist[u])) u = k;
    if (u < 0 || dist[u] >= 1e9) break; done[u] = true;
    for (let v = 0; v < n; v++) {
      if (done[v] || v === u) continue;
      const a = nodes[u], b = nodes[v]; if (u < NH && v < NH ? HIDE_BLK[u * NH + v] : hSegWall(a[0], a[1], b[0], b[1])) continue;
      let c = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (sk) { const ds = Math.hypot((a[0] + b[0]) / 2 - sk.x, (a[1] + b[1]) / 2 - sk.y); if (ds < 130) c += (130 - ds) * 6; }
      if (dist[u] + c < dist[v]) { dist[v] = dist[u] + c; prev[v] = u; }
    }
  }
  if (dist[G0] >= 1e9) return [[gx, gy]];
  const path = []; for (let v = G0; v >= 0 && v !== S0; v = prev[v]) path.push(nodes[v]);
  return path.reverse();
}
// would the seeker `sk` see a hider standing at (x,y)? (same rules as canSee, for a hypothetical position)
function seenAt(st, sk, x, y) {
  const d = Math.hypot(x - sk.x, y - sk.y);
  if (d > SEEKER_VIS) return false;
  if (st.walls.some(w => segHitsCircle(sk.x, sk.y, x, y, w.x, w.y, w.r))) return false;
  if (inBush(st, x, y) && d > 62) return false;
  if (roofHides(st, sk, { x, y }, d)) return false;
  return true;
}
// hider bot: choose a hiding spot (bush preferred) to sneak to, with a route through the wall gaps that stays out of the seeker's sight
function planSneak(st, me, op, mem) {
  let bs = -1e9, best = null;
  const sv = Math.hypot(op.vx, op.vy), sk = sv > 60 ? { x: op.x + op.vx * .7, y: op.y + op.vy * .7 } : op;   // where the seeker is heading
  for (let k = 0; k < HIDE_NODES.length; k++) {
    const n = HIDE_NODES[k];
    const dn = Math.hypot(n[0] - me.x, n[1] - me.y); if (dn < 40) continue;
    const bush = inBush(st, n[0], n[1]);
    const path = hidePath(me.x, me.y, n[0], n[1], null);
    let vis = 0, samples = 0, close = 0, px = me.x, py = me.y;
    for (const q of path) {
      for (let f = 1; f <= 4; f++) {
        const x = px + (q[0] - px) * f / 4, y = py + (q[1] - py) * f / 4; samples++;
        if (seenAt(st, op, x, y) || seenAt(st, sk, x, y)) vis++;
        if (Math.min(Math.hypot(x - op.x, y - op.y), Math.hypot(x - sk.x, y - sk.y)) < 90) close++;
      }
      px = q[0]; py = q[1];
    }
    const dsk = Math.min(Math.hypot(n[0] - op.x, n[1] - op.y), Math.hypot(n[0] - sk.x, n[1] - sk.y));
    let sc = (bush ? 150 : 0) + dsk * .9 - dn * .3 - (vis / Math.max(1, samples)) * 900 - close * 150;
    if (Math.hypot(n[0], n[1]) > 275) sc -= 60;
    if (sc > bs) { bs = sc; best = { k, path }; }
  }
  mem.sneak = best ? best.path.slice() : [];
  mem.sneaking = true;
}
const angDiff = (a, b) => { let d = a - b; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };
// 16 candidate directions; pick the one that best matches the goal and stays on solid floor (steering / obstacle avoidance)
// Tile graph (6 neighbours) + shortest path over solid tiles. Used by the TNT bot to go around holes / gaps.
const TILE_NB = TILES.map(t => [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]].map(d => TILES.findIndex(u => u.q === t.q + d[0] && u.r === t.r + d[1])).filter(i => i >= 0));
function tileSolid(st, i) { return i >= 0 && st.tiles[i] !== 2; }
function tilePath(st, from, to) {   // BFS; returns list of tile indices from `from` to `to`, or null
  if (from < 0 || to < 0) return null;
  if (from === to) return [from];
  const prev = new Int16Array(NT).fill(-2); prev[from] = -1; const q = [from];
  for (let h = 0; h < q.length; h++) {
    const c = q[h];
    for (const n of TILE_NB[c]) if (prev[n] === -2 && tileSolid(st, n)) { prev[n] = c; if (n === to) { const out = [n]; let k = c; while (k >= 0) { out.push(k); k = prev[k]; } return out.reverse(); } q.push(n); }
  }
  return null;
}
// true if every point on the segment (with a small margin for the body) is on solid floor
function segSolid(st, x0, y0, x1, y1) {
  const d = Math.hypot(x1 - x0, y1 - y0), n = Math.max(1, Math.ceil(d / 10));
  for (let k = 0; k <= n; k++) { const x = x0 + (x1 - x0) * k / n, y = y0 + (y1 - y0) * k / n; if (!solidAt(st, x, y)) return false; }
  return true;
}
function safeTileNear(st, x, y) {   // closest solid tile (prefer tiles whose neighbours are solid too)
  let best = -1, bs = -1e9;
  for (let i = 0; i < NT; i++) {
    if (st.tiles[i] === 2) continue;
    const t = TILES[i]; let nb = 0; for (const n of TILE_NB[i]) if (st.tiles[n] !== 2) nb++;
    let sc = nb * 25 - Math.hypot(t.x - x, t.y - y) - (st.tiles[i] === 1 ? 30 : 0);
    if (sc > bs) { bs = sc; best = i; }
  }
  return best;
}
function steer(st, me, gx, gy, look = 70) {
  const ga = Math.atan2(gy - me.y, gx - me.x); let best = null, bs = -1e9;
  for (let k = 0; k < 16; k++) {
    const a = k * Math.PI / 8; let clear = 0;
    for (let r = 22; r <= look; r += 16) {
      const x = me.x + Math.cos(a) * r, y = me.y + Math.sin(a) * r, ti = tileAt(x, y);
      if (ti < 0 || st.tiles[ti] === 2) break;
      if (st.walls && st.walls.some(w => Math.hypot(w.x - x, w.y - y) < w.r + PR * .8)) break;
      clear = r;
    }
    const sc = Math.cos(angDiff(a, ga)) * 100 + clear * .9;
    if (sc > bs) { bs = sc; best = a; }
  }
  return best;
}
function edgeDanger(st, me) {
  const ti = tileAt(me.x, me.y); if (ti < 0 || st.tiles[ti] !== 0) return true;
  const sp = Math.hypot(me.vx, me.vy); if (sp < 40) return false;
  const va = Math.atan2(me.vy, me.vx);
  for (let r = 20; r <= Math.min(150, sp * .45 + 20); r += 20) { const t = tileAt(me.x + Math.cos(va) * r, me.y + Math.sin(va) * r); if (t < 0 || st.tiles[t] === 2) return true; }
  return false;
}
function modeBot(st, i, skill, mem) {
  const me = st.p[i], op = st.p[1 - i], out = mem.out || (mem.out = { mx: 0, my: 0, d: 0 });
  out.d = 0;
  if (st.ph !== 'play' || me.fall > 0) { out.mx = out.my = 0; return out; }
  mem.t = (mem.t || 0) + DT;
  let tx, ty, wantDash = false, flee = false;
  if (st.mode === 'tnt') {
    const holding = st.holder === i;
    const d = Math.hypot(op.x - me.x, op.y - me.y);
    if (holding) {   // chase: aim slightly ahead of the rival
      tx = op.x + op.vx * .18; ty = op.y + op.vy * .18;
      if (d < 130 && me.cd <= 0 && st.imm <= 0 && rnd(st) < .5 + skill * .5) wantDash = true;
    } else {         // flee: away from the holder, toward the middle if near the edge
      flee = true;
      let ax = me.x - op.x, ay = me.y - op.y; const al = Math.hypot(ax, ay) || 1; ax /= al; ay /= al;
      const rr = Math.hypot(me.x, me.y);
      if (rr > 150) { ax -= me.x / rr * 1.1; ay -= me.y / rr * 1.1; }
      tx = me.x + ax * 120; ty = me.y + ay * 120;
      if (d < 120 && me.cd <= 0 && rnd(st) < skill * .35) wantDash = true;   // dash away
    }
  } else {
    // hide & seek
    if (i === st.seeker) {
      const sees = canSee(st, i, 1 - i);
      if (sees) { mem.lx = op.x; mem.ly = op.y; mem.seen = mem.t; }
      const SP = st.bushes.concat(st.houses.map(h => ({ x: h.x, y: h.y, r: 30 })));
      if (mem.sr !== st.round) { mem.sr = st.round; mem.vis = new Array(SP.length).fill(-99); mem.tgt = null; mem.lx = null; }
      SP.forEach((b, k) => { if (Math.hypot(b.x - me.x, b.y - me.y) < 150 && !st.walls.some(w => segHitsCircle(me.x, me.y, b.x, b.y, w.x, w.y, w.r))) mem.vis[k] = mem.t; });
      const d = Math.hypot(op.x - me.x, op.y - me.y);
      if (sees) {
        tx = op.x + op.vx * .15; ty = op.y + op.vy * .15;
        if (d < 140 && me.cd <= 0 && rnd(st) < .5 + skill * .5) wantDash = true;
      } else {
        // go to last seen spot, else search the bush that has gone unchecked the longest (systematic search)
        if (mem.lx != null && Math.hypot(mem.lx - me.x, mem.ly - me.y) > 30 && mem.t - mem.seen < 6) { tx = mem.lx; ty = mem.ly; }
        else {
          const arrived = mem.tgt != null && Math.hypot(SP[mem.tgt].x - me.x, SP[mem.tgt].y - me.y) < 40;
          if (mem.tgt == null || arrived) {
            let bs = -1e9, bi = 0;
            for (let k = 0; k < SP.length; k++) {
              if (k === mem.tgt && arrived) continue;
              const b = SP[k], dm = Math.hypot(b.x - me.x, b.y - me.y);
              const sc = rnd(st) * 400 - dm * .3 - (k >= st.bushes.length ? 120 : 0);   // casual search: wanders between bushes
              if (sc > bs) { bs = sc; bi = k; }
            }
            mem.tgt = bi;
          }
          tx = SP[mem.tgt].x; ty = SP[mem.tgt].y;
        }
      }
      if (hSegWall(me.x, me.y, tx, ty)) {   // a house wall is in the way: walk round to the door
        const pth = hidePath(me.x, me.y, tx, ty, null); const nx = pth.find(q => Math.hypot(q[0] - me.x, q[1] - me.y) > 18); if (nx) { tx = nx[0]; ty = nx[1]; }
      }
    } else {
      // hider: hide in the bush farthest from the seeker; when the seeker closes in, sneak to another bush through the gaps in the wall ring (keeps walls between them)
      const d = Math.hypot(op.x - me.x, op.y - me.y);
      const hidden = !canSee(st, 1 - i, i);
      const G = HIDE_BUSHES;
      if (!mem.plan) mem.plan = [];
      const score = (k, from) => {
        const b = G[k], ds = Math.hypot(b.x - op.x, b.y - op.y), dm = Math.hypot(b.x - from.x, b.y - from.y);
        let sc = ds * 1.4 - dm * .3;
        if (st.walls.some(w => segHitsCircle(op.x, op.y, b.x, b.y, w.x, w.y, w.r))) sc += 70;
        if (segHitsCircle(from.x, from.y, b.x, b.y, op.x, op.y, 90)) sc -= 600;
        if (Math.hypot(b.x, b.y) > 250) sc -= 40;
        return sc;
      };
      const pick = (keep) => { let bs = -1e9, bi = keep ? mem.tgt : -1; for (let k = 0; k < G.length; k++) { if (!keep && k === mem.tgt) continue; const sc = score(k, me) + (keep && k === mem.tgt ? 30 : 0); if (sc > bs) { bs = sc; bi = k; } } mem.tgt = bi; mem.plan = hidePath(me.x, me.y, G[bi].x, G[bi].y, op); };
      if (mem.tgt == null) pick(true);
      const nearBush = (x, y) => G.findIndex(b => Math.hypot(b.x - x, b.y - y) < 30);
      if (mem.hr !== st.round) { mem.hr = st.round; mem.spot = null; mem.spotPath = null; mem.cool = 0; }
      mem.cool = (mem.cool || 0) - DT;
      // choose / refresh a hiding spot: bush preferred, hidden from the seeker (and from where the seeker is heading), reachable by a hidden route
      const pickSpot = (away) => {
        const sv = Math.hypot(op.vx, op.vy), sk = sv > 60 ? { x: op.x + op.vx * .8, y: op.y + op.vy * .8 } : op;
        let bs = -1e9, best = null, bp = null;
        for (let k = 0; k < HIDE_NODES.length; k++) {
          const n = HIDE_NODES[k], dn = Math.hypot(n[0] - me.x, n[1] - me.y);
          if (dn < (away ? 90 : 30) || Math.hypot(n[0], n[1]) > 272) continue;
          if (seenAt(st, op, n[0], n[1]) || seenAt(st, sk, n[0], n[1])) continue;
          const bush = inBush(st, n[0], n[1]) || inHouse(st, n[0], n[1]) >= 0;
          const path = hidePath(me.x, me.y, n[0], n[1], null);
          let vis = 0, samples = 0, close = 0, px = me.x, py = me.y;
          for (const q of path) {
            for (let f = 1; f <= 4; f++) { const x = px + (q[0] - px) * f / 4, y = py + (q[1] - py) * f / 4; samples++; if (seenAt(st, op, x, y) || seenAt(st, sk, x, y)) vis++; if (Math.min(Math.hypot(x - op.x, y - op.y), Math.hypot(x - sk.x, y - sk.y)) < 80) close++; }
            px = q[0]; py = q[1];
          }
          const dsk = Math.min(Math.hypot(n[0] - op.x, n[1] - op.y), Math.hypot(n[0] - sk.x, n[1] - sk.y));
          const sc = (bush ? 200 : 0) + dsk * .8 - dn * .5 - (vis / Math.max(1, samples)) * 600 - close * 150;
          if (sc > bs) { bs = sc; best = n; bp = path; }
        }
        mem.spot = best; mem.spotPath = bp ? bp.slice() : []; mem.cool = .8;
      };
      const here = inBush(st, me.x, me.y) || inHouse(st, me.x, me.y) >= 0;
      if (hidden && here && d > 215) { mem.reloc = false; out.mx = out.my = 0; return out; }   // safely hidden in a bush: stay put
      if (hidden && here && !mem.reloc) { mem.reloc = true; pickSpot(true); }   // the seeker is closing in: slip away to another hiding spot while still unseen
      const spotBad = !mem.spot || seenAt(st, op, mem.spot[0], mem.spot[1]);
      if ((spotBad && mem.cool <= 0) || (mem.spot && Math.hypot(mem.spot[0] - me.x, mem.spot[1] - me.y) < 16 && !here)) pickSpot();
      if (mem.spotPath) while (mem.spotPath.length && Math.hypot(mem.spotPath[0][0] - me.x, mem.spotPath[0][1] - me.y) < 18) mem.spotPath.shift();
      if (mem.spotPath && mem.spotPath.length) { tx = mem.spotPath[0][0]; ty = mem.spotPath[0][1]; }
      else if (mem.spot) { tx = mem.spot[0]; ty = mem.spot[1]; }
      else { let ax = me.x - op.x, ay = me.y - op.y; const al = Math.hypot(ax, ay) || 1; tx = me.x + ax / al * 140; ty = me.y + ay / al * 140; }
      if (hidden && here && mem.spot && Math.hypot(mem.spot[0] - me.x, mem.spot[1] - me.y) < 16) { out.mx = out.my = 0; return out; }
      if (!hidden && me.cd <= 0 && d < 150 && rnd(st) < .4 + skill * .5) wantDash = true;
    }
  }
  // survival first: if sliding toward an edge, brake / head inward
  if (edgeDanger(st, me)) { const rr = Math.hypot(me.x, me.y) || 1; tx = me.x - me.x / rr * 150; ty = me.y - me.y / rr * 150; wantDash = false;
    if (st.mode === 'tnt' && !solidAt(st, 0, 0)) { const sv = safeTileNear(st, me.x, me.y); if (sv >= 0) { tx = TILES[sv].x; ty = TILES[sv].y; } } }   // donut: the middle is a hole
  if (st.mode === 'tnt' && st.holder === i) {   // the TNT holder must not chase the rival off the edge: aim at a point that is safely inside
    const rr = Math.hypot(tx, ty); if (rr > 175) { tx *= 175 / rr; ty *= 175 / rr; }
    if (wantDash) { const dl = Math.hypot(op.x - me.x, op.y - me.y) || 1; const ex = me.x + (op.x - me.x) / dl * 130, ey = me.y + (op.y - me.y) / dl * 130; const t = tileAt(ex, ey); if (t < 0 || st.tiles[t] !== 0) wantDash = false; }
  }
  if (st.mode === 'tnt') {   // arenas with holes / gaps: follow a path over solid tiles and brake before holes
    const myT = tileAt(me.x, me.y);
    // 1) momentum: if we keep sliding the way we move we leave the floor -> steer to the safest reachable tile instead
    const sp0 = Math.hypot(me.vx, me.vy);
    if (st.ar.id === 2 && sp0 > 30 && myT >= 0) {
      const va = Math.atan2(me.vy, me.vx), look = Math.min(170, sp0 * .55 + 30);
      let bad = false;
      for (let r = 12; r <= look; r += 12) if (!solidAt(st, me.x + Math.cos(va) * r, me.y + Math.sin(va) * r)) { bad = true; break; }
      if (bad) { const sv = safeTileNear(st, me.x, me.y); if (sv >= 0) { tx = TILES[sv].x; ty = TILES[sv].y; wantDash = false; } }
    }
    // 2) route: if the straight line to the goal crosses a hole, aim at the next tile of the shortest solid path
    if (!tileSolid(st, tileAt(tx, ty))) {   // goal is off the floor: pull it back to the last solid point on the way there
      const gx = tx - me.x, gy = ty - me.y, gl = Math.hypot(gx, gy) || 1; let lx = me.x, ly = me.y;
      for (let r = 8; r <= gl; r += 8) { const x = me.x + gx / gl * r, y = me.y + gy / gl * r; if (!solidAt(st, x, y)) break; lx = x; ly = y; }
      tx = lx; ty = ly;
    }
    if (!segSolid(st, me.x, me.y, tx, ty)) {   // the straight line crosses a hole / gap: route around it
      const goal = tileAt(tx, ty);
      const path = tilePath(st, myT, goal);
      if (path && path.length > 1) {
        let k = 1; while (k + 1 < path.length && segSolid(st, me.x, me.y, TILES[path[k + 1]].x, TILES[path[k + 1]].y)) k++;
        tx = TILES[path[k]].x; ty = TILES[path[k]].y;
      }
    }
  }
  const a = steer(st, me, tx, ty);
  out.mx = Math.cos(a); out.my = Math.sin(a);
  if (st.mode === 'tnt' && st.ar.drag < 3) {   // ice: brake if our momentum would carry us off the floor (longer look-ahead on slippery ice)
    const sp = Math.hypot(me.vx, me.vy), coast = sp / st.ar.drag;
    if (sp > 60 && !out.d) {
      const va = Math.atan2(me.vy, me.vx), look = Math.min(st.ar.drag < 3 ? 220 : 110, coast * .9 + 20);
      let bad = false;
      for (let r = 14; r <= look; r += 14) if (!solidAt(st, me.x + Math.cos(va) * r, me.y + Math.sin(va) * r)) { bad = true; break; }
      if (bad) { out.mx = -me.vx / sp; out.my = -me.vy / sp; wantDash = false; }
    }
  }
  if (wantDash && me.cd <= 0) {
    const dl = Math.hypot(tx - me.x, ty - me.y) || 1, reach = 150;
    let safe = true; for (let k = .4; k <= 1.01; k += .3) { const t = tileAt(me.x + (tx - me.x) / dl * reach * k, me.y + (ty - me.y) / dl * reach * k); if (t < 0 || st.tiles[t] === 2) safe = false; }
    if (safe && !flee || (safe && flee)) { out.mx = (tx - me.x) / dl; out.my = (ty - me.y) / dl; out.d = 1; }
  }
  return out;
}

/* ---------- bot opponent ---------- */
// skill 0..1. mem is per-bot scratch state. Returns {mx, my, d}.
// sumo bot: pick a rival (near + close to the edge), get behind it relative to the middle and dash it outward; never dash off the edge
function sumoBot(st, i, skill, mem) {
  const me = st.p[i], P = st.p, out = mem.out || (mem.out = { mx: 0, my: 0, d: 0 });
  out.d = 0;
  if (st.ph !== 'play' || me.fall > 0) { out.mx = out.my = 0; return out; }
  mem.t = (mem.t || 0) + DT;
  if (mem.wob == null) { mem.wob = rnd(st) * 6; mem.think = 0; mem.tg = -1; mem.aim = 0; mem.rtAt = 0; }
  mem.think -= DT; if (mem.think > 0) return out;
  mem.think = (.05 + (1 - skill) * .13) * (.6 + rnd(st) * .8);
  const R = st.ring, rm = Math.hypot(me.x, me.y) || 1;
  if (mem.tg < 0 || P[mem.tg].fall > 0 || mem.t > mem.rtAt) {
    let bs = -1e9; mem.tg = -1;
    for (let j = 0; j < P.length; j++) { if (j === i || P[j].fall > 0) continue; const o = P[j]; const sc = -Math.hypot(o.x - me.x, o.y - me.y) + Math.hypot(o.x, o.y) * .5 + rnd(st) * 90; if (sc > bs) { bs = sc; mem.tg = j; } }
    mem.rtAt = mem.t + 1 + rnd(st) * 1.5;
  }
  let tx = me.x * .5, ty = me.y * .5, dash = false;
  if (mem.tg >= 0) {
    const o = P[mem.tg], ro = Math.hypot(o.x, o.y) || 1, ex = o.x / ro, ey = o.y / ro, dO = Math.hypot(o.x - me.x, o.y - me.y) || 1;
    tx = o.x - ex * (48 + (1 - skill) * 25); ty = o.y - ey * (48 + (1 - skill) * 25);
    const align = ((o.x - me.x) * ex + (o.y - me.y) * ey) / dO;
    if (dO < 120 + skill * 50 && me.cd <= 0 && (align > .45 - skill * .3 || ro > R - 70) && rnd(st) < .3 + skill * .5) { tx = o.x + o.vx * .1; ty = o.y + o.vy * .1; dash = true; mem.aim = (rnd(st) - .5) * (1 - skill) * .8; }
    else if (dO < 60) { tx = o.x; ty = o.y; }
  }
  for (let j = 0; j < P.length; j++) {   // dodge a rival dashing at us (sidestep toward the middle)
    const o = P[j]; if (j === i || !(o.dt > 0) || o.fall > 0) continue;
    const dx = me.x - o.x, dy = me.y - o.y, d = Math.hypot(dx, dy) || 1;
    if (d < 150 && (o.vx * dx + o.vy * dy) / d > 300 && rnd(st) < skill * .8) { let px = -dy / d, py = dx / d; if (px * me.x + py * me.y > 0) { px = -px; py = -py; } tx = me.x + px * 90; ty = me.y + py * 90; dash = me.cd <= 0 && rnd(st) < skill * .4; mem.aim = 0; break; }
  }
  const vOut = (me.vx * me.x + me.vy * me.y) / rm;
  if (rm > R - 70 || rm + Math.max(0, vOut) * .45 > R - 28) { tx = me.x * .3; ty = me.y * .3; dash = false; }   // edge: back to the middle
  const tr = Math.hypot(tx, ty); if (tr > R - 50 && !dash) { tx *= (R - 50) / tr; ty *= (R - 50) / tr; }
  const dx = tx - me.x, dy = ty - me.y, dl = Math.hypot(dx, dy);
  if (dl > 4) { const a = Math.atan2(dy, dx) + (dash ? mem.aim : Math.sin(mem.t * 1.7 + mem.wob) * .15 * (1 - skill)); out.mx = Math.cos(a) * Math.min(1, dl / 40); out.my = Math.sin(a) * Math.min(1, dl / 40); }
  else out.mx = out.my = 0;
  if (dash) {
    const ml = Math.hypot(out.mx, out.my) || 1, reach = me.ch ? 220 : 150, ex = me.x + out.mx / ml * reach, ey = me.y + out.my / ml * reach;
    if (ex * ex + ey * ey < (R - 30) * (R - 30)) out.d = 1;
  }
  return out;
}
function botInput(st, i, skill, mem) {
  if (st.mode === 'sumo') return sumoBot(st, i, skill, mem);
  if (st.mode && st.mode !== 'classic') return modeBot(st, i, skill, mem);
  const me = st.p[i], op = st.p[1 - i];
  mem.t = (mem.t || 0) + DT;
  if (!mem.hist) { mem.hist = []; mem.aimErr = 0; mem.nextThink = 0; mem.safe = -1; mem.out = { mx: 0, my: 0, d: 0 }; mem.wob = rnd(st) * 6; }
  mem.hist.push([op.x, op.y, op.vx, op.vy, op.dt]);
  const lag = Math.round((.32 - .2 * skill) / DT);         // reaction time 120-320 ms
  while (mem.hist.length > lag + 1) mem.hist.shift();
  const seen = mem.hist[0];
  const out = mem.out; out.d = 0;
  if (st.ph !== 'play' || me.fall > 0) { out.mx = out.my = 0; return out; }
  mem.nextThink -= DT;
  if (mem.nextThink > 0) return out;                        // humans don't change their mind every frame
  mem.nextThink = (.05 + (1 - skill) * .12) * (.6 + rnd(st) * .8);
  const ox = seen[0], oy = seen[1];
  // 1) danger: is the floor ahead of us about to go?
  const ahead = (k) => { const ti = tileAt(me.x + me.vx * k, me.y + me.vy * k); return ti >= 0 && st.tiles[ti] === 0; };
  const safeScore = (x, y) => {
    let s = 0;
    for (let a = 0; a < 6; a++) { const ang = a * Math.PI / 3; if (solidAt(st, x + Math.cos(ang) * 40, y + Math.sin(ang) * 40)) s++; if (solidAt(st, x + Math.cos(ang) * 80, y + Math.sin(ang) * 80)) s++; }
    const ti = tileAt(x, y); if (ti < 0 || st.tiles[ti] === 2) s -= 20; else if (st.tiles[ti] === 1) s -= 4;
    return s;
  };
  const here = safeScore(me.x, me.y);
  const myTile = tileAt(me.x, me.y);
  const danger = myTile < 0 || st.tiles[myTile] !== 0 || !ahead(.3) || here < st.ar.safeMin;
  let tx, ty, dash = false;
  if (mem.safe >= 0 && (st.tiles[mem.safe] !== 0 || Math.hypot(TILES[mem.safe].x - me.x, TILES[mem.safe].y - me.y) < 14)) mem.safe = -1;
  if (danger || mem.safe >= 0) {
    // head for the closest solid tile that has solid neighbours (keep the same target until reached)
    if (!(mem.safe >= 0)) {
      let bs = -1e9;
      for (let i = 0; i < NT; i++) {
        if (st.tiles[i] !== 0) continue;
        const t = TILES[i], d = Math.hypot(t.x - me.x, t.y - me.y);
        const sc = safeScore(t.x, t.y) * 14 - d - t.ring * 6;
        if (sc > bs) { bs = sc; mem.safe = i; }
      }
    }
    if (mem.safe >= 0) {
      tx = TILES[mem.safe].x; ty = TILES[mem.safe].y;
      // a skilled bot dashes out of a cracking tile
      if (myTile >= 0 && st.tiles[myTile] === 1 && st.tt[myTile] < .6 && me.cd <= 0 && rnd(st) < .3 + skill * .6) dash = true;
    } else { tx = 0; ty = 0; }
  } else if (st.orb && canTake(me, st.orb.k) && Math.hypot(st.orb.x - me.x, st.orb.y - me.y) < Math.hypot(st.orb.x - ox, st.orb.y - oy) * 1.1) {
    tx = st.orb.x; ty = st.orb.y;
  } else {
    // 2) attack: line up so the opponent is between us and the nearest drop
    let edx = 0, edy = 0, best = 1e9;
    for (let a = 0; a < 12; a++) {
      const ang = a * Math.PI / 6;
      for (let r = 40; r <= 300; r += 30) { if (!solidAt(st, ox + Math.cos(ang) * r, oy + Math.sin(ang) * r)) { if (r < best) { best = r; edx = Math.cos(ang); edy = Math.sin(ang); } break; } }
    }
    const behind = 55 + (1 - skill) * 30;
    tx = ox - edx * behind; ty = oy - edy * behind;
    const dOp = Math.hypot(ox - me.x, oy - me.y);
    // dodge an incoming dash
    if (seen[4] > 0 && dOp < 150 && rnd(st) < skill * .8) {
      const px = -(oy - me.y) / (dOp || 1), py = (ox - me.x) / (dOp || 1), sgn = rnd(st) < .5 ? 1 : -1;
      tx = me.x + px * 80 * sgn; ty = me.y + py * 80 * sgn;
      if (solidAt(st, tx, ty)) { mem.out.mx = px * sgn; mem.out.my = py * sgn; if (me.cd <= 0 && rnd(st) < skill * .5) mem.out.d = 1; return mem.out; }
    }
    // line-up check: are we roughly behind the opponent relative to the drop?
    const ax = (ox - me.x) / (dOp || 1), ay = (oy - me.y) / (dOp || 1);
    const align = ax * edx + ay * edy;
    if (dOp < 115 + skill * 40 && me.cd <= 0 && (align > .55 - skill * .25 || best < 120) && rnd(st) < .35 + skill * .5) {
      tx = ox; ty = oy; dash = true;
      mem.aimErr = (rnd(st) - .5) * (1 - skill) * .9;
    } else if (dOp < 70) { tx = ox; ty = oy; }
  }
  let dx = tx - me.x, dy = ty - me.y; const dl = Math.hypot(dx, dy);
  const okDir = (a, k) => { for (let r = 26; r <= 26 + k; r += 26) { const ti = tileAt(me.x + Math.cos(a) * r, me.y + Math.sin(a) * r); if (ti < 0 || st.tiles[ti] === 2) return false; } return true; };
  if (dl > 4) {
    let ang = Math.atan2(dy, dx) + (dash ? mem.aimErr : Math.sin(mem.t * 1.7 + mem.wob) * .15 * (1 - skill));
    let mag = Math.min(1, dl / 40);
    // walk around holes: try the straight line first, then fan out
    const look = Math.min(52, dl);
    if (!dash && !okDir(ang, look)) {
      let found = false;
      for (const o of [.5, -.5, 1, -1, 1.5, -1.5, 2.2, -2.2]) if (okDir(ang + o, look)) { ang += o; found = true; break; }
      if (!found) mag = 0;
    }
    out.mx = Math.cos(ang) * mag; out.my = Math.sin(ang) * mag;
  } else { out.mx = out.my = 0; }
  // brake if momentum carries us toward a drop (on slippery floors the coasting distance is much longer)
  const sp = Math.hypot(me.vx, me.vy), coast = sp / st.ar.drag;
  if (!dash && sp > 60) {
    const va = Math.atan2(me.vy, me.vx);
    if (!okDir(va, Math.min(st.ar.drag < 3 ? 190 : 78, st.ar.drag < 3 ? coast * .9 : sp * .3)) && (st.ar.drag < 3 || skill > rnd(st) * .7)) { out.mx = -me.vx / sp; out.my = -me.vy / sp; }
    else if (st.ar.drag < 3 && dl > 4 && coast > dl * 1.05) { out.mx = -me.vx / sp * .8; out.my = -me.vy / sp * .8; }   // do not overshoot the target
  }
  // never dash into a hole
  if (dash) {
    const dl2 = Math.hypot(out.mx, out.my) || 1, reach = me.ch ? 220 : 150;
    let safe = true; for (let k = .5; k <= 1.01; k += .25) { const ti = tileAt(me.x + out.mx / dl2 * reach * k, me.y + out.my / dl2 * reach * k); if (ti < 0 || st.tiles[ti] === 2 || (k === 1 && st.tiles[ti] !== 0)) safe = false; }
    if (safe) out.d = 1;
  }
  return out;
}

module.exports = { SUMO_MAX, SUMO_R0, SUMO_RMIN, SUMO_ARENA, HIDE_HOUSES, inHouse, PASS_IMM, HIDE_NODES, hidePath, SEEKER_VIS, HIDER_VIS, MODES, normMode, MODE_INFO, canSee, inBush, finalWinner, TNT_FUSE, HIDE_T, HIDE_WALLS, HIDE_BUSHES, ARENAS, arenaFor, canTake, BR, SH_T, SHOCK_R, DT, S, N, SQ3, PR, TILES, NT, WIN, COUNT_T, OVER_T, FALL_T, DASH_CD, CRACK_T, tileAt, solidAt, newMatch, resetRound, step, movePlayer, collide, packPlayer, unpackPlayer, tilesStr, botInput, rnd };
