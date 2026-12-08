/**
 * simulation.ts — the Deriv v3 protocol handler, shared by both simulators.
 * ---------------------------------------------------------------------------
 * `server/simulator.mjs` (Node/WebSocket) and
 * `src/services/browserSimulator.ts` (in-browser, for serverless hosting) both
 * delegate message handling here. One implementation means the two cannot drift
 * apart, which is the only way the browser build stays a faithful stand-in for
 * the real API.
 *
 * The handler is transport-agnostic: it talks to a `SimSessionLike`, never to a
 * socket directly.
 */

export interface SimMessage {
  req_id?: number;
  ping?: number;
  authorize?: string;
  balance?: number;
  subscribe?: number;
  ticks?: string;
  ticks_history?: string;
  style?: string;
  granularity?: number;
  count?: number;
  end?: string;
  forget?: string;
  proposal?: number;
  amount?: number;
  basis?: string;
  contract_type?: string;
  currency?: string;
  symbol?: string;
  multiplier?: number | string;
  limit_order?: { stop_loss?: number; take_profit?: number };
  buy?: string;
  sell?: number | string;
  proposal_open_contract?: number;
  contract_id?: number | string;
  active_symbols?: string;
  buy_contract_for_multiple_accounts?: number;
  tokens?: string[];
  price?: number;
  [key: string]: unknown;
}

/** An outbound wire message (reply or stream update). */
export type SimWireMessage = {
  msg_type: string;
  req_id?: number;
  echo_req?: Record<string, unknown>;
  subscription?: { id: string };
  [key: string]: unknown;
};

