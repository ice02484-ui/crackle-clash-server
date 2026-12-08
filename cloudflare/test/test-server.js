// Server integration test: two real WebSocket clients quick-match, play a full match with bot logic, rematch in the same room,
// private room create/join/full/noroom, emotes, opponent-left, /healthz. Usage: node test-server.js   (starts its own server)
'use strict';
const { spawn } = require('child_process');
const WebSocket = require('ws');
const http = require('http');
const Sim = require('../src/sim.js');
const BASE = process.env.SERVER || 'http://127.0.0.1:8787'; const WSURL = BASE.replace(/^http/, 'ws');
const results = []; const ok = (n, c, i = '') => { results.push(`${c ? 'PASS' : 'FAIL'} ${n}${i ? ' - ' + i : ''}`); console.log(results[results.length - 1]); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = p => new Promise((res, rej) => http.get(BASE + p, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res({ code: r.statusCode, body: b })); }).on('error', rej));

function client(name, rating) {
  const ws = new WebSocket(WSURL);
  const c = { ws, name, msgs: [], st: null, you: -1, seq: 0, mem: {}, snaps: 0, ends: [], acks: 0, maxAckLag: 0, auto: false };
  c.wait = (t, ms = 15000) => new Promise((res, rej) => {
    const t0 = Date.now(); const iv = setInterval(() => { const i = c.msgs.findIndex(m => m.t === t); if (i >= 0) { clearInterval(iv); res(c.msgs.splice(i, 1)[0]); } else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error(name + ' timeout waiting ' + t)); } }, 10);
  });
  c.send = o => ws.send(JSON.stringify(o));
  ws.on('message', d => {
    const m = JSON.parse(d);
    if (m.t === 's') {
      c.snaps++;
      if (!c.st) c.st = Sim.newMatch(c.seed || 1);
      const st = c.st; st.ph = m.ph; m.p.forEach((a, i) => Sim.unpackPlayer(st.p[i], a)); st.orb = m.o ? { x: m.o[0], y: m.o[1], k: m.o[2] } : null; st.sc = m.sc;
      if (m.ar != null) { st.ar = Sim.ARENAS[m.ar]; (c.arenas = c.arenas || new Set()).add(m.ar); if (m.ar !== c.lastAr) { c.arSeq = (c.arSeq || []).concat(m.ar); c.lastAr = m.ar; } }
      if (m.o) { c.orbKinds = c.orbKinds || new Set(); c.orbKinds.add(m.o[2]); c.orbBad = c.orbBad || (m.o.length !== 3); }
      for (const p of m.p) if (p.length !== 13) c.badPack = true;
      if (m.T) for (let i = 0; i < Sim.NT; i++) { st.tiles[i] = +m.T[i]; st.tt[i] = .5; }
      c.maxAckLag = Math.max(c.maxAckLag, c.seq - m.a);
      if (m.ev) for (const e of m.ev) { if (e[0] === 'roundEnd') c.rounds = (c.rounds || 0) + 1; if (e[0] === 'orb') c.orbs = (c.orbs || 0) + 1; if (e[0] === 'round') c.roundEvs = (c.roundEvs || []).concat([[e[1], e[2]]]); if (e[0] === 'shock') c.shocks = (c.shocks || 0) + 1; }
      return;
    }
    c.msgs.push(m);
    if (m.t === 'start') { c.you = m.you; c.seed = m.seed; c.st = null; c.mem = {}; c.arenas = null; c.arSeq = []; c.lastAr = null; c.roundEvs = []; }
    if (m.t === 'end') c.ends.push(m);
  });
  // input loop at 30 Hz, like the browser
  c.iv = setInterval(() => {
    if (!c.auto || !c.st || c.you < 0) return;
    const inp = Sim.botInput(c.st, c.you, .7, c.mem);
    c.send({ t: 'in', s: ++c.seq, x: +inp.mx.toFixed(2), y: +inp.my.toFixed(2), d: inp.d });
  }, 1000 / 30);
  c.open = new Promise(r => ws.on('open', r));
  c.close = () => { clearInterval(c.iv); ws.close(); };
  return c;
}

