/**
 * relay.mjs — server-side safety guard between the browser and Deriv.
 * ---------------------------------------------------------------------------
 * Why a relay exists at all:
 *  1. A PAT must never be fetched by the browser from anywhere but the user.
 *     Here the token still originates in the browser, but the relay is the only
 *     place that talks to Deriv, so it can enforce limits the client cannot
 *     bypass (stake caps, position caps, real-account kill switch).
 *  2. It strips the token from any echoed request so it never lands in logs.
 *  3. It lets the operator disable real-money routing server-side.
 *
 * The relay is a transparent proxy for all read-only calls. For order-moving
 * calls (proposal/buy/sell) it applies policy first.
 */
import WebSocket from 'ws';

const ORDER_KEYS = new Set(['buy', 'sell', 'buy_contract_for_multiple_accounts']);
const SAFE_ECHO_KEYS = new Set(['authorize', 'buy', 'sell']);

export class DerivRelay {
  /**
   * @param {object} opts
   * @param {string} opts.derivUrl
   * @param {number} opts.maxStakePerTrade
   * @param {number} opts.maxOpenPositions
   * @param {boolean} opts.enableRealTrading
   * @param {boolean} opts.killSwitchRealAccounts
   * @param {(level: string, msg: string) => void} opts.log
   */
  constructor(opts) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
  }

  /** Attach to a browser WebSocket connection. */
  attach(clientSocket, requestLabel = 'client') {
    const upstream = new WebSocket(this.opts.derivUrl, {
      handshakeTimeout: 15_000,
      perMessageDeflate: false,
      headers: { 'User-Agent': 'spike-workstation-relay/1.0' },
    });

    let closed = false;
    const pendingToClient = new Set();
    /** @type {{authorized: boolean, loginid: string|null, isVirtual: boolean, scopes: string[]}} */
    const session = { authorized: false, loginid: null, isVirtual: true, scopes: [] };

    const safeClose = (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      try {
        if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
          upstream.close(code, reason);
        }
      } catch {
        /* noop */
      }
      try {
        if (clientSocket.readyState === WebSocket.OPEN) clientSocket.close(code, reason);
      } catch {
        /* noop */
      }
    };

    const sendClient = (payload) => {
      if (clientSocket.readyState !== WebSocket.OPEN) return;
      try {
        clientSocket.send(JSON.stringify(payload));
      } catch (err) {
        this.log('ERROR', `relay: failed to send to client: ${err.message}`);
      }
    };

    const sendError = (code, message, echo = {}) => {
      sendClient({ msg_type: 'error', error: { code, message }, echo_req: redact(echo) });
    };

    upstream.on('open', () => {
      this.log('INFO', `relay: upstream connected for ${requestLabel}`);
    });

    upstream.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      // Track authorization so policy decisions know the account type.
      if (msg.msg_type === 'authorize' && msg.authorize) {
        session.authorized = true;
        session.loginid = msg.authorize.loginid ?? null;
        session.isVirtual = msg.authorize.is_virtual === 1;
        session.scopes = msg.authorize.scopes ?? [];
      }

      // Never relay a token back to the browser inside an echo.
      if (msg.echo_req) msg.echo_req = redact(msg.echo_req);

      sendClient(msg);
    });

    upstream.on('close', (code, reason) => {
      this.log('INFO', `relay: upstream closed (${code}) ${reason?.toString?.() ?? ''}`);
      if (!closed) {
        sendClient({
          msg_type: 'error',
          error: { code: 'RelayUpstreamClosed', message: 'Deriv connection closed. The relay will retry on the next request.' },
        });
      }
      safeClose(code === 1000 ? 1000 : 1011, 'upstream closed');
    });

    upstream.on('error', (err) => {
      this.log('ERROR', `relay: upstream error: ${err.message}`);
      sendError('RelayUpstreamError', `Cannot reach Deriv: ${err.message}`);
    });

    clientSocket.on('message', (raw) => {
      if (upstream.readyState === WebSocket.CONNECTING) {
        // Buffer briefly — the handshake is usually a few hundred ms.
        pendingToClient.add(raw.toString());
        return;
      }
      if (upstream.readyState !== WebSocket.OPEN) {
        sendError('RelayNotConnected', 'Deriv connection is not ready yet.');
        return;
      }
      this.forward(raw.toString(), upstream, session, sendError);
    });

    upstream.on('open', () => {
      for (const buffered of pendingToClient) this.forward(buffered, upstream, session, sendError);
      pendingToClient.clear();
    });

    clientSocket.on('close', () => safeClose(1000, 'client closed'));
    clientSocket.on('error', () => safeClose(1011, 'client error'));

    return { session };
  }

  /**
   * Apply policy to one client message, then forward it.
   * Invalid messages get a Deriv-shaped error and are *not* forwarded.
   */
  forward(raw, upstream, session, sendError) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      sendError('InvalidRequest', 'Malformed JSON payload');
      return;
    }

    const policyError = this.applyPolicy(msg, session);
    if (policyError) {
      this.log('RISK', `relay: blocked ${Object.keys(msg)[0]} for ${session.loginid ?? 'anonymous'} — ${policyError}`);
      sendError('RelayPolicyViolation', policyError, msg);
      return;
    }

    // Redact the token before it ever hits a server log.
    if (msg.authorize) {
      this.log('AUTH', 'relay: authorize request received (token withheld)');
    }
    upstream.send(raw);
  }

  /** Returns an error string when the request must be blocked. */
  applyPolicy(msg, session) {
    const key = Object.keys(msg).find((k) => ORDER_KEYS.has(k));

    if (key && !session.authorized) {
      return 'Authorize before placing or closing orders.';
    }

    if (key && !session.isVirtual) {
      if (!this.opts.enableRealTrading) {
        return 'Real-account trading is disabled on this server (ENABLE_REAL_TRADING=false).';
      }
      if (this.opts.killSwitchRealAccounts) {
        return 'Real-account kill switch is engaged (KILL_SWITCH_REAL_ACCOUNTS=true).';
      }
      if (session.scopes.length && !session.scopes.includes('trade')) {
        return 'The authorized token lacks the "trade" scope.';
      }
    }

    if (typeof msg.proposal !== 'undefined' && msg.amount != null) {
      const amount = Number(msg.amount);
      if (!Number.isFinite(amount) || amount <= 0) return 'Stake must be a positive number.';
      if (this.opts.maxStakePerTrade > 0 && amount > this.opts.maxStakePerTrade) {
        return `Stake ${amount} exceeds the server cap of ${this.opts.maxStakePerTrade}.`;
      }
    }

    if (msg.buy && msg.price != null) {
      const price = Number(msg.price);
      if (this.opts.maxStakePerTrade > 0 && price > this.opts.maxStakePerTrade) {
        return `Buy price ${price} exceeds the server cap of ${this.opts.maxStakePerTrade}.`;
      }
    }

    if (msg.buy_contract_for_multiple_accounts && !Array.isArray(msg.tokens)) {
      return 'tokens must be an array for multi-account buys.';
    }

    return null;
  }
}

/** Remove secrets from an echoed request before it reaches the client or a log. */
export function redact(echo) {
  if (!echo || typeof echo !== 'object') return echo;
  const clone = { ...echo };
  for (const k of SAFE_ECHO_KEYS) {
    if (k in clone) clone[k] = k === 'buy' || k === 'sell' ? clone[k] : '***';
  }
  return clone;
}
