// Crackle Clash: authoritative 1v1 match server (HTTP + WebSocket on one TCP port).
// npm start   |   PORT=8080 node server.js   |   GET /healthz
'use strict';
const http = require('http');
const { WebSocketServer } = require('ws');
const Sim = require('./sim.js');

const PORT = +process.env.PORT || 8080;
const MAX_CONN = +process.env.MAX_CONN || 3000;
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean); // optional allow-list (suffix match)
const TICK_MS = 1000 / 30;
const VERSION = 2;
const EMOTES = 6;

const clients = new Set();
const rooms = new Map();
let queue = [];
let nextId = 1, matchesPlayed = 0;
const started = Date.now();

const cleanName = s => String(s || '').replace(/[^\w .\-]/g, '').trim().slice(0, 18) || 'Player';
const clampInt = (v, a, b, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
const send = (c, o) => { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(o)); };
function roomId() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let id;
  do { id = ''; for (let i = 0; i < 6; i++) id += A[Math.floor(Math.random() * A.length)]; } while (rooms.has(id));
  return id;
}
function info(c) { return { name: c.name, rating: c.rating, skin: c.skin, trail: c.trail }; }

/* ---------- rooms ---------- */
function makeRoom(priv) { const r = { id: roomId(), priv, mode: 'classic', host: null, players: [], match: null, rematch: new Set(), created: Date.now() }; rooms.set(r.id, r); return r; }
function roomState(r) {
  for (const c of r.players) send(c, { t: 'room', id: r.id, priv: r.priv, n: r.players.length, joinable: r.priv && r.players.length < 2, mode: r.mode, host: r.players[0] === c, opp: r.players.length === 2 ? info(r.players[0] === c ? r.players[1] : r.players[0]) : null });
}
function joinRoom(c, r) {
  leaveRoom(c, false); unqueue(c);
  r.players.push(c); if (r.priv && !r.host) r.host = c; c.room = r; r.rematch.clear(); roomState(r);
  if (r.players.length === 2) startMatch(r);
}
function leaveRoom(c, notify = true) {
  const r = c.room; if (!r) return; c.room = null;
  r.players = r.players.filter(x => x !== c); r.rematch.clear();
  if (r.match && !r.match.done && r.match.st.ph !== 'end') endMatch(r, r.players[0] ? r.players[0].slot : -1, true);
  r.match = null;
  if (!r.players.length) { rooms.delete(r.id); return; }
  const o = r.players[0];
  if (r.priv) { send(o, { t: 'oppLeft' }); roomState(r); }           // private rooms stay open for the friend to come back
  else { send(o, { t: 'oppLeft' }); o.room = null; rooms.delete(r.id); }
}
function unqueue(c) { queue = queue.filter(x => x !== c); }

