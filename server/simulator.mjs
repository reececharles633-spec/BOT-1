/**
 * simulator.mjs — a Deriv v3 WebSocket *protocol-compatible* market simulator.
 * ---------------------------------------------------------------------------
 * Purpose: let the workstation be exercised end-to-end (ticks, candles,
 * proposals, buys, sells, P/L, settlement) with zero credentials and zero
 * network access to Deriv. It intentionally speaks the same JSON shapes as the
 * real API, so the browser client code is identical in every transport mode.
 *
 * It is NOT a backtest engine and NOT a price oracle — Boom/Crash mechanics are
 * modelled statistically (slow bleed + rare asymmetric spike).
 */

const TICK_MS = 500;
const SPIKE_ODDS = { BOOM1000: 1 / 700, BOOM500: 1 / 350, CRASH1000: 1 / 700, CRASH500: 1 / 350 };

const SYMBOLS = {
  BOOM1000: { base: 10452.1, kind: 'boom', spike: [42, 85], pip: 2 },
  BOOM500: { base: 8721.44, kind: 'boom', spike: [22, 50], pip: 2 },
  CRASH1000: { base: 9638.72, kind: 'crash', spike: [42, 85], pip: 2 },
  CRASH500: { base: 6120.15, kind: 'crash', spike: [22, 50], pip: 2 },
};

const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const rnd = (min, max) => min + Math.random() * (max - min);

class SymbolEngine {
  constructor(code) {
    this.code = code;
    const meta = SYMBOLS[code];
    this.meta = meta;
    this.price = meta.base;
    this.tickCount = 0;
    this.history = [];
    this.lastTickAt = 0;
    this.nextSpikeIn = Math.floor(rnd(60, 240));
    this.seedHistory();
  }

  /**
   * Build a plausible pre-existing tick history so the chart, the swing
   * detector and the zone builder all have real structure to work with on
   * first paint. Older data is coarser (30s spacing) so we get ~30 M15 bars
   * without generating tens of thousands of objects.
   */
  seedHistory() {
    const now = Math.floor(Date.now() / 1000);
    const ticks = [];
    let p = this.price;
    let epoch = now - 27_000; // ~7.5 hours back

    // Coarse pass: 30s spacing → plenty of M5/M15 structure.
    for (let i = 0; i < 900; i += 1) {
      p = this.next(p, false).price;
      ticks.push({ epoch, quote: p });
      epoch += 30;
    }
    // Fine pass: 2s spacing → realistic M1 bars up to the present.
    for (let i = 0; i < 600; i += 1) {
      p = this.next(p, false).price;
      ticks.push({ epoch, quote: p });
      epoch += 2;
    }

    this.price = p;
    this.history = ticks;
    // Restart live spike bookkeeping so the first live spike is unpredictable.
    this.tickCount = 0;
    this.nextSpikeIn = Math.floor(rnd(30, 180));
  }

  /** Advance one tick. `warmup` skips spike bookkeeping for seeded history. */
  next(prevPrice = this.price, warmup = false) {
    const { kind, spike } = this.meta;
    const dir = kind === 'boom' ? -1 : 1; // bleed direction
    let delta;
    let spiked = false;

    if (!warmup) {
      this.tickCount += 1;
      if (this.tickCount >= this.nextSpikeIn) {
        delta = dir === -1 ? rnd(spike[0], spike[1]) : -rnd(spike[0], spike[1]);
        spiked = true;
        this.tickCount = 0;
        this.nextSpikeIn = Math.floor(rnd(60, 260));
      }
    }

    if (delta === undefined) {
      // Slow bleed with noise: mostly directional, occasional counter-wiggle.
      const base = dir * rnd(0.15, 1.15);
      const noise = rnd(-0.35, 0.35);
      delta = base + noise;
    }

    const price = Math.max(0.01, round(prevPrice + delta, this.meta.pip));
    return { price, delta: round(price - prevPrice, this.meta.pip), spiked };
  }

  get current() {
    return this.price;
  }

