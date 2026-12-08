# Crackle Clash server on Cloudflare (Workers + 1 SQLite Durable Object, free plan)
- src/index.js: Worker (GET /healthz, GET /, 404, WebSocket upgrade -> DO "Lobby" named "main"). src/sim.js = copy of game7/server/sim.js (keep in sync).
- One DO holds all sockets, matchmaking and every match (protocol v2 unchanged). Hibernation API: 30 Hz loop runs only while a match/queue is active.
- Daily budget: DAILY_BUDGET (wrangler.toml, default 90000 DO request-equivalents, 1 per connect + 1/20 per incoming msg, resets 00:00 UTC).
  Over it: new connects get 503, queue/create/join get {t:'err',code:'busy'} -> client plays bots. Running matches finish.
- Local: npx wrangler dev --port 8787 ; NODE_PATH=node_modules node test/test-server.js  (SERVER=http://... to point elsewhere)
- Deploy: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler deploy
- Client: game7 src/config.js SERVER_URL, or SERVER_URL=wss://crackle-clash.<sub>.workers.dev bash src/build.sh