/* ---------- matches ---------- */
function startMatch(r) {
  const seed = (Math.random() * 4294967295) >>> 0;
  r.rematch.clear();
  r.match = { st: Sim.newMatch(seed, { mode: r.mode }), inq: [[], []], last: [{ mx: 0, my: 0, d: 0 }, { mx: 0, my: 0, d: 0 }], ack: [0, 0], sentTiles: '' };
  r.players.forEach((c, i) => { c.slot = i; send(c, { t: 'start', you: i, room: r.id, priv: r.priv, seed, mode: r.mode, opp: info(r.players[1 - i]), me: info(c) }); });
  matchesPlayed++;
}
function endMatch(r, winner, forfeit) {
  const m = r.match; if (!m) return;
  m.st.ph = 'end';
  for (const c of r.players) send(c, { t: 'end', w: winner, sc: m.st.sc, forfeit: !!forfeit });
  m.done = true;
}
function tickRoom(r) {
  const m = r.match; if (!m || m.done) return;
  const st = m.st, ins = [null, null];
  for (let i = 0; i < 2; i++) {
    const q = m.inq[i];
    if (q.length > 5) { // client is ahead of us (lag burst): collapse the backlog, keep any dash press
      const d = q.some(x => x.d); const lastIn = q[q.length - 1]; q.length = 0; q.push({ ...lastIn, d: d ? 1 : 0 });
    }
    if (q.length) { const x = q.shift(); m.ack[i] = x.s; m.last[i] = { mx: x.mx, my: x.my, d: 0 }; ins[i] = x; }
    else ins[i] = m.last[i];
  }
  Sim.step(st, ins);
  const ts = st.dirty ? Sim.tilesStr(st) : null; st.dirty = false;
  const base = { t: 's', k: st.tick, ph: st.ph, pt: Math.round(st.pt * 100) / 100, rd: st.round, sc: st.sc, rw: st.rw,
    p: st.p.map(Sim.packPlayer), ar: st.ar.id, o: st.orb ? [Math.round(st.orb.x), Math.round(st.orb.y), st.orb.k] : 0, ev: st.ev.length ? st.ev : undefined, T: ts || undefined };
  r.players.forEach((c, i) => {
    base.a = m.ack[i];
    if (st.mode === 'classic') { send(c, base); return; }
    const o = 1 - i, msg = { ...base, md: st.mode };
    if (st.mode === 'tnt') msg.tnt = [st.holder, Math.round(st.fuse * 10) / 10, Math.round(st.imm * 10) / 10];
    else {
      msg.hs = [st.seeker, Math.round(st.left * 10) / 10, Math.round(st.catch[0] * 10) / 10, Math.round(st.catch[1] * 10) / 10];
      // hide & seek: never send the hider's position to the seeker while the seeker cannot see them (no cheating by reading the network)
      if (i === st.seeker && st.ph !== 'over' && st.ph !== 'end' && !Sim.canSee(st, i, o)) { msg.p = base.p.slice(); msg.p[o] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; msg.hv = 1; }
    }
    send(c, msg);
  });
  st.ev = [];
  if (st.ph === 'end') { m.done = true; for (const c of r.players) send(c, { t: 'end', w: st.winner, sc: st.sc, forfeit: false }); }
}

/* ---------- matchmaking ---------- */
function matchmake() {
  queue = queue.filter(c => c.ws.readyState === 1 && !c.room);
  queue.sort((a, b) => a.qAt - b.qAt);
  const now = Date.now();
  for (let i = 0; i < queue.length; i++) {
    const a = queue[i]; if (!a) continue;
    let best = -1, bd = 1e9;
    for (let j = i + 1; j < queue.length; j++) {
      const b = queue[j]; if (!b) continue;
      const win = 150 + (now - Math.min(a.qAt, b.qAt)) / 1000 * 120;   // rating window widens while waiting
      if ((a.qMode || 'classic') !== (b.qMode || 'classic')) continue;   // queues are per game mode
      const d = Math.abs(a.rating - b.rating); if (d <= win && d < bd) { bd = d; best = j; }
    }
    if (best >= 0) { const b = queue[best]; queue[i] = queue[best] = null; const r = makeRoom(false); r.mode = a.qMode || 'classic'; joinRoom(a, r); joinRoom(b, r); }
  }
  queue = queue.filter(Boolean);
}

