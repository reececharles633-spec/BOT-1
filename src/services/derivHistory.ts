/**
 * derivHistory.ts — minimal client for Deriv's public `ticks_history` call.
 *
 * Used by the hosted build, where live trading runs on the in-page simulator but
 * backtests must still be run against **real** published prices. `ticks_history`
 * is market data: it needs no token and carries no account information, so
 * calling it straight from the page is both safe and the whole point.
 *
 * The socket is opened per request and closed immediately afterwards. These are
 * infrequent, chunky reads (up to 5,000 ticks each), not a stream, so holding a
 * persistent connection would waste the exchange's resources for no benefit.
 */

export interface HistoryRequest {
  symbol: string;
  /** Epoch seconds, or the literal "latest". */
  end: number | string;
  count: number;
  style: 'ticks' | 'candles';
  granularity: number;
}

export interface HistoryResponse {
  times: number[];
  prices: number[];
  candles?: Array<{ epoch: number; open: number; high: number; low: number; close: number }>;
}

/** Reject if the exchange does not answer in time. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

interface RawReply {
  msg_type?: string;
  error?: { code?: string; message?: string };
  history?: { times?: number[]; prices?: number[] };
  candles?: Array<{ epoch?: number; open?: number; high?: number; low?: number; close?: number }>;
}

/**
 * Fetch one page of history.
 *
 * Throws on a protocol error envelope, a transport failure or a timeout — the
 * caller decides whether to retry or fall back to the local generator.
 */
export function requestDerivHistory(endpoint: string, req: HistoryRequest): Promise<HistoryResponse> {
  return new Promise<HistoryResponse>((resolve, reject) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(endpoint);
    } catch (err) {
      reject(err as Error);
      return;
    }

    const finish = (fn: () => void) => {
      try {
        socket.close();
      } catch {
        /* already closing */
      }
      fn();
    };

    socket.onopen = () => {
      socket.send(
        JSON.stringify({
          ticks_history: req.symbol,
          end: req.end,
          count: req.count,
          style: req.style,
          ...(req.style === 'candles' ? { granularity: req.granularity } : {}),
          adjust_start_time: 1,
        }),
      );
    };

    socket.onmessage = (event) => {
      let reply: RawReply;
      try {
        reply = JSON.parse(typeof event.data === 'string' ? event.data : '{}') as RawReply;
      } catch {
        finish(() => reject(new Error('Malformed reply from Deriv')));
        return;
      }
      if (reply.error) {
        finish(() => reject(new Error(reply.error?.message ?? reply.error?.code ?? 'Deriv rejected the request')));
        return;
      }
      if (Array.isArray(reply.candles)) {
        finish(() =>
          resolve({
            times: reply.candles!.map((c) => Number(c.epoch)),
            prices: reply.candles!.map((c) => Number(c.close)),
            candles: reply.candles!.map((c) => ({
              epoch: Number(c.epoch),
              open: Number(c.open),
              high: Number(c.high),
              low: Number(c.low),
              close: Number(c.close),
            })),
          }),
        );
        return;
      }
      if (reply.history?.times && reply.history?.prices) {
        finish(() =>
          resolve({
            times: reply.history!.times!.map(Number),
            prices: reply.history!.prices!.map(Number),
          }),
        );
        return;
      }
      finish(() => reject(new Error('Unexpected history payload from Deriv')));
    };

    socket.onerror = () => finish(() => reject(new Error('Could not reach Deriv for historical data')));
    socket.onclose = (event) => {
      if (event.code !== 1000) {
        reject(new Error(`History socket closed (${event.code})`));
      }
    };
  });
}