  /** Produce ticks up to now, appending to history on a fixed cadence. */
  pump() {
    const now = Date.now();
    if (!this.lastTickAt) this.lastTickAt = now;
    const due = Math.floor((now - this.lastTickAt) / TICK_MS);
    if (due <= 0) return [];
    const out = [];
    for (let i = 0; i < Math.min(due, 20); i += 1) {
      const { price } = this.next(this.price);
      this.price = price;
      const epoch = Math.floor(now / 1000);
      const tick = { epoch, quote: price, symbol: this.code, pip_size: this.meta.pip };
      this.history.push({ epoch, quote: price });
      if (this.history.length > 12_000) this.history = this.history.slice(-12_000);
      out.push(tick);
    }
    this.lastTickAt = now;
    return out;
  }

  candles(granularity, count) {
    const buckets = new Map();
    for (const t of this.history) {
      const bucket = Math.floor(t.epoch / granularity) * granularity;
      const c = buckets.get(bucket);
      if (c) {
        c.high = Math.max(c.high, t.quote);
        c.low = Math.min(c.low, t.quote);
        c.close = t.quote;
      } else {
        buckets.set(bucket, {
          epoch: bucket,
          open: t.quote,
          high: t.quote,
          low: t.quote,
          close: t.quote,
        });
      }
    }
    return [...buckets.values()].sort((a, b) => a.epoch - b.epoch).slice(-count);
  }
}

export class Simulator {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.engines = new Map(Object.keys(SYMBOLS).map((s) => [s, new SymbolEngine(s)]));
    this.sessions = new Set();
    this.timer = setInterval(() => this.broadcastTicks(), TICK_MS);
    if (this.timer.unref) this.timer.unref();
  }

  dispose() {
    clearInterval(this.timer);
    this.sessions.clear();
  }

  broadcastTicks() {
    const perSymbol = new Map();
    for (const [code, engine] of this.engines) perSymbol.set(code, engine.pump());

    for (const session of this.sessions) {
      for (const [code, ticks] of perSymbol) {
        if (!ticks.length) continue;
        if (session.subscriptions.ticks.has(code)) {
          for (const tick of ticks) {
            session.send({
              msg_type: 'tick',
              tick,
              subscription: { id: `sim-ticks-${code}-${session.id}` },
              echo_req: { ticks: code, subscribe: 1 },
            });
          }
        }
      }
      this.pumpContracts(session);
    }
  }

  /** Re-value open contracts and settle those that hit their limits. */
  pumpContracts(session) {
    for (const contract of [...session.contracts.values()]) {
      const engine = this.engines.get(contract.symbol);
      if (!engine) continue;
      const spot = engine.current;
      const pct = (spot - contract.entrySpot) / contract.entrySpot;
      const signed = contract.direction === 'BUY' ? pct : -pct;
      // Deriv multiplier P/L: percentage move × multiplier × stake, minus commission.
      const commission = contract.stake * 0.005;
      let profit = round(contract.stake * contract.multiplier * signed * 100 - commission, 2);
      // Multiplier losses cannot exceed the stake.
      profit = Math.max(profit, -contract.stake);

      contract.currentSpot = spot;
      contract.profit = profit;

      const hitStop = contract.stopLossPrice != null &&
        (contract.direction === 'BUY' ? spot <= contract.stopLossPrice : spot >= contract.stopLossPrice);
      const hitTake = contract.takeProfitPrice != null &&
        (contract.direction === 'BUY' ? spot >= contract.takeProfitPrice : spot <= contract.takeProfitPrice);

      if (hitStop || hitTake) {
        this.settle(session, contract, hitStop ? 'stop-loss hit' : 'take-profit hit');
        continue;
      }

      if (session.subscriptions.contracts.has(contract.id) || session.subscriptions.allContracts) {
        session.send({
          msg_type: 'proposal_open_contract',
          proposal_open_contract: this.contractWire(contract, false),
          subscription: { id: `sim-contract-${contract.id}` },
        });
      }
    }
  }

  contractWire(contract, settled) {
    const engine = this.engines.get(contract.symbol);
    const spot = engine ? engine.current : contract.currentSpot;
    return {
      contract_id: contract.id,
      contract_type: contract.contractType,
      symbol: contract.symbol,
      buy_price: contract.stake,
      entry_spot: contract.entrySpot,
      entry_tick_time: Math.floor(contract.openedAt / 1000),
      purchase_time: Math.floor(contract.openedAt / 1000),
      current_spot: spot,
      profit: round(contract.profit, 2),
      multiplier: contract.multiplier,
      longcode: contract.longcode,
      is_sold: settled ? 1 : 0,
      status: settled ? (contract.profit >= 0 ? 'won' : 'lost') : 'open',
      sell_price: settled ? round(contract.stake + contract.profit, 2) : undefined,
      exit_tick: settled ? spot : undefined,
      exit_tick_time: settled ? Math.floor(Date.now() / 1000) : undefined,
    };
  }

  settle(session, contract, reason) {
    const engine = this.engines.get(contract.symbol);
    const spot = engine ? engine.current : contract.currentSpot;
    contract.settled = true;
    contract.closedAt = Date.now();
    contract.exitSpot = spot;
    session.contracts.delete(contract.id);
    session.subscriptions.contracts.delete(contract.id);

    session.send({
      msg_type: 'proposal_open_contract',
      proposal_open_contract: this.contractWire({ ...contract, profit: contract.profit }, true),
      subscription: { id: `sim-contract-${contract.id}` },
    });
    this.log(`sim: contract ${contract.id} settled (${reason}) pnl=${contract.profit}`);
  }

  addSession(session) {
    this.sessions.add(session);
  }

  removeSession(session) {
    this.sessions.delete(session);
  }
}