/* ---------- messages ---------- */
function onMsg(c, raw) {
  const now = Date.now();
  if (now - c.rateT > 1000) { c.rateT = now; c.rateN = 0; }
  if (++c.rateN > 90) return; // flood guard
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  switch (m.t) {
    case 'in': {
      const r = c.room; if (!r || !r.match || r.match.done) return;
      const q = r.match.inq[c.slot]; if (!q) return;
      const push = (s, x, y, d) => { q.push({ s: clampInt(s, 0, 1e9, 0), mx: Math.max(-1, Math.min(1, +x || 0)), my: Math.max(-1, Math.min(1, +y || 0)), d: d ? 1 : 0 }); if (q.length > 30) q.shift(); };
      if (Array.isArray(m.b)) { for (const e of m.b.slice(0, 4)) if (Array.isArray(e)) push(e[0], e[1], e[2], e[3]); } else push(m.s, m.x, m.y, m.d);
      break;
    }
    case 'hello':
      c.name = cleanName(m.name); c.rating = clampInt(m.rating, 0, 5000, 1000); c.skin = clampInt(m.skin, 0, 63, 0); c.trail = clampInt(m.trail, 0, 31, 0);
      send(c, { t: 'welcome', id: c.id, v: VERSION, online: clients.size });
      break;
    case 'queue':
      if (c.room) leaveRoom(c);
      c.qMode = Sim.normMode(m.mode);
      if (!queue.includes(c)) { c.qAt = now; queue.push(c); }
      send(c, { t: 'queued' }); matchmake();
      break;
    case 'cancel': unqueue(c); break;
    case 'create': { unqueue(c); leaveRoom(c); const r = makeRoom(true); r.mode = Sim.normMode(m.mode); joinRoom(c, r); break; }
    case 'mode': {   // private room: only the host picks the mode, only while waiting for the friend
      const r = c.room; if (!r || !r.priv || r.host !== c || r.players.length !== 1 || (r.match && !r.match.done)) return;
      r.mode = Sim.normMode(m.mode); roomState(r); break;
    }
    case 'join': {
      const id = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
      const r = rooms.get(id);
      if (c.room === r && r) { roomState(r); break; }
      if (!r) send(c, { t: 'err', code: 'noroom' });
      else if (r.players.length >= 2) send(c, { t: 'err', code: 'full' });
      else joinRoom(c, r);
      break;
    }
    case 'rematch': {
      const r = c.room; if (!r || r.players.length < 2 || (r.match && !r.match.done)) return;
      r.rematch.add(c);
      for (const o of r.players) if (o !== c) send(o, { t: 'rematchReq' });
      if (r.rematch.size >= 2) startMatch(r);
      break;
    }
    case 'emote': { // preset reactions only (no free text); clients hide them when CrazyGames disables chat
      const r = c.room; if (!r || now - c.emoteT < 1500) return; c.emoteT = now;
      const id = clampInt(m.id, 0, EMOTES - 1, 0);
      for (const o of r.players) send(o, { t: 'emote', from: o === c ? 'me' : 'opp', id });
      break;
    }
    case 'leave': unqueue(c); leaveRoom(c); break;
    case 'ping': send(c, { t: 'pong', c: m.c }); break;
  }
}

/* ---------- http + ws ---------- */
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ ok: true, uptime: Math.round((Date.now() - started) / 1000), players: clients.size, rooms: rooms.size, queue: queue.length, matches: matchesPlayed, v: VERSION }));
    return;
  }
  res.writeHead(url === '/' ? 200 : 404, { 'content-type': 'text/plain' });
  res.end(url === '/' ? 'Crackle Clash server\n' : 'not found\n');
});
const wss = new WebSocketServer({ server, maxPayload: 1024, perMessageDeflate: false });
wss.on('connection', (ws, req) => {
  const origin = String(req.headers.origin || '');
  if (ORIGINS.length && !ORIGINS.some(o => origin.endsWith(o))) { ws.close(1008, 'origin'); return; }
  if (clients.size >= MAX_CONN) { ws.close(1013, 'busy'); return; }
  const c = { id: nextId++, ws, name: 'Player', rating: 1000, skin: 0, trail: 0, room: null, slot: 0, qAt: 0, rateT: 0, rateN: 0, emoteT: 0, alive: true };
  clients.add(c);
  ws.on('message', d => onMsg(c, d.toString()));
  ws.on('pong', () => { c.alive = true; });
  ws.on('close', () => { clients.delete(c); unqueue(c); leaveRoom(c); });
  ws.on('error', () => { });
});
// heartbeat: drop dead sockets (mobile tabs that vanished)
setInterval(() => { for (const c of clients) { if (!c.alive) { c.ws.terminate(); continue; } c.alive = false; try { c.ws.ping(); } catch (e) { } } }, 15000);
// game loop: fixed 30 Hz with catch-up
let acc = 0, last = process.hrtime.bigint();
setInterval(() => {
  const now = process.hrtime.bigint(); acc += Number(now - last) / 1e6; last = now;
  let n = 0;
  while (acc >= TICK_MS && n < 4) { acc -= TICK_MS; n++; for (const r of rooms.values()) tickRoom(r); }
  if (acc > TICK_MS * 4) acc = 0;
}, 8);
setInterval(matchmake, 500);
// stale empty private rooms
setInterval(() => { for (const r of rooms.values()) if (!r.players.length) rooms.delete(r.id); }, 60000);

server.listen(PORT, () => console.log(`Crackle Clash server on :${PORT}`));
process.on('SIGTERM', () => { console.log('shutting down'); for (const c of clients) try { c.ws.close(1001, 'restart'); } catch (e) { } server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
module.exports = { server };