(async () => {
  const srv = { kill() {} };


  try {
    const h = await get('/healthz'); const hj = JSON.parse(h.body);
    ok('/healthz returns 200 + ok:true, protocol v2', h.code === 200 && hj.ok === true && hj.v === 2, h.body);
    ok('unknown route 404', (await get('/nope')).code === 404);

    // ---- quick match ----
    const A = client('Alice', 1000), B = client('Bob', 1040);
    await Promise.all([A.open, B.open]);
    A.send({ t: 'hello', name: 'Alice<script>', rating: 1000, skin: 2 }); B.send({ t: 'hello', name: 'Bob', rating: 1040, skin: 5 });
    await A.wait('welcome'); await B.wait('welcome');
    A.send({ t: 'queue' }); await sleep(300); B.send({ t: 'queue' });
    const [sa, sb] = await Promise.all([A.wait('start', 3000), B.wait('start', 3000)]);
    ok('two clients matched by quick match', sa.room === sb.room && sa.you !== sb.you, `room ${sa.room}`);
    ok('opponent info + name sanitised', sa.opp.name === 'Bob' && sb.opp.name === 'Alicescript', sb.opp.name);
    const ra = await A.wait('room'); ok('room message (public, not joinable)', ra.priv === false && ra.joinable === false);
    A.auto = B.auto = true;
    const t0 = Date.now();
    await A.wait('end', 240000); await B.wait('end', 5000);
    const e = A.ends[0];
    ok('full match finished with a winner', e && e.w >= 0 && Math.max(...e.sc) === Sim.WIN, `score ${e.sc.join('-')} in ${((Date.now() - t0) / 1000).toFixed(0)} s, ${A.rounds} rounds`);
    ok('snapshots carry the arena id; first arena matches the seed', A.arSeq.length >= 1 && A.arSeq[0] === Sim.arenaFor(sa.seed, 1, null), 'seq ' + A.arSeq.join('>'));
    ok('arena rotates between rounds exactly as the shared rotation says', A.arSeq.every((a, i) => a === Sim.arenaFor(sa.seed, i + 1, null)) && A.arSeq.length >= 2, `rounds ${A.rounds}`);
    ok("'round' events carry the arena id for every new round", (A.roundEvs || []).every(r => r[1] === Sim.arenaFor(sa.seed, r[0], null)) && (A.roundEvs || []).length >= 1, JSON.stringify(A.roundEvs));
    ok('both players receive the same arena sequence', JSON.stringify(A.arSeq) === JSON.stringify(B.arSeq));
    ok('power-ups reach clients with a kind (o = [x, y, k])', A.orbKinds && A.orbKinds.size >= 1 && !A.orbBad, A.orbKinds ? [...A.orbKinds].join(',') : 'none');
    ok('players picked up power-ups during the match', (A.orbs || 0) >= 1, (A.orbs || 0) + ' pickups');
    ok('player packets carry shield + shockwave fields (13 values)', !A.badPack);
    ok('both clients agree on the result', JSON.stringify(A.ends[0]) === JSON.stringify(B.ends[0]));
    ok('snapshots ~30/s', A.snaps / ((Date.now() - t0) / 1000) > 25, (A.snaps / ((Date.now() - t0) / 1000)).toFixed(1) + '/s');
    ok('inputs acknowledged (low backlog)', A.maxAckLag < 12, 'max unacked ' + A.maxAckLag);
    A.auto = B.auto = false;
    // emote
    A.send({ t: 'emote', id: 2 }); const em = await B.wait('emote'); ok('preset emote relayed', em.from === 'opp' && em.id === 2);
    // rematch in the same room
    A.send({ t: 'rematch' }); const rq = await B.wait('rematchReq'); ok('rematch request shown to opponent', !!rq);
    B.send({ t: 'rematch' });
    const [s2a] = await Promise.all([A.wait('start', 3000), B.wait('start', 3000)]);
    ok('rematch keeps the same room', s2a.room === sa.room, s2a.room);
    // forfeit when someone leaves mid-match
    await sleep(500); B.close();
    const fe = await A.wait('end', 5000); ok('leaver forfeits, remaining player wins', fe.forfeit && fe.w === s2a.you);
    const ol = await A.wait('oppLeft', 3000); ok('oppLeft sent', !!ol);
    A.close();

    // ---- private room ----
    const C = client('Cara', 1200), D = client('Dan', 900), E = client('Eve', 1000);
    await Promise.all([C.open, D.open, E.open]);
    for (const x of [C, D, E]) x.send({ t: 'hello', name: x.name, rating: 1000 });
    C.send({ t: 'create' }); const cr = await C.wait('room');
    ok('private room created and joinable', cr.priv && cr.joinable && cr.n === 1, cr.id);
    E.send({ t: 'join', room: 'ZZZZZZ' }); const er = await E.wait('err'); ok('joining a missing room -> noroom', er.code === 'noroom');
    D.send({ t: 'join', room: cr.id.toLowerCase() }); const [sc, sd] = await Promise.all([C.wait('start'), D.wait('start')]);
    ok('friend joins private room by id -> match starts', sc.room === cr.id && sd.room === cr.id);
    E.send({ t: 'join', room: cr.id }); const ef = await E.wait('err'); ok('third player -> full', ef.code === 'full');
    C.msgs = C.msgs.filter(m => m.t !== 'room'); D.close(); await C.wait('end', 3000); await C.wait('oppLeft', 3000);
    const cr2 = await C.wait('room', 3000); ok('private room stays open after friend leaves', cr2.joinable && cr2.n === 1);
    E.send({ t: 'join', room: cr.id }); const se = await E.wait('start', 3000); ok('another friend can join the reopened room', se.room === cr.id);
    C.close(); E.close();
    // queue cancel
    const F = client('Fay', 1000); await F.open; F.send({ t: 'hello', name: 'Fay' }); F.send({ t: 'queue' }); await F.wait('queued'); F.send({ t: 'cancel' });
    await sleep(300); const h2 = JSON.parse((await get('/healthz')).body); ok('cancel leaves the queue', h2.queue === 0, JSON.stringify(h2)); F.close();
    // garbage input does not crash the server
    const G = client('G', 1000); await G.open; G.ws.send('not json'); G.ws.send(JSON.stringify({ t: 'in', s: 'x', x: 'NaN', y: 1e9 })); G.ws.send(JSON.stringify({ t: 'join' })); G.ws.send('x'.repeat(5000));
    await sleep(500); ok('server survives garbage / oversized messages', (await get('/healthz')).code === 200);
    G.close();
  } catch (err) { ok('test run', false, err.stack); }
  srv.kill('SIGTERM'); await sleep(300);
  const fails = results.filter(r => r.startsWith('FAIL')).length;
  console.log(`\n${results.length - fails}/${results.length} passed`);
  require('fs').writeFileSync(__dirname + '/server-result.txt', results.join('\n') + `\n${results.length - fails}/${results.length} passed\n`);
  process.exit(fails ? 1 : 0);
})();