export interface SimCandle {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface SimEngineLike {
  history: { epoch: number; quote: number }[];
  current: number;
  candles(granularity: number, count: number): SimCandle[];
}

export interface SimContractLike {
  id: number;
  symbol: string;
  contractType: string;
  direction: 'BUY' | 'SELL';
  stake: number;
  entrySpot: number;
  currentSpot: number;
  multiplier: number;
  profit: number;
  openedAt: number;
  longcode: string;
  stopLossPrice: number | null;
  takeProfitPrice: number | null;
}

export interface SimProposalLike {
  id: string;
  amount: number;
  symbol: string;
  contractType: string;
  multiplier: number;
  spot: number;
  limitOrder: { stop_loss?: number; take_profit?: number };
  longcode?: string;
}

/** Everything the handler needs from a session, real socket or not. */
export interface SimSessionLike {
  readonly isAuthorized: boolean;
  readonly activeLoginId: string | null;
  readonly currentBalance: number;
  readonly currentCurrency: string;
  readonly subscriptionState: {
    ticks: Set<string>;
    contracts: Set<number>;
    balance: boolean;
    allContracts: boolean;
  };
  readonly contractStore: Map<number, SimContractLike>;
  readonly proposalStore: Map<string, SimProposalLike>;
  readonly nextContractId: number;
  setAuthorized(authorized: boolean): void;
  setAccount(loginId: string, balance: number, currency: string): void;
  setBalance(balance: number): void;
  engineFor(symbol: string): SimEngineLike | undefined;
  /** Send a wire message (reply or stream update) to the client. */
  deliver(payload: SimWireMessage): void;
  contractWire(contract: SimContractLike, settled: boolean): Record<string, unknown>;
  settle(contract: SimContractLike, reason: string): void;
  error(code: string, message: string, echo?: SimMessage): void;
}

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/** Deriv-style echo of the request, with secrets withheld. */
function echoStub(msg: SimMessage): Record<string, unknown> {
  const { req_id: _ignored, ...rest } = msg;
  if (rest.authorize) rest.authorize = '***';
  return rest;
}

/**
 * Handle one parsed protocol message. Every reply carries the caller's req_id so
 * the client can correlate it; stream updates deliberately do not.
 */
export function handleSimMessage(session: SimSessionLike, msg: SimMessage): void {
  const reply = (payload: SimWireMessage) =>
    session.deliver({ ...payload, req_id: msg.req_id, echo_req: echoStub(msg) });

  if (msg.ping) {
    reply({ msg_type: 'ping', ping: 'pong' });
    return;
  }

  if (msg.authorize) {
    const token = String(msg.authorize);
    // A token containing "cr" previews a real-account layout; anything else is demo.
    const isReal = /^cr/i.test(token);
    const loginId = isReal
      ? `CR${String(token.length).padStart(3, '0')}441`
      : `VRTC${100_000 + ((token.length * 7919) % 899_999)}`;

    session.setAuthorized(true);
    session.setAccount(loginId, isReal ? 4500 : 10000, 'USD');

    reply({
      msg_type: 'authorize',
      authorize: {
        loginid: loginId,
        user_id: 4242,
        email: 'simulator@local',
        fullname: 'Simulator Session',
        currency: 'USD',
        balance: session.currentBalance,
        is_virtual: isReal ? 0 : 1,
        scopes: ['read', 'trade'],
        landing_company_name: isReal ? 'svg' : 'virtual',
        account_list: [
          {
            loginid: loginId,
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
    if (!session.isAuthorized) return session.error('PleaseAuthenticate', 'Please log in', msg);
    session.subscriptionState.balance = true;
    reply({
      msg_type: 'balance',
      balance: {
        balance: round(session.currentBalance, 2),
        currency: session.currentCurrency,
        loginid: session.activeLoginId,
      },
      subscription: msg.subscribe ? { id: 'sim-balance' } : undefined,
    });
    return;
  }

  if (msg.ticks) {
    const code = msg.ticks;
    const engine = session.engineFor(code);
    if (!engine) return session.error('InvalidSymbol', `Unknown symbol ${code}`, msg);

    session.subscriptionState.ticks.add(code);
    // Acknowledge so the client can bind the subscription id…
    reply({ msg_type: 'tick', subscription: { id: `sim-ticks-${code}` } });
    // …then replay a short backlog so the chart paints immediately.
    for (const t of engine.history.slice(-30)) {
      session.deliver({
        msg_type: 'tick',
        tick: { epoch: t.epoch, quote: t.quote, symbol: code },
        subscription: { id: `sim-ticks-${code}` },
      });
    }
    return;
  }

  if (msg.forget) {
    session.subscriptionState.ticks.clear();
    session.subscriptionState.contracts.clear();
    session.subscriptionState.allContracts = false;
    reply({ msg_type: 'forget', forget: msg.forget });
    return;
  }

  if (msg.ticks_history) {
    const code = msg.ticks_history;
    const engine = session.engineFor(code);
    if (!engine) return session.error('InvalidSymbol', `Unknown symbol ${code}`, msg);

    const granularity = Number(msg.granularity || 60);
    const count = Number(msg.count || 120);
    // `end` is a paging cursor: epoch seconds, or "latest". Backtests walk
    // backwards through history, so ignoring it would return the same tail
    // forever and stall the pager.
    const end = msg.end == null || msg.end === 'latest' ? Infinity : Number(msg.end);

    if (msg.style === 'candles') {
      reply({ msg_type: 'candles', candles: engine.candles(granularity, count) });
    } else {
      const upTo = Number.isFinite(end) ? engine.history.filter((t) => t.epoch <= end) : engine.history;
      const tail = upTo.slice(-count);
      reply({
        msg_type: 'history',
        history: { prices: tail.map((t) => t.quote), times: tail.map((t) => t.epoch) },
      });
    }
    return;
  }

  if (msg.proposal) {
    if (!session.isAuthorized) return session.error('PleaseAuthenticate', 'Please log in', msg);
    const engine = session.engineFor(String(msg.symbol));
    if (!engine) return session.error('InvalidSymbol', `Unknown symbol ${msg.symbol}`, msg);

    const amount = Number(msg.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return session.error('InputValidationFailed', 'Invalid stake', msg);
    }
    if (msg.contract_type !== 'MULTUP' && msg.contract_type !== 'MULTDOWN') {
      return session.error('ContractCreationFailure', 'Simulator supports multiplier contracts only', msg);
    }

    const id = `sim-prop-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const longcode = `Simulated ${msg.contract_type} ${msg.symbol} x${msg.multiplier ?? 100}`;
    session.proposalStore.set(id, {
      id,
      amount,
      symbol: String(msg.symbol),
      contractType: String(msg.contract_type),
      multiplier: Number(msg.multiplier || 100),
      spot: engine.current,
      limitOrder: (msg.limit_order ?? {}) as SimProposalLike['limitOrder'],
      longcode,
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
        longcode,
      },
    });
    return;
  }

  if (msg.buy) {
    if (!session.isAuthorized) return session.error('PleaseAuthenticate', 'Please log in', msg);
    const proposal = session.proposalStore.get(String(msg.buy));
    if (!proposal) return session.error('ContractBuyValidationError', 'Unknown proposal', msg);
    if (session.currentBalance < proposal.amount) {
      return session.error('InsufficientBalance', 'Not enough balance', msg);
    }

    const contractId = session.nextContractId;
    const direction: 'BUY' | 'SELL' = proposal.contractType === 'MULTUP' ? 'BUY' : 'SELL';
    const contract: SimContractLike = {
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
      longcode: proposal.longcode ?? `Sim ${proposal.contractType} ${proposal.symbol}`,
      stopLossPrice: null,
      takeProfitPrice: null,
    };

    const lo = proposal.limitOrder ?? {};
    if (lo.stop_loss) {
      contract.stopLossPrice = round(
        direction === 'BUY' ? proposal.spot - lo.stop_loss : proposal.spot + lo.stop_loss,
        4,
      );
    }
    if (lo.take_profit) {
      contract.takeProfitPrice = round(
        direction === 'BUY' ? proposal.spot + lo.take_profit : proposal.spot - lo.take_profit,
        4,
      );
    }

    session.setBalance(round(session.currentBalance - proposal.amount, 2));
    session.contractStore.set(contractId, contract);
    session.proposalStore.delete(String(msg.buy));
    // The buyer is automatically subscribed to their own contract's P/L.
    session.subscriptionState.contracts.add(contractId);

    reply({
      msg_type: 'buy',
      buy: {
        contract_id: contractId,
        buy_price: proposal.amount,
        payout: round(proposal.amount * 1.05, 2),
        longcode: contract.longcode,
        start_time: Math.floor(Date.now() / 1000),
        balance_after: session.currentBalance,
      },
    });

    session.deliver({
      msg_type: 'proposal_open_contract',
      proposal_open_contract: session.contractWire(contract, false),
      subscription: { id: `sim-contract-${contractId}` },
    });

    session.deliver({
      msg_type: 'balance',
      balance: {
        balance: session.currentBalance,
        currency: session.currentCurrency,
        loginid: session.activeLoginId,
      },
      subscription: { id: 'sim-balance' },
    });
    return;
  }

  if (msg.proposal_open_contract) {
    if (!session.isAuthorized) return session.error('PleaseAuthenticate', 'Please log in', msg);

    if (msg.contract_id != null) {
      const contract = session.contractStore.get(Number(msg.contract_id));
      if (!contract) return session.error('ContractNotFound', 'Unknown contract', msg);
      session.subscriptionState.contracts.add(contract.id);
      reply({
        msg_type: 'proposal_open_contract',
        proposal_open_contract: session.contractWire(contract, false),
        subscription: { id: `sim-contract-${contract.id}` },
      });
      return;
    }

    session.subscriptionState.allContracts = Boolean(msg.subscribe);
    const open = [...session.contractStore.values()];
    // Acknowledge even with nothing open, so the client is never left waiting.
    reply({
      msg_type: 'proposal_open_contract',
      proposal_open_contract: open.length ? session.contractWire(open[0], false) : { contract_id: 0 },
      subscription: msg.subscribe ? { id: 'sim-all-contracts' } : undefined,
    });
    for (const contract of open.slice(1)) {
      session.deliver({
        msg_type: 'proposal_open_contract',
        proposal_open_contract: session.contractWire(contract, false),
        subscription: { id: `sim-contract-${contract.id}` },
      });
    }
    return;
  }

  if (msg.sell) {
    if (!session.isAuthorized) return session.error('PleaseAuthenticate', 'Please log in', msg);
    const contract = session.contractStore.get(Number(msg.sell));
    if (!contract) return session.error('ContractNotFound', 'Unknown contract', msg);

    session.setBalance(round(session.currentBalance + contract.stake + contract.profit, 2));
    // Reply to the sell before the settlement stream, mirroring Deriv: the
    // caller's promise resolves first, then the settled contract arrives.
    reply({
      msg_type: 'sell',
      sell: {
        sold_for: round(contract.stake + contract.profit, 2),
        balance_after: session.currentBalance,
        transaction_id: Date.now(),
        contract_id: contract.id,
      },
    });

    session.settle(contract, 'manual close');

    session.deliver({
      msg_type: 'balance',
      balance: {
        balance: session.currentBalance,
        currency: session.currentCurrency,
        loginid: session.activeLoginId,
      },
      subscription: { id: 'sim-balance' },
    });
    return;
  }

  if (msg.active_symbols) {
    reply({
      msg_type: 'active_symbols',
      active_symbols: ['BOOM1000', 'BOOM500', 'CRASH1000', 'CRASH500'].map((symbol) => ({
        symbol,
        display_name: symbol,
        market: 'synthetic_index',
        submarket: 'random_index',
        exchange_is_open: 1,
      })),
    });
    return;
  }

  // Unknown request: mirror Deriv's error envelope rather than going silent.
  session.error(
    'UnrecognisedRequest',
    `Simulator does not implement "${Object.keys(msg)[0]}"`,
    msg,
  );
}
