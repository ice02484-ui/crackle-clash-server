# Crackle Clash server on Cloudflare (Workers + 1 SQLite Durable Object, free plan)
- src/index.js: Worker (GET /healthz, GET /, 404, WebSocket upgrade -> DO "Lobby" named "main"). src/sim.js = copy of game7/server/sim.js (keep in sync).
- One DO holds all sockets, matchmaking and every match (protocol v2 unchanged). Hibernation API: 30 Hz loop runs only while a match/queue is active.
- Daily budget: DAILY_BUDGET (wrangler.toml, default 90000 DO request-equivalents, 1 per connect + 1/20 per incoming msg, resets 00:00 UTC).
  Over it: new connects get 503, queue/create/join get {t:'err',code:'busy'} -> client plays bots. Running matches finish.
- Local: npx wrangler dev --port 8787 ; NODE_PATH=node_modules node test/test-server.js  (SERVER=http://... to point elsewhere)
- Deploy: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler deploy
- Client: game7 src/config.js SERVER_URL, or SERVER_URL=wss://crackle-clash.<sub>.workers.dev bash src/build.sh
- v3 (8 Dec 2026): Sumo mode (queue mode 'sumo'): up to 11 players on one big round ring whose edge crumbles inward. Starts when 11 are queued, or with 2+ real players once the oldest waited 14 s; empty slots are server-side bots (Sim.botInput). Leavers are replaced by bots. Snapshot adds `su` (ring radius); `end` adds `pl` (places) and `kos`. Sumo rooms close at match end; private rooms stay 1v1.
- Clients may batch inputs: {t:'in', b:[[seq,x,y,d],...]} (max 4) – halves the counted incoming messages. Single {t:'in',s,x,y,d} still works.
- Hide & Seek: two houses (post-chain walls, two doors each); a hider inside is hidden from a seeker outside unless within 45 px.
- Fix: a match started from matchmake() inside the tick loop no longer stops the loop before its first tick.