/** Handle one parsed protocol message from a browser client. */
export function handleSimMessage(sim, session, msg) {
  /** Correlated reply to the request currently being handled. */
  const reply = (payload) => session.send(payload, msg);

  if (msg.ping) {
    reply({ msg_type: 'ping', ping: 'pong' });
    return;
  }

  if (msg.authorize) {
    const token = String(msg.authorize);
    session.authorized = true;
    // Deterministic demo account derived from the token so reloads are stable.
    const isReal = /^cr/i.test(token);
    const loginid = isReal ? 'CR' + String(token.length).padStart(3, '0') + '441' : 'VRTC' + (100000 + (token.length * 7919) % 899999);
    session.loginid = loginid;
    session.balance = isReal ? 4500 : 10000;
    session.currency = 'USD';
    session.isVirtual = !isReal;

    reply({
      msg_type: 'authorize',
      authorize: {
        loginid,
        user_id: 4242,
        email: 'simulator@local',
        fullname: 'Simulator Session',
        currency: 'USD',
        balance: session.balance,
        is_virtual: isReal ? 0 : 1,
        scopes: ['read', 'trade'],
        landing_company_name: isReal ? 'svg' : 'virtual',
        account_list: [
          {
            loginid,
            currency: 'USD',
            is_virtual: isReal ? 0 : 1,
            is_disabled: 0,
            account_type: isReal ? 'trading' : 'virtual',
            account_category: isReal ? 'trading' : 'wallet',
          },
        ],
      },
    });
    return;
  }

  if (msg.balance) {
    if (!session.authorized) return session.error(401, 'Please log in', msg);
    session.subscriptions.balance = true;
    reply({
      msg_type: 'balance',
      balance: { balance: round(session.balance, 2), currency: session.currency, loginid: session.loginid },
      subscription: msg.subscribe ? { id: `sim-balance-${session.id}` } : undefined,
    });
    return;
  }

  if (msg.ticks) {
    const code = msg.ticks;
    if (!sim.engines.has(code)) return session.error('InvalidSymbol', `Unknown symbol ${code}`, msg);
    session.subscriptions.ticks.add(code);
    const engine = sim.engines.get(code);
    // Acknowledge the subscription so the client can correlate it...
    reply({ msg_type: 'tick', subscription: { id: `sim-ticks-${code}-${session.id}` }, tick: undefined });
    // ...then stream a short backlog so the UI paints immediately.
    for (const t of engine.history.slice(-30)) {
      session.send({
        msg_type: 'tick',
        tick: { epoch: t.epoch, quote: t.quote, symbol: code },
        subscription: { id: `sim-ticks-${code}-${session.id}` },
      });
    }
    return;
  }

  if (msg.forget) {
    session.subscriptions.ticks.clear();
    session.subscriptions.contracts.clear();
    session.subscriptions.allContracts = false;
    reply({ msg_type: 'forget', forget: msg.forget });
    return;
  }

  if (msg.ticks_history) {
    const code = msg.ticks_history;
    const engine = sim.engines.get(code);
    if (!engine) return session.error('InvalidSymbol', `Unknown symbol ${code}`, msg);
    const granularity = Number(msg.granularity || 60);
    const count = Number(msg.count || 120);
    if (msg.style === 'candles') {
      reply({ msg_type: 'candles', candles: engine.candles(granularity, count) });
    } else {
      reply({
        msg_type: 'history',
        history: {
          prices: engine.history.slice(-count).map((t) => t.quote),
          times: engine.history.slice(-count).map((t) => t.epoch),
        },
      });
    }
    return;
  }

  if (msg.proposal) {
    if (!session.authorized) return session.error(401, 'Please log in', msg);
    const engine = sim.engines.get(msg.symbol);
    if (!engine) return session.error('InvalidSymbol', `Unknown symbol ${msg.symbol}`, msg);
    const amount = Number(msg.amount);
    if (!amount || amount <= 0) return session.error('InputValidationFailed', 'Invalid stake', msg);
    if (msg.contract_type !== 'MULTUP' && msg.contract_type !== 'MULTDOWN') {
      return session.error('ContractCreationFailure', 'Simulator supports multiplier contracts only', msg);
    }
    const id = `sim-prop-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    session.proposals.set(id, {
      id,
      amount,
      symbol: msg.symbol,
      contractType: msg.contract_type,
      multiplier: Number(msg.multiplier || 100),
      spot: engine.current,
      limitOrder: msg.limit_order || {},
    });
    reply({
      msg_type: 'proposal',
      proposal: {
        id,
        ask_price: amount,
        payout: round(amount * 1.05, 2),
        spot: engine.current,
        spot_time: Math.floor(Date.now() / 1000),
        commission: round(amount * 0.005, 2),
        longcode: `Simulated ${msg.contract_type} ${msg.symbol} x${msg.multiplier}`,
      },
    });
    return;
  }

  if (msg.buy) {
    if (!session.authorized) return session.error(401, 'Please log in', msg);
    const proposal = session.proposals.get(msg.buy);
    if (!proposal) return session.error('ContractBuyValidationError', 'Unknown proposal', msg);
    if (session.balance < proposal.amount) return session.error('InsufficientBalance', 'Not enough balance', msg);

    const contractId = 1092837400 + session.contractSeq++;
    const direction = proposal.contractType === 'MULTUP' ? 'BUY' : 'SELL';
    const contract = {
      id: contractId,
      symbol: proposal.symbol,
      contractType: proposal.contractType,
      direction,
      stake: proposal.amount,
      entrySpot: proposal.spot,
      currentSpot: proposal.spot,
      multiplier: proposal.multiplier,
      profit: 0,
      openedAt: Date.now(),
      longcode: proposal.longcode || `Sim ${proposal.contractType} ${proposal.symbol}`,
      stopLossPrice: null,
      takeProfitPrice: null,
    };

    const lo = proposal.limitOrder || {};
    if (lo.stop_loss) {
      contract.stopLossPrice = round(direction === 'BUY' ? proposal.spot - lo.stop_loss : proposal.spot + lo.stop_loss, 4);
    }
    if (lo.take_profit) {
      contract.takeProfitPrice = round(direction === 'BUY' ? proposal.spot + lo.take_profit : proposal.spot - lo.take_profit, 4);
    }

    session.balance = round(session.balance - proposal.amount, 2);
    session.contracts.set(contractId, contract);
    session.proposals.delete(msg.buy);
    // The buyer is automatically subscribed to their own contract's P/L,
    // matching Deriv's behaviour for the buying connection.
    session.subscriptions.contracts.add(contractId);

    reply({
      msg_type: 'buy',
      buy: {
        contract_id: contractId,
        buy_price: proposal.amount,
        payout: round(proposal.amount * 1.05, 2),
        longcode: contract.longcode,
        start_time: Math.floor(Date.now() / 1000),
        balance_after: session.balance,
      },
    });
    session.send({
      msg_type: 'proposal_open_contract',
      proposal_open_contract: sim.contractWire(contract, false),
      subscription: { id: `sim-contract-${contractId}` },
    });
    session.send({
      msg_type: 'balance',
      balance: { balance: session.balance, currency: session.currency, loginid: session.loginid },
      subscription: { id: `sim-balance-${session.id}` },
    });
    return;
  }

  if (msg.proposal_open_contract) {
    if (!session.authorized) return session.error(401, 'Please log in', msg);
    if (msg.contract_id) {
      const contract = session.contracts.get(Number(msg.contract_id));
      if (!contract) return session.error('ContractNotFound', 'Unknown contract', msg);
      session.subscriptions.contracts.add(contract.id);
      reply({
        msg_type: 'proposal_open_contract',
        proposal_open_contract: sim.contractWire(contract, false),
        subscription: { id: `sim-contract-${contract.id}` },
      });
    } else {
      session.subscriptions.allContracts = Boolean(msg.subscribe);
      const open = [...session.contracts.values()];
      // Acknowledge even with no open contracts, so the client isn't left waiting.
      reply({
        msg_type: 'proposal_open_contract',
        proposal_open_contract: open.length ? sim.contractWire(open[0], false) : { contract_id: 0 },
        subscription: msg.subscribe ? { id: `sim-all-contracts-${session.id}` } : undefined,
      });
      for (const contract of open.slice(1)) {
        session.send({
          msg_type: 'proposal_open_contract',
          proposal_open_contract: sim.contractWire(contract, false),
          subscription: { id: `sim-contract-${contract.id}` },
        });
      }
    }
    return;
  }

  if (msg.sell) {
    if (!session.authorized) return session.error(401, 'Please log in', msg);
    const contract = session.contracts.get(Number(msg.sell));
    if (!contract) return session.error('ContractNotFound', 'Unknown contract', msg);
    session.balance = round(session.balance + contract.stake + contract.profit, 2);
    // Reply to the sell *before* the settlement stream update, mirroring Deriv:
    // the client's sell promise resolves first, then the settled contract pops.
    reply({
      msg_type: 'sell',
      sell: {
        sold_for: round(contract.stake + contract.profit, 2),
        balance_after: session.balance,
        transaction_id: Date.now(),
        contract_id: contract.id,
      },
    });
    sim.settle(session, contract, 'manual close');
    session.send({
      msg_type: 'balance',
      balance: { balance: session.balance, currency: session.currency, loginid: session.loginid },
      subscription: { id: `sim-balance-${session.id}` },
    });
    return;
  }

  if (msg.active_symbols) {
    reply({
      msg_type: 'active_symbols',
      active_symbols: Object.entries(SYMBOLS).map(([symbol, meta]) => ({
        symbol,
        display_name: symbol,
        market: 'synthetic_index',
        submarket: 'random_index',
        pip: meta.pip * 0.01,
        exchange_is_open: 1,
      })),
    });
    return;
  }

  // Unknown request: mirror Deriv's error envelope rather than going silent.
  session.error('UnrecognisedRequest', `Simulator does not implement "${Object.keys(msg)[0]}"`, msg);
}

/** Deriv-style echo of the request, with secrets withheld. */
function echoStub(msg) {
  const { req_id: _ignored, ...rest } = msg;
  if (rest.authorize) rest.authorize = '***';
  return rest;
}

export class SimSession {
  constructor(id, socket) {
    this.id = id;
    this.socket = socket;
    this.authorized = false;
    this.loginid = null;
    this.balance = 0;
    this.currency = 'USD';
    this.isVirtual = true;
    this.contracts = new Map();
    this.proposals = new Map();
    this.contractSeq = 1;
    this.subscriptions = { ticks: new Set(), contracts: new Set(), balance: false, allContracts: false };
  }

  /**
   * Send a message. Passing `echo` (a request object with a numeric req_id)
   * makes this a *correlated reply*; omitting it marks a stream update, which
   * Deriv sends without req_id.
   */
  send(payload, echo = undefined) {
    if (this.socket.readyState !== 1) return;
    const out = { ...payload };
    if (echo && typeof echo.req_id === 'number') out.req_id = echo.req_id;
    if (echo) out.echo_req = out.echo_req ?? echoStub(echo);
    // Strip undefined fields so the wire format matches Deriv's.
    for (const key of Object.keys(out)) {
      if (out[key] === undefined) delete out[key];
    }
    const clean = JSON.parse(JSON.stringify(out));
    this.socket.send(JSON.stringify(clean));
  }

  error(code, message, echo) {
    this.send({ msg_type: 'error', error: { code, message } }, echo);
  }
}
