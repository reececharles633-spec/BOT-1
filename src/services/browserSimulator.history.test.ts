/**
 * browserSimulator.history.test.ts
 * ---------------------------------------------------------------------------
 * The hosted build trades on the in-page simulator, but a backtest is only
 * worth anything if it replays **real** published prices. `ticks_history` is
 * public market data, so the simulator proxies it to Deriv and falls back to
 * the local generator only when the exchange is genuinely unreachable.
 *
 * WebSocket is mocked here: each test drives the reply the exchange would send.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BrowserSimulatorSocket } from '@/services/browserSimulator';
import { requestDerivHistory, withTimeout } from '@/services/derivHistory';

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;
  static sent: unknown[] = [];
  static reply: (req: Record<string, unknown>) => Record<string, unknown> | null = () => null;
  static failWith: string | null = null;

  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  closed = false;

  constructor(public url: string) {
    FakeSocket.last = this;
    setTimeout(() => this.onopen?.(), 0);
  }

  send(raw: string) {
    const req = JSON.parse(raw) as Record<string, unknown>;
    FakeSocket.sent.push(req);
    setTimeout(() => {
      if (FakeSocket.failWith) {
        this.onmessage?.({ data: JSON.stringify({ error: { message: FakeSocket.failWith } }) });
        return;
      }
      const reply = FakeSocket.reply(req);
      if (reply) this.onmessage?.({ data: JSON.stringify(reply) });
    }, 0);
  }

  close() {
    this.closed = true;
  }
}

const TICKS = {
  history: {
    times: [1_700_000_000, 1_700_000_030, 1_700_000_060],
    prices: [10_000.4, 10_003.1, 9_998.2],
  },
};

beforeEach(() => {
  FakeSocket.last = null;
  FakeSocket.sent = [];
  FakeSocket.failWith = null;
  FakeSocket.reply = (req) =>
    req.style === 'candles'
      ? {
          candles: [
            { epoch: 1_700_000_000, open: 10_000, high: 10_010, low: 9_990, close: 10_005 },
          ],
        }
      : TICKS;
  vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function openSocket(): BrowserSimulatorSocket {
  return new BrowserSimulatorSocket(7);
}

/** Collect wire messages for a socket. */
function listen(socket: BrowserSimulatorSocket) {
  const seen: Array<Record<string, unknown>> = [];
  socket.onmessage = (ev) => seen.push(JSON.parse(ev.data) as Record<string, unknown>);
  return seen;
}

const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe('requestDerivHistory', () => {
  it('asks for the right window and returns real prices', async () => {
    const res = await requestDerivHistory('wss://example/ws', {
      symbol: 'BOOM1000',
      end: 1_700_000_100,
      count: 3,
      style: 'ticks',
      granularity: 60,
    });
    expect(res.prices).toEqual([10_000.4, 10_003.1, 9_998.2]);
    expect(res.times[0]).toBe(1_700_000_000);

    const req = FakeSocket.sent[0] as Record<string, unknown>;
    expect(req.ticks_history).toBe('BOOM1000');
    expect(req.end).toBe(1_700_000_100);
    expect(req.count).toBe(3);
    expect(req.style).toBe('ticks');
    // Granularity is candles-only; sending it with ticks is a Deriv error.
    expect(req.granularity).toBeUndefined();
  });

  it('rejects a protocol error so the caller can fall back', async () => {
    FakeSocket.failWith = 'Invalid symbol';
    await expect(
      requestDerivHistory('wss://example/ws', {
        symbol: 'NOPE',
        end: 'latest',
        count: 10,
        style: 'ticks',
        granularity: 60,
      }),
    ).rejects.toThrow('Invalid symbol');
  });

  it('times out instead of hanging a backtest', async () => {
    FakeSocket.reply = () => null; // never answers
    await expect(withTimeout(new Promise(() => {}), 30)).rejects.toThrow(/Timed out/);
  });
});

describe('browser simulator real history', () => {
  it('serves real ticks for style=ticks and echoes the request', async () => {
    const socket = openSocket();
    await settle(40);
    const seen = listen(socket);

    socket.send(
      JSON.stringify({ ticks_history: 'BOOM1000', end: 'latest', count: 3, style: 'ticks', req_id: 42 }),
    );
    await settle(40);

    const history = seen.find((m) => m.msg_type === 'history');
    expect(history).toBeTruthy();
    expect((history!.history as { prices: number[] }).prices).toEqual(TICKS.history.prices);
    expect(history!.req_id).toBe(42);
    socket.close();
  });

  it('serves real candles for style=candles', async () => {
    const socket = openSocket();
    await settle(40);
    const seen = listen(socket);

    socket.send(
      JSON.stringify({ ticks_history: 'BOOM1000', end: 'latest', count: 1, style: 'candles', granularity: 60 }),
    );
    await settle(40);

    const candles = seen.find((m) => m.msg_type === 'candles');
    expect(candles).toBeTruthy();
    expect((candles!.candles as unknown[]).length).toBe(1);
    socket.close();
  });

  it('caches a window so repeated backtests do not re-download it', async () => {
    const socket = openSocket();
    await settle(40);
    listen(socket);

    const req = JSON.stringify({ ticks_history: 'BOOM1000', end: 1_700_000_000, count: 3, style: 'ticks' });
    socket.send(req);
    await settle(40);
    const afterFirst = FakeSocket.sent.length;
    socket.send(req);
    await settle(40);
    // Second answer came from cache: no new exchange request.
    expect(FakeSocket.sent.length).toBe(afterFirst);
    socket.close();
  });

  it('falls back to the local generator when the exchange is unreachable', async () => {
    FakeSocket.failWith = 'Service unavailable';
    const socket = openSocket();
    await settle(40);
    const seen = listen(socket);

    socket.send(JSON.stringify({ ticks_history: 'BOOM1000', end: 'latest', count: 5, style: 'ticks' }));
    await settle(60);

    // Still answers, so a hosted backtest never hard-fails on a network blip.
    expect(seen.some((m) => m.msg_type === 'history' || m.msg_type === 'candles')).toBe(true);
    expect(seen.some((m) => m.msg_type === 'error')).toBe(false);
    socket.close();
  });

  it('keeps every non-history request local', async () => {
    const socket = openSocket();
    await settle(40);
    const seen = listen(socket);

    socket.send(JSON.stringify({ authorize: 'demo-token-12345', req_id: 1 }));
    await settle(20);

    expect(FakeSocket.sent).toHaveLength(0); // nothing went to the exchange
    expect(seen.some((m) => m.msg_type === 'authorize')).toBe(true);
    socket.close();
  });
});
