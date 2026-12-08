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
// deterministic arena order from the match seed (separate from the gameplay random numbers)
function arenaFor(seed, round, first) {
  let s = ((seed >>> 0) ^ 0x9E3779B9) >>> 0; const perm = [0, 1, 2, 3, 4];
  for (let i = 4; i > 0; i--) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; const j = (s >>> 8) % (i + 1); const t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
  if (first != null) { const k = perm.indexOf(first); perm[k] = perm[0]; perm[0] = first; }
  return perm[(round - 1) % 5];
}
function applyArena(st) {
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
function solidAt(st, x, y) { const i = tileAt(x, y); return i >= 0 && st.tiles[i] !== 2; }

function rnd(st) { // mulberry32, state kept in the match so server and replays agree
  let t = (st.seed = (st.seed + 0x6D2B79F5) >>> 0);
  t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function mkPlayer(i) { return { x: 0, y: 0, vx: 0, vy: 0, f: 0, dt: 0, cd: 0, ch: 0, chd: 0, fall: 0, stun: 0, sh: 0, sw: 0 }; }
const SPAWN_X = S * SQ3 * 3;
function placePlayers(st) {
  st.p.forEach((p, i) => {
    Object.assign(p, mkPlayer(i));
    p.x = i ? SPAWN_X : -SPAWN_X; p.y = 0; p.f = i ? Math.PI : 0;
  });
}
function newMatch(seed, opts) {
  const st = { seed: (seed >>> 0) || 1, seed0: (seed >>> 0) || 1, first: opts && opts.first != null ? opts.first : null, ar: ARENAS[0], tick: 0, ph: 'count', pt: COUNT_T, round: 1, sc: [0, 0], p: [mkPlayer(0), mkPlayer(1)],
    tiles: new Uint8Array(NT), tt: new Float32Array(NT), orb: null, orbT: ORB_FIRST, et: 0, playT: 0, winner: -1, rw: -1, ev: [], dirty: true };
  applyArena(st); placePlayers(st); return st;
}
function resetRound(st) {
  applyArena(st); st.orb = null; st.orbT = ORB_FIRST; st.et = 0; st.playT = 0; st.rw = -1;
  placePlayers(st); st.ph = 'count'; st.pt = COUNT_T;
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
  const a = st.p[0], b = st.p[1];
  if (a.fall > 0 || b.fall > 0) return;
  let dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
  if (d >= PR * 2) return;
  if (d < 1e-4) { dx = 1; dy = 0; d = 1; }
  const nx = dx / d, ny = dy / d, ov = PR * 2 - d;
  a.x -= nx * ov / 2; a.y -= ny * ov / 2; b.x += nx * ov / 2; b.y += ny * ov / 2;
  const rv = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
  if (rv >= 0) return;
  const ma = (a.dt > 0 ? 2.2 : 1) * (a.sh > 0 ? 2 : 1), mb = (b.dt > 0 ? 2.2 : 1) * (b.sh > 0 ? 2 : 1);
  const j = -(1 + .9) * rv / (1 / ma + 1 / mb);
  a.vx -= j / ma * nx; a.vy -= j / ma * ny; b.vx += j / mb * nx; b.vy += j / mb * ny;
  let power = 0;
  // A (dashing) hits B. sx = +1 when B lies on the +normal side.
  const hit = (A, B, sx) => {
    if (B.sh > 0) { B.sh = 0; A.vx = -sx * nx * 300; A.vy = -sx * ny * 300; A.stun = .18; A.dt = 0; return 3; }   // shield soaks the hit and bounces the attacker
    const k = A.chd ? KNOCK_CH : KNOCK; B.vx += sx * nx * k; B.vy += sx * ny * k; B.stun = STUN; A.vx *= .35; A.vy *= .35; A.dt = 0; return A.chd ? 2 : 1;
  };
  if (a.dt > 0 && !(b.dt > 0)) power = hit(a, b, 1);
  else if (b.dt > 0 && !(a.dt > 0)) power = hit(b, a, -1);
  else if (a.dt > 0 && b.dt > 0) {
    a.vx -= nx * 220; a.vy -= ny * 220; b.vx += nx * 220; b.vy += ny * 220; a.dt = b.dt = 0; a.stun = b.stun = STUN * .6; power = 1;
  }
  const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
  if (power === 1 || power === 2) { // hard hits crack the floor at the impact point (charged hits crack a whole patch)
    const c = tileAt(cx, cy); crack(st, c);
    if (power > 1 && c >= 0) for (let i = 0; i < NT; i++) if (Math.hypot(TILES[i].x - TILES[c].x, TILES[i].y - TILES[c].y) < S * 2) crack(st, i);
  }
  st.ev.push(['bump', Math.round(cx), Math.round(cy), power, Math.round(-rv)]);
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
      if (Math.max(st.sc[0], st.sc[1]) >= WIN || st.round >= MAX_ROUNDS) {
        st.ph = 'end'; st.winner = st.sc[0] > st.sc[1] ? 0 : st.sc[1] > st.sc[0] ? 1 : -1; ev.push(['end', st.winner]);
      } else { st.round++; resetRound(st); ev.push(['round', st.round, st.ar.id]); }
    }
    return;
  }
  // play
  st.playT += DT;
  for (let i = 0; i < 2; i++) movePlayer(st, st.p[i], ins && ins[i], DT, ev);
  collide(st);
  if (st.playT > ERODE_START) {
    st.et -= DT;
    if (st.et <= 0) {
      st.et = st.playT > ERODE_FAST_AT ? ERODE_FAST : ERODE_EVERY;
      let best = -1, cand = [];
      for (let i = 0; i < NT; i++) if (st.tiles[i] === 0) { const r = TILES[i].ring; if (r > best) { best = r; cand = [i]; } else if (r === best) cand.push(i); }
      if (cand.length) crack(st, cand[Math.floor(rnd(st) * cand.length)]);
    }
  }
  // shockwave: armed by a pickup, fires when the dash it was used on ends (or hits)
  for (let i = 0; i < 2; i++) {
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
  if (st.orb) {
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
  for (let i = 0; i < 2; i++) {
    const p = st.p[i];
    if (p.fall > 0) p.fall += DT;
    else if (p.dt <= 0 && !solidAt(st, p.x, p.y)) { p.fall = DT; p.dt = 0; ev.push(['fall', i]); }
  }
  const f0 = st.p[0].fall, f1 = st.p[1].fall;
  if (f0 >= FALL_T || f1 >= FALL_T) {
    let w = -1;
    if (f0 > 0 && f1 > 0) w = -1; else w = f0 > 0 ? 1 : 0;
    if (w >= 0) st.sc[w]++;
    st.rw = w; st.ph = 'over'; st.pt = OVER_T; ev.push(['roundEnd', w]);
  }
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

/* ---------- bot opponent ---------- */
// skill 0..1. mem is per-bot scratch state. Returns {mx, my, d}.
function botInput(st, i, skill, mem) {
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

module.exports = { ARENAS, arenaFor, canTake, BR, SH_T, SHOCK_R, DT, S, N, SQ3, PR, TILES, NT, WIN, COUNT_T, OVER_T, FALL_T, DASH_CD, CRACK_T, tileAt, solidAt, newMatch, resetRound, step, movePlayer, collide, packPlayer, unpackPlayer, tilesStr, botInput, rnd };
