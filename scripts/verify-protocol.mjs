/**
 * scripts/verify-protocol.mjs
 * Exercises the bundled simulator over a real WebSocket using the exact request
 * shapes the browser client sends. Run with: node scripts/verify-protocol.mjs
 */
import WebSocket from 'ws';

const URL = process.env.SIM_URL ?? 'ws://127.0.0.1:8787/sim';
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const ws = new WebSocket(URL);
let reqId = 1;

const waiters = new Map();
const streamHandlers = [];

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (typeof msg.req_id === 'number' && waiters.has(msg.req_id)) {
    waiters.get(msg.req_id)(msg);
    waiters.delete(msg.req_id);
    return;
  }
  for (const h of [...streamHandlers]) h(msg);
});

function request(payload, label = 'req', timeout = 8000) {
  return new Promise((resolve, reject) => {
    const id = reqId++;
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error(`${label} timed out`));
    }, timeout);
    waiters.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(`${label}: ${msg.error.message}`));
      else resolve(msg);
    });
    ws.send(JSON.stringify({ ...payload, req_id: id }));
  });
}

const waitFor = (predicate, label, timeout = 8000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const i = streamHandlers.indexOf(handler);
      if (i >= 0) streamHandlers.splice(i, 1);
      reject(new Error(`${label} timed out`));
    }, timeout);
    const handler = (msg) => {
      if (predicate(msg)) {
        clearTimeout(timer);
        const i = streamHandlers.indexOf(handler);
        if (i >= 0) streamHandlers.splice(i, 1);
        resolve(msg);
      }
    };
    streamHandlers.push(handler);
  });

ws.on('open', async () => {
  try {
    // 1. Heartbeat
    const pong = await request({ ping: 1 }, 'ping');
    check('ping/pong round trip', pong.msg_type === 'ping' || pong.msg_type === 'pong', pong.msg_type);

    // 2. Unauthorized order is refused (safety path)
    let refused = false;
    try {
      await request({ proposal: 1, amount: 1, symbol: 'BOOM1000', contract_type: 'MULTUP', currency: 'USD', multiplier: 100 }, 'proposal-before-auth');
    } catch (err) {
      refused = /log in/i.test(err.message);
    }
    check('orders refused before authorize', refused);

    // 3. Authorize
    const auth = await request({ authorize: 'demo-token-12345' }, 'authorize');
    const a = auth.authorize;
    check('authorize returns loginid', Boolean(a?.loginid), a?.loginid);
    check('authorize reports demo account', a?.is_virtual === 1);
    check('account_list present', Array.isArray(a?.account_list) && a.account_list.length === 1);

    // 4. Balance subscription
    const balance = await request({ balance: 1, subscribe: 1 }, 'balance');
    check('balance returned', typeof balance.balance?.balance === 'number', String(balance.balance?.balance));

    // 5. Historical candles (3 timeframes)
    for (const granularity of [60, 300, 900]) {
      const res = await request({ ticks_history: 'BOOM1000', style: 'candles', granularity, count: 120, end: 'latest' }, `candles-${granularity}`);
      const candles = res.candles ?? [];
      const ordered = candles.every((c, i) => i === 0 || candleTime(candles[i - 1]) < candleTime(c));
      check(`candles M${granularity / 60} (${candles.length} bars, ordered)`, candles.length >= 5 && ordered);
    }

    // 6. Live tick stream
    await request({ ticks: 'BOOM1000', subscribe: 1 }, 'ticks-subscribe');
    const tick = await waitFor((m) => m.msg_type === 'tick' && m.tick?.symbol === 'BOOM1000', 'live tick');
    const t1 = tick.tick;
    check('live tick has quote+epoch', typeof t1.quote === 'number' && typeof t1.epoch === 'number', `${t1.quote}@${t1.epoch}`);
    const tick2 = await waitFor((m) => m.msg_type === 'tick' && m.tick !== undefined, 'second tick');
    check('ticks keep streaming', typeof tick2.tick.quote === 'number');

    // 7. Proposal → buy → open contract → sell
    const proposal = await request(
      { proposal: 1, amount: 0.5, basis: 'stake', contract_type: 'MULTUP', currency: 'USD', symbol: 'BOOM1000', multiplier: 100 },
      'proposal',
    );
    check('proposal returns id + spot', Boolean(proposal.proposal?.id) && proposal.proposal.spot > 0, `id=${proposal.proposal?.id}`);

    const buy = await request({ buy: proposal.proposal.id, price: 0.5 }, 'buy');
    const contractId = buy.buy?.contract_id;
    check('buy returns contract_id', Boolean(contractId), String(contractId));

    const openContract = await waitFor(
      (m) => m.msg_type === 'proposal_open_contract' && String(m.proposal_open_contract?.contract_id) === String(contractId),
      'open contract stream',
    );
    const poc = openContract.proposal_open_contract;
    check('contract stream carries entry/current spot', Boolean(poc.entry_spot) && typeof poc.profit === 'number', `entry=${poc.entry_spot} pnl=${poc.profit}`);

    // Wait for at least one P/L update
    const pnlUpdate = await waitFor(
      (m) => m.msg_type === 'proposal_open_contract' && String(m.proposal_open_contract?.contract_id) === String(contractId),
      'pnl update',
      10000,
    );
    check('live P/L updates flowing', typeof pnlUpdate.proposal_open_contract?.profit === 'number', `pnl=${pnlUpdate.proposal_open_contract?.profit}`);

    const sell = await request({ sell: contractId, price: 0 }, 'sell');
    check('sell returns sold_for + balance_after', typeof sell.sell?.sold_for === 'number', `sold_for=${sell.sell?.sold_for}`);

    const settled = await waitFor(
      (m) => m.msg_type === 'proposal_open_contract' && m.proposal_open_contract?.is_sold === 1,
      'settlement',
    );
    check('settlement reports exit tick + status', Boolean(settled.proposal_open_contract.exit_tick), `status=${settled.proposal_open_contract.status}`);

    // 8. Direction restriction at the API layer (Crash MULTUP should be refused by our client, but the sim accepts anything; verify error envelope instead)
    let errEnvelope = false;
    try {
      await request({ nonsense_call: 1 }, 'unknown');
    } catch (err) {
      errEnvelope = /does not implement/i.test(err.message);
    }
    check('unknown requests get a Deriv-style error envelope', errEnvelope);

    // 9. Balance decreased after buy (stake locked)
    const bal2 = await request({ balance: 1 }, 'balance-2');
    check('balance reflects stake', bal2.balance.balance <= balance.balance.balance, `${balance.balance.balance} → ${bal2.balance.balance}`);
  } catch (err) {
    check('harness completed without throwing', false, err.message);
  } finally {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    ws.close();
    process.exit(failed.length ? 1 : 0);
  }
});

ws.on('error', (err) => {
  console.error('socket error', err.message);
  process.exit(1);
});

function candleTime(c) {
  return c.epoch ?? c.time;
}
