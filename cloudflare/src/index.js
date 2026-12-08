// Crackle Clash on Cloudflare Workers + one SQLite-backed Durable Object (Hibernation API).
// Same client protocol v2 as the Node server. All sockets + matches live in one "Lobby" DO
// (sockets cannot move between DOs without a protocol change; one DO handles 100+ matches).
import Sim from './sim.js';
import { DurableObject } from 'cloudflare:workers';

const TICK_MS = 1000 / 30, VERSION = 2, EMOTES = 6, SUMO_WAIT = 14000, SKIN_N = 22;
const BOT_NAMES = ['NovaKid', 'pixel_rush', 'Zentro', 'mr_bonk', 'Kaito77', 'LunaByte', 'dashmaster', 'Toby_RX', 'Sora_x', 'Glitchy', 'CrispyFox', 'Mika', 'Brick44', 'xNeon', 'Juju', 'saltyPotato', 'Yuki', 'bluejay', 'Wobbly', 'Kiwi', 'TurboTaco', 'zap_zap', 'Pip', 'Grumbo', 'Sunny', 'Quokka', 'Fizz', 'momo', 'Sprocket', 'Biscuit', 'Nyx', 'Crunch'];
const cleanName = s => String(s || '').replace(/[^\w .\-]/g, '').trim().slice(0, 18) || 'Player';
const clampInt = (v, a, b, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
const today = () => new Date().toISOString().slice(0, 10); // free limits reset 00:00 UTC
let busyUntil = 0; // per-isolate cache so a full day does not cost a DO request per connect

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.headers.get('Upgrade') === 'websocket') {
      if (Date.now() < busyUntil) return new Response('busy', { status: 503 });
      try {
        const r = await env.LOBBY.get(env.LOBBY.idFromName('main')).fetch(req);
        if (r.status === 503) busyUntil = Date.now() + 60000;
        return r;
      } catch (e) { busyUntil = Date.now() + 60000; return new Response('unavailable', { status: 503 }); }
    }
    if (url.pathname === '/healthz') {
      try { return await env.LOBBY.get(env.LOBBY.idFromName('main')).fetch('https://do/healthz'); }
      catch (e) { return new Response(JSON.stringify({ ok: false, v: VERSION }), { status: 503, headers: { 'content-type': 'application/json' } }); }
    }
    if (url.pathname === '/') return new Response('Crackle Clash server\n');
    return new Response('not found\n', { status: 404 });
  }
};

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env; this.started = Date.now();
    this.clients = new Map(); this.rooms = new Map(); this.queue = [];
    this.nextId = 1; this.matchesPlayed = 0; this.loop = null; this.usage = { day: today(), n: 0 }; this.saveT = 0;
    this.budget = +env.DAILY_BUDGET || 90000; this.maxConn = +env.MAX_CONN || 3000;
    this.origins = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    ctx.blockConcurrencyWhile(async () => { const u = await ctx.storage.get('usage'); if (u && u.day === today()) this.usage = u; });
    // woke from hibernation: rebuild clients + idle rooms from socket attachments
    for (const ws of ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      const c = this.newClient(ws, a); this.nextId = Math.max(this.nextId, c.id + 1);
      if (a.room) {
        let r = this.rooms.get(a.room);
        if (!r) { r = { id: a.room, priv: !!a.priv, players: [], match: null, rematch: new Set(), created: Date.now() }; this.rooms.set(r.id, r); }
        r.players[a.slot] = c; c.room = r; if (a.rm) r.rematch.add(c);
      }
    }
    for (const r of this.rooms.values()) r.players = r.players.filter(Boolean);
  }
  newClient(ws, a = {}) {
    const c = { id: a.id || this.nextId++, ws, name: a.name || 'Player', rating: a.rating ?? 1000, skin: a.skin || 0, trail: a.trail || 0, room: null, slot: a.slot || 0, qAt: 0, rateT: 0, rateN: 0, emoteT: 0 };
    this.clients.set(ws, c); return c;
  }
  save(c) { try { c.ws.serializeAttachment({ id: c.id, name: c.name, rating: c.rating, skin: c.skin, trail: c.trail, room: c.room ? c.room.id : null, priv: c.room ? c.room.priv : false, slot: c.slot, rm: !!(c.room && c.room.rematch.has(c)) }); } catch (e) { } }
  use(n) {
    if (this.usage.day !== today()) this.usage = { day: today(), n: 0 };
    this.usage.n += n;
    const now = Date.now(); if (now - this.saveT > 30000) { this.saveT = now; this.ctx.storage.put('usage', this.usage); }
  }
  over() { return this.usage.day === today() && this.usage.n >= this.budget; }

  async fetch(req) {
    this.use(1);
    if (new URL(req.url).pathname === '/healthz')
      return new Response(JSON.stringify({ ok: true, uptime: Math.round((Date.now() - this.started) / 1000), players: this.clients.size, rooms: this.rooms.size, queue: this.queue.length, matches: this.matchesPlayed, v: VERSION }),
        { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
    const origin = req.headers.get('Origin') || '';
    if (this.origins.length && !this.origins.some(o => origin.endsWith(o))) return new Response('origin', { status: 403 });
    if (this.over() || this.clients.size >= this.maxConn) return new Response('busy', { status: 503 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    this.save(this.newClient(pair[1]));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  webSocketMessage(ws, raw) {
    this.use(1 / 20);
    const c = this.clients.get(ws); if (!c) return;
    if (typeof raw !== 'string' || raw.length > 1024) return;
    this.onMsg(c, raw);
  }
  webSocketClose(ws) { this.drop(ws); try { ws.close(1000); } catch (e) { } }
  webSocketError(ws) { this.drop(ws); }
  drop(ws) { const c = this.clients.get(ws); if (!c) return; this.clients.delete(ws); this.unqueue(c); this.leaveRoom(c); }

  send(c, o) { try { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(o)); } catch (e) { } }
  info(c) { return { name: c.name, rating: c.rating, skin: c.skin, trail: c.trail }; }
  roomId() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let id; do { id = ''; for (let i = 0; i < 6; i++) id += A[Math.floor(Math.random() * A.length)]; } while (this.rooms.has(id)); return id; }
  makeRoom(priv) { const r = { id: this.roomId(), priv, mode: 'classic', host: null, players: [], match: null, rematch: new Set(), created: Date.now() }; this.rooms.set(r.id, r); return r; }
  roomState(r) { for (const c of r.players) this.send(c, { t: 'room', id: r.id, priv: r.priv, n: r.players.length, joinable: r.priv && r.players.length < 2, mode: r.mode, host: r.players[0] === c, opp: r.players.length === 2 ? this.info(r.players[0] === c ? r.players[1] : r.players[0]) : null }); }
  joinRoom(c, r) {
    this.leaveRoom(c, false); this.unqueue(c);
    r.players.push(c); if (r.priv && !r.host) r.host = c; c.room = r; r.rematch.clear(); r.players.forEach((p, i) => { p.slot = i; this.save(p); }); this.roomState(r);
    if (r.players.length === 2) this.startMatch(r);
  }
  leaveRoom(c) {
    const r = c.room; if (!r) return; c.room = null; this.save(c);
    if (r.slots) {   // sumo: a leaver's character is taken over by a bot, the match goes on for everyone else
      r.players = r.players.filter(x => x !== c);
      const i = r.slots.indexOf(c); if (i >= 0) { r.slots[i] = null; if (r.match && !r.match.done) r.bots[i] = { skill: .5, mem: {} }; }
      if (!r.players.length) { if (r.match) r.match.done = true; this.rooms.delete(r.id); }
      return;
    }
    r.players = r.players.filter(x => x !== c); r.rematch.clear();
    if (r.match && !r.match.done && r.match.st.ph !== 'end') this.endMatch(r, r.players[0] ? r.players[0].slot : -1, true);
    r.match = null;
    if (!r.players.length) { this.rooms.delete(r.id); return; }
    const o = r.players[0];
    this.send(o, { t: 'oppLeft' });
    if (r.priv) { o.slot = 0; this.save(o); this.roomState(r); }
    else { o.room = null; this.save(o); this.rooms.delete(r.id); }
  }
  unqueue(c) { this.queue = this.queue.filter(x => x !== c); }

  startMatch(r) {
    const seed = (Math.random() * 4294967295) >>> 0;
    r.rematch.clear();
    r.match = { st: Sim.newMatch(seed, { mode: r.mode }), inq: [[], []], last: [{ mx: 0, my: 0, d: 0 }, { mx: 0, my: 0, d: 0 }], ack: [0, 0] };
    r.players.forEach((c, i) => { c.slot = i; this.save(c); this.send(c, { t: 'start', you: i, room: r.id, priv: r.priv, seed, mode: r.mode, opp: this.info(r.players[1 - i]), me: this.info(c) }); });
    this.matchesPlayed++; this.fresh = true; this.ensureLoop();
  }
  // sumo: up to 11 queued players in one match, the empty slots are server-side bots
  startSumo(cs) {
    const r = this.makeRoom(false); r.mode = 'sumo';
    const n = Sim.SUMO_MAX, seed = (Math.random() * 4294967295) >>> 0, st = Sim.newMatch(seed, { mode: 'sumo', n });
    const avg = cs.reduce((a, c) => a + c.rating, 0) / cs.length, pl = cs.map(c => this.info(c)), bots = [];
    for (let i = cs.length; i < n; i++) {
      bots[i] = { skill: Math.min(.85, Math.max(.15, (avg - 800) / 900 + (Math.random() - .5) * .25)), mem: {} };
      pl.push({ name: BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)] + (Math.random() < .3 ? Math.floor(Math.random() * 99) : ''), rating: Math.max(0, Math.round(avg + (Math.random() - .5) * 150)), skin: Math.floor(Math.random() * SKIN_N), trail: Math.random() < .4 ? 1 + Math.floor(Math.random() * 11) : 0 });
    }
    r.players = cs.slice(); r.slots = cs.slice(); r.bots = bots;
    r.match = { st, inq: cs.map(() => []), last: cs.map(() => ({ mx: 0, my: 0, d: 0 })), ack: cs.map(() => 0) };
    cs.forEach((c, i) => { this.unqueue(c); c.room = r; c.slot = i; this.save(c); this.send(c, { t: 'start', you: i, room: r.id, priv: false, seed, mode: 'sumo', n, pl, opp: pl[i ? 0 : 1], me: pl[i] }); });
    this.matchesPlayed++; this.fresh = true; this.ensureLoop();
  }
  endMatch(r, winner, forfeit) {
    const m = r.match; if (!m) return; m.st.ph = 'end';
    for (const c of r.players) this.send(c, { t: 'end', w: winner, sc: m.st.sc, forfeit: !!forfeit });
    m.done = true;
  }
  tickRoom(r) {
    const m = r.match; if (!m || m.done) return false;
    const st = m.st, ins = new Array(st.p.length).fill(null);
    for (let i = 0; i < m.inq.length; i++) {
      if (r.slots && !r.slots[i]) continue;
      const q = m.inq[i];
      if (q.length > 5) { const d = q.some(x => x.d); const lastIn = q[q.length - 1]; q.length = 0; q.push({ ...lastIn, d: d ? 1 : 0 }); }
      if (q.length) { const x = q.shift(); m.ack[i] = x.s; m.last[i] = { mx: x.mx, my: x.my, d: 0 }; ins[i] = x; } else ins[i] = m.last[i];
    }
    if (r.bots) for (let i = 0; i < ins.length; i++) if (r.bots[i]) ins[i] = Sim.botInput(st, i, r.bots[i].skill, r.bots[i].mem);
    Sim.step(st, ins);
    const ts = st.dirty ? Sim.tilesStr(st) : null; st.dirty = false;
    const base = { t: 's', k: st.tick, ph: st.ph, pt: Math.round(st.pt * 100) / 100, rd: st.round, sc: st.sc, rw: st.rw,
      p: st.p.map(Sim.packPlayer), ar: st.ar.id, o: st.orb ? [Math.round(st.orb.x), Math.round(st.orb.y), st.orb.k] : 0, ev: st.ev.length ? st.ev : undefined, T: ts || undefined };
    (r.slots || r.players).forEach((c, i) => {
      if (!c) return;
      base.a = m.ack[i];
      if (st.mode === 'classic') { this.send(c, base); return; }
      if (st.mode === 'sumo') { base.md = 'sumo'; base.su = Math.round(st.ring); this.send(c, base); return; }
      const o = 1 - i, msg = { ...base, md: st.mode };
      if (st.mode === 'tnt') msg.tnt = [st.holder, Math.round(st.fuse * 10) / 10, Math.round(st.imm * 10) / 10];
      else {
        msg.hs = [st.seeker, Math.round(st.left * 10) / 10, Math.round(st.catch[0] * 10) / 10, Math.round(st.catch[1] * 10) / 10];
        // hide & seek: never send the hider's position to the seeker while the seeker cannot see them (no cheating by reading the network)
        if (i === st.seeker && st.ph !== 'over' && st.ph !== 'end' && !Sim.canSee(st, i, o)) { msg.p = base.p.slice(); msg.p[o] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; msg.hv = 1; }
      }
      this.send(c, msg);
    });
    st.ev = [];
    if (st.ph === 'end') {
      m.done = true; for (const c of r.players) this.send(c, { t: 'end', w: st.winner, sc: st.sc, forfeit: false, pl: st.mode === 'sumo' ? st.place : undefined, kos: st.mode === 'sumo' ? st.kos : undefined });
      if (r.slots) { for (const c of r.players) { c.room = null; this.save(c); } r.players = []; this.rooms.delete(r.id); }   // sumo rooms close at the end (players queue again)
    }
    return true;
  }
  // 30 Hz loop runs only while a match or the queue is active, so the DO can hibernate (no duration billed) otherwise
  ensureLoop() {
    if (this.loop) return;
    let acc = 0, last = Date.now(), mmT = 0;
    this.loop = setInterval(() => {
      const now = Date.now(); acc += now - last; last = now;
      let n = 0, live = false;
      while (acc >= TICK_MS && n < 4) { acc -= TICK_MS; n++; for (const r of this.rooms.values()) if (this.tickRoom(r)) live = true; }
      if (acc > TICK_MS * 4) acc = 0;
      if (n) this.fresh = false;   // a match started from inside this loop (matchmake below) keeps the loop alive until its first tick
      if (now - mmT >= 500) { mmT = now; this.matchmake(); }
      if (n && !live && !this.queue.length && !this.fresh) { clearInterval(this.loop); this.loop = null; this.ctx.storage.put('usage', this.usage); }
    }, TICK_MS);
  }
  matchmake() {
    this.queue = this.queue.filter(c => c.ws.readyState === 1 && !c.room && this.clients.has(c.ws));
    this.queue.sort((a, b) => a.qAt - b.qAt);
    const now = Date.now(), q = this.queue;
    const sq = q.filter(c => c.qMode === 'sumo');   // sumo: start with 2+ real players once the oldest waited SUMO_WAIT (or at 11); bots fill the rest
    if (sq.length >= Sim.SUMO_MAX || (sq.length >= 2 && now - sq[0].qAt >= SUMO_WAIT)) { const take = sq.slice(0, Sim.SUMO_MAX); for (const c of take) q[q.indexOf(c)] = null; this.startSumo(take); this.sumoN = -1; }
    else if (sq.length !== this.sumoN) { this.sumoN = sq.length; for (const c of sq) this.send(c, { t: 'qn', n: sq.length }); }
    for (let i = 0; i < q.length; i++) {
      const a = q[i]; if (!a || a.qMode === 'sumo') continue;
      let best = -1, bd = 1e9;
      for (let j = i + 1; j < q.length; j++) {
        const b = q[j]; if (!b) continue;
        const win = 150 + (now - Math.min(a.qAt, b.qAt)) / 1000 * 120;
        if ((a.qMode || 'classic') !== (b.qMode || 'classic')) continue;   // queues are per game mode
        const d = Math.abs(a.rating - b.rating); if (d <= win && d < bd) { bd = d; best = j; }
      }
      if (best >= 0) { const b = q[best]; q[i] = q[best] = null; const r = this.makeRoom(false); r.mode = a.qMode || 'classic'; this.joinRoom(a, r); this.joinRoom(b, r); }
    }
    this.queue = this.queue.filter(Boolean);
  }
  onMsg(c, raw) {
    const now = Date.now();
    if (now - c.rateT > 1000) { c.rateT = now; c.rateN = 0; }
    if (++c.rateN > 90) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    switch (m.t) {
      case 'in': {
        const r = c.room; if (!r || !r.match || r.match.done) return;
        const q = r.match.inq[c.slot]; if (!q) return;
        const push = (s, x, y, d) => { q.push({ s: clampInt(s, 0, 1e9, 0), mx: Math.max(-1, Math.min(1, +x || 0)), my: Math.max(-1, Math.min(1, +y || 0)), d: d ? 1 : 0 }); if (q.length > 30) q.shift(); };
        if (Array.isArray(m.b)) { for (const e of m.b.slice(0, 4)) if (Array.isArray(e)) push(e[0], e[1], e[2], e[3]); } else push(m.s, m.x, m.y, m.d);   // clients batch 2 inputs per message
        break;
      }
      case 'hello':
        c.name = cleanName(m.name); c.rating = clampInt(m.rating, 0, 5000, 1000); c.skin = clampInt(m.skin, 0, 63, 0); c.trail = clampInt(m.trail, 0, 31, 0); this.save(c);
        this.send(c, { t: 'welcome', id: c.id, v: VERSION, online: this.clients.size });
        break;
      case 'queue':
        if (this.over()) { this.send(c, { t: 'err', code: 'busy' }); break; }
        if (c.room) this.leaveRoom(c);
        c.qMode = Sim.normMode(m.mode);
        if (!this.queue.includes(c)) { c.qAt = now; this.queue.push(c); }
        this.send(c, { t: 'queued' }); this.matchmake(); if (this.queue.length) this.ensureLoop();
        break;
      case 'cancel': this.unqueue(c); break;
      case 'create': {
        if (this.over()) { this.send(c, { t: 'err', code: 'busy' }); break; }
        this.unqueue(c); this.leaveRoom(c); const nr = this.makeRoom(true); nr.mode = Sim.normMode(m.mode); if (nr.mode === 'sumo') nr.mode = 'classic'; this.joinRoom(c, nr); break;
      }
      case 'mode': {   // private room: only the host picks the mode, only while waiting for the friend
        const r = c.room; if (!r || !r.priv || r.host !== c || r.players.length !== 1 || (r.match && !r.match.done)) break;
        r.mode = Sim.normMode(m.mode); if (r.mode === 'sumo') r.mode = 'classic'; this.roomState(r); break;
      }
      case 'join': {
        const id = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
        const r = this.rooms.get(id);
        if (c.room === r && r) { this.roomState(r); break; }
        if (this.over()) this.send(c, { t: 'err', code: 'busy' });
        else if (!r) this.send(c, { t: 'err', code: 'noroom' });
        else if (r.slots || r.players.length >= 2) this.send(c, { t: 'err', code: 'full' });
        else this.joinRoom(c, r);
        break;
      }
      case 'rematch': {
        const r = c.room; if (!r || r.slots || r.players.length < 2 || (r.match && !r.match.done)) return;
        r.rematch.add(c); this.save(c);
        for (const o of r.players) if (o !== c) this.send(o, { t: 'rematchReq' });
        if (r.rematch.size >= 2) this.startMatch(r);
        break;
      }
      case 'emote': {
        const r = c.room; if (!r || r.slots || now - c.emoteT < 1500) return; c.emoteT = now;
        const id = clampInt(m.id, 0, EMOTES - 1, 0);
        for (const o of r.players) this.send(o, { t: 'emote', from: o === c ? 'me' : 'opp', id });
        break;
      }
      case 'leave': this.unqueue(c); this.leaveRoom(c); break;
      case 'ping': this.send(c, { t: 'pong', c: m.c }); break;
    }
  }
}
