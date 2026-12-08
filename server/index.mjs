/**
 * server/index.mjs — host process for the workstation.
 * ---------------------------------------------------------------------------
 *  • HTTP  /api/health, /api/config  — capability discovery for the browser
 *  • WS    /relay                    — policy-enforcing Deriv proxy
 *  • WS    /sim                      — protocol-compatible market simulator
 *  • static dist/ when started with --serve-dist (single-process production)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DerivRelay } from './relay.mjs';
import { Simulator, SimSession, handleSimMessage } from './simulator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── Minimal .env loader (no dotenv dependency) ───────────────────────────────
function loadEnv() {
  for (const file of ['.env.local', '.env']) {
    const full = path.join(ROOT, file);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (!(key in process.env)) process.env[key] = value;
    }
  }
}
loadEnv();

const PORT = Number(process.env.PORT ?? 8787);
const DERIV_WS_URL = process.env.DERIV_WS_URL ?? 'wss://ws.derivws.com/websockets/v3?app_id=1089';
const ENABLE_SIMULATOR = (process.env.ENABLE_SIMULATOR ?? 'true') !== 'false';
const SERVE_DIST = process.argv.includes('--serve-dist');

const config = {
  enableRealTrading: (process.env.ENABLE_REAL_TRADING ?? 'false') === 'true',
  maxStakePerTrade: Number(process.env.MAX_STAKE_PER_TRADE ?? 5),
  maxOpenPositions: Number(process.env.MAX_OPEN_POSITIONS ?? 3),
  killSwitchRealAccounts: (process.env.KILL_SWITCH_REAL_ACCOUNTS ?? 'false') === 'true',
};

const logs = [];
function log(level, message) {
  const line = `[${new Date().toISOString()}] ${level} ${message}`;
  logs.push(line);
  if (logs.length > 500) logs.shift();
  // eslint-disable-next-line no-console
  console.log(line);
}

// ── HTTP ────────────────────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

function serveStatic(req, res) {
  const dist = path.join(ROOT, 'dist');
  if (!fs.existsSync(dist)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'dist/ not found — run `npm run build` first.' }));
    return;
  }
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  let filePath = path.join(dist, urlPath === '/' ? 'index.html' : urlPath);
  // Prevent path traversal.
  if (!filePath.startsWith(dist)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // Missing files with an extension are real 404s — returning index.html for
    // a .js request makes the browser fail with a confusing MIME error.
    if (path.extname(urlPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    // Otherwise it's a client-side route: SPA fallback.
    filePath = path.join(dist, 'index.html');
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];

  if (url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        uptime: Math.round(process.uptime()),
        simulator: ENABLE_SIMULATOR,
        realTrading: config.enableRealTrading,
        node: process.version,
      }),
    );
    return;
  }

  if (url === '/api/config') {
    // Capability discovery — never exposes secrets, only policy.
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        relay: true,
        simulator: ENABLE_SIMULATOR,
        derivUrl: DERIV_WS_URL.replace(/authorize=[^&]*/g, ''),
        policy: config,
      }),
    );
    return;
  }

  if (SERVE_DIST) {
    serveStatic(req, res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found. The UI runs on the Vite dev server in development.' }));
});

// ── WebSockets ──────────────────────────────────────────────────────────────
const relayWss = new WebSocketServer({ noServer: true });
const simWss = new WebSocketServer({ noServer: true });

const relay = new DerivRelay({
  derivUrl: DERIV_WS_URL,
  ...config,
  log,
});

const simulator = ENABLE_SIMULATOR ? new Simulator({ log }) : null;
let simSeq = 1;

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const remote = `${req.socket.remoteAddress}:${req.socket.remotePort}`;

  if (pathname === '/relay') {
    relayWss.handleUpgrade(req, socket, head, (ws) => {
      log('INFO', `relay: client connected (${remote})`);
      relay.attach(ws, remote);
    });
    return;
  }

  if (pathname === '/sim') {
    if (!simulator) {
      socket.destroy();
      return;
    }
    simWss.handleUpgrade(req, socket, head, (ws) => {
      const session = new SimSession(simSeq++, ws);
      simulator.addSession(session);
      log('INFO', `sim: session ${session.id} opened (${remote})`);

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          session.error('InvalidRequest', 'Malformed JSON');
          return;
        }
        try {
          handleSimMessage(simulator, session, msg);
        } catch (err) {
          log('ERROR', `sim: handler threw: ${err.message}`);
          session.error('InternalError', err.message, msg);
        }
      });
      ws.on('close', () => {
        simulator.removeSession(session);
        log('INFO', `sim: session ${session.id} closed`);
      });
      ws.on('error', (err) => log('ERROR', `sim: socket error ${err.message}`));
    });
    return;
  }

  socket.destroy();
});

server.listen(PORT, '0.0.0.0', () => {
  log('INFO', `host listening on 0.0.0.0:${PORT}`);
  log('INFO', `deriv upstream: ${DERIV_WS_URL.replace(/authorize=[^&]*/g, '')}`);
  log('INFO', `simulator: ${ENABLE_SIMULATOR ? 'enabled at /sim' : 'disabled'}`);
  log('INFO', `relay policy: maxStake=${config.maxStakePerTrade} maxOpen=${config.maxOpenPositions} realTrading=${config.enableRealTrading}`);
});

// ── Graceful shutdown ───────────────────────────────────────────────────────
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log('INFO', `${signal} received — shutting down`);
    simulator?.dispose();
    relayWss.close();
    simWss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

process.on('unhandledRejection', (reason) => {
  log('ERROR', `unhandled rejection: ${reason instanceof Error ? reason.stack : String(reason)}`);
});
process.on('uncaughtException', (err) => {
  log('ERROR', `uncaught exception: ${err.stack ?? err.message}`);
});

export { server };
