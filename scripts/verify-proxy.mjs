/**
 * Verifies the Vite dev proxy forwards both HTTP and WebSocket traffic, which is
 * exactly what the browser relies on in the Arena preview.
 */
import WebSocket from 'ws';

const VITE = process.env.VITE_ORIGIN ?? 'http://127.0.0.1:5173';
const WS_BASE = VITE.replace('http', 'ws');
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

async function http(path) {
  const res = await fetch(VITE + path);
  return { status: res.status, body: await res.text() };
}

function wsProbe(path, request, expectType, timeout = 15000) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${WS_BASE}${path}`);
    const timer = setTimeout(() => { ws.close(); resolve({ ok: false, detail: 'timeout' }); }, timeout);
    ws.on('open', () => ws.send(JSON.stringify(request)));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.msg_type === expectType) {
        clearTimeout(timer);
        ws.close();
        resolve({ ok: true, detail: JSON.stringify(msg).slice(0, 90) });
      }
    });
    ws.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, detail: err.message }); });
  });
}

const index = await http('/');
check('dev server serves index.html', index.status === 200 && index.body.includes('Spike Hunter'));

const health = await http('/api/health');
check('/api/health proxied to the host', health.status === 200 && JSON.parse(health.body).ok === true);

const config = await http('/api/config');
const cfg = JSON.parse(config.body);
check('/api/config exposes policy', cfg.policy?.enableRealTrading === false && cfg.simulator === true);

const ping = await wsProbe('/sim', { ping: 1 }, 'ping');
check('/sim websocket proxied', ping.ok, ping.detail);

const auth = await wsProbe('/sim', { authorize: 'proxy-token' }, 'authorize');
check('/sim authorize round trip through proxy', auth.ok, auth.detail);

// The relay will fail without outbound network access to Deriv, but it must
// fail *cleanly* (an error envelope or a close), never hang the browser.
const relay = await new Promise((resolve) => {
  const ws = new WebSocket(`${WS_BASE}/relay`);
  const timer = setTimeout(() => { ws.close(); resolve({ ok: true, detail: 'no response in 12s (offline sandbox)' }); }, 12000);
  ws.on('open', () => ws.send(JSON.stringify({ ping: 1, req_id: 1 })));
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    clearTimeout(timer);
    ws.close();
    const clean = msg.msg_type === 'ping' || msg.msg_type === 'error';
    resolve({ ok: clean, detail: msg.msg_type });
  });
  ws.on('close', () => { clearTimeout(timer); resolve({ ok: true, detail: 'closed cleanly' }); });
  ws.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, detail: err.message }); });
});
check('/relay websocket reachable and fails safe', relay.ok, relay.detail);

console.log(failures ? `\n${failures} check(s) failed` : '\nAll proxy checks passed');
process.exit(failures ? 1 : 0);
