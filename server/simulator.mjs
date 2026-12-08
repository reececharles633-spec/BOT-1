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

import { handleSimMessage as handleProtocol } from '../src/lib/simulation.ts';
import { netPnl } from '../src/lib/multiplier.ts';

const TICK_MS = 500;
/**
 * Bleed rate and noise per tick, in points.
 *
 * These two numbers decide whether the synthetic chart has structure at all:
 * if the bleed dominates the noise every bar simply extends the trend, no swing
 * is ever a local extreme, and Strategy 1 has nothing to trade. Measured on 60
 * bars of M15/M1: this pair yields ~12-15 swings per 60 bars, matching a real
 * Boom chart, while still bleeding in the direction the instrument is known for.
 */
const DRIFT_POINTS = 0.1;
const NOISE_POINTS = 1.8;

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
      // Slow bleed with pullbacks.
      //
      // The bleed has to be *mean-reverting*, not monotonic. A one-way drift
      // produces a staircase where every bar makes a new high and no bar is ever
      // a local extreme, so no swing exists, no support zones can form and the
      // strategy has nothing to arm on — it looks idle but is really starved.
      // Real Boom/Crash ranges constantly, so the generator does too.
      // Drift must stay well below the noise floor. With drift 0.65 and noise
      // 0.35 every bar made a new low and made a new high in the same bar, so
      // `findSwings` returned nothing — no structure, no arming, no trades. The
      // ratio below is the one measured to give 12-15 swings per 60 bars, which
      // is what a real Boom chart looks like.
      const base = dir * DRIFT_POINTS;
      const noise = rnd(-NOISE_POINTS, NOISE_POINTS);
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
      // P/L comes from the shared multiplier model (src/lib/multiplier.ts) so the
      // Node simulator, the browser simulator and the backtest cannot drift.
      const profit = netPnl({
        direction: contract.direction,
        stake: contract.stake,
        entrySpot: contract.entrySpot,
        exitSpot: spot,
        multiplier: contract.multiplier,
      });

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


/**
 * Adapt a `SimSession` to the shared protocol handler. The handler itself lives
 * in `src/lib/simulation.ts` so the Node and in-browser simulators cannot drift.
 */
export function handleSimMessage(sim, session, msg) {
  handleProtocol(sessionAdapter(sim, session), msg);
}

/** Wrap a SimSession so it satisfies `SimSessionLike`. */
function sessionAdapter(sim, session) {
  return {
    get isAuthorized() {
      return session.authorized;
    },
    get activeLoginId() {
      return session.loginid;
    },
    get currentBalance() {
      return session.balance;
    },
    get currentCurrency() {
      return session.currency;
    },
    subscriptionState: session.subscriptions,
    contractStore: session.contracts,
    proposalStore: session.proposals,
    get nextContractId() {
      return 1092837400 + session.contractSeq++;
    },
    setAuthorized(value) {
      session.authorized = value;
    },
    setAccount(loginId, balance, currency) {
      session.loginid = loginId;
      session.balance = balance;
      session.currency = currency;
      session.isVirtual = !/^CR/i.test(loginId);
    },
    setBalance(value) {
      session.balance = value;
    },
    engineFor(symbol) {
      return sim.engines.get(symbol);
    },
    deliver(payload) {
      session.send(payload);
    },
    contractWire(contract, settled) {
      return sim.contractWire(contract, settled);
    },
    settle(contract, reason) {
      return sim.settle(session, contract, reason);
    },
    error(code, message, echo) {
      session.error(code, message, echo);
    },
  };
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
