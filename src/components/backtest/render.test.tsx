// @vitest-environment jsdom
/**
 * render.test.tsx — backtest workspace UI.
 *
 * Lightweight Charts needs canvas, so <BacktestChart> is stubbed. Everything
 * else is the real component tree: the page reads its config from the live
 * workstation store, so these tests also assert that coupling stays intact.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

vi.mock('@/components/backtest/BacktestChart', () => ({
  BacktestChart: ({ view }: { view: string }) => <div data-testid="bt-chart">chart:{view}</div>,
}));

import { BacktestPage } from '@/components/BacktestPage';
import { BacktestTradesTable } from '@/components/backtest/BacktestTradesTable';
import { useWorkstation } from '@/store/useWorkstation';
import { useBacktest } from '@/store/useBacktest';
import type { BacktestResult, BacktestTrade } from '@/types/backtest';

const trade = (overrides: Partial<BacktestTrade> = {}): BacktestTrade => ({
  contractId: '9000001',
  symbol: 'BOOM1000',
  direction: 'BUY',
  contractType: 'MULTUP',
  stake: 0.5,
  payout: 1.42,
  netPnl: 0.92,
  entrySpot: 10_000,
  exitSpot: 10_018,
  openedAt: 1_700_000_000_000,
  closedAt: 1_700_000_090_000,
  outcome: 'WIN',
  slippagePoints: 0,
  closeReason: 'Spike captured: +18.0 pts',
  strategyId: 'strategy-1',
  simulated: true,
  entryIndex: 10,
  exitIndex: 55,
  commission: 0.01,
  grossPnl: 0.93,
  equityAfter: 1000.92,
  exitReason: 'spike',
  maxAdversePoints: 4.2,
  maxFavourablePoints: 21.5,
  ...overrides,
});

const result = (overrides: Partial<BacktestResult> = {}): BacktestResult => ({
  id: 'bt-1',
  ranAt: Date.now(),
  options: {
    symbol: 'BOOM1000',
    range: { preset: '6h', from: 1_700_000_000, to: 1_700_021_600 },
    config: useWorkstation.getState().strategyConfig,
    startingBalance: 1000,
    maxDailyLoss: 0,
    multiplier: 100,
    speed: 'instant',
  },
  data: {
    source: 'deriv',
    ticks: 12_345,
    from: 1_700_000_000,
    to: 1_700_021_600,
    truncated: false,
    symbol: 'BOOM1000',
    batches: 3,
  },
  trades: [
    trade(),
    trade({ contractId: '9000002', netPnl: -0.51, outcome: 'LOSS', exitReason: 'hard-stop', closedAt: 1_700_000_200_000 }),
  ],
  metrics: {
    trades: 2,
    wins: 1,
    losses: 1,
    breakeven: 0,
    winRate: 50,
    netPnl: 0.41,
    grossProfit: 0.92,
    grossLoss: 0.51,
    profitFactor: 1.8,
    expectancy: 0.21,
    averageWin: 0.92,
    averageLoss: -0.51,
    largestWin: 0.92,
    largestLoss: -0.51,
    totalCommission: 0.02,
    maxDrawdown: 0.51,
    maxDrawdownPct: 0.05,
    maxLossStreak: 1,
    maxWinStreak: 1,
    netPoints: 18,
    averageHoldSeconds: 70,
    tradeFrequency: 0.33,
    startingBalance: 1000,
    endingBalance: 1000.41,
    returnPct: 0.041,
    sharpe: 0.12,
    spikeExits: 1,
    hardStopExits: 1,
    breakevenExits: 0,
    takeProfitExits: 0,
    trailExits: 0,
    endOfDataExits: 0,
    armedPct: 22.5,
    maxConcurrent: 1,
  },
  equityCurve: [
    { time: 1_700_000_000, equity: 1000, drawdown: -0.51 },
    { time: 1_700_000_100, equity: 1000.92, drawdown: -0.51 },
  ],
  zones: [],
  elapsedMs: 42,
  notes: [],
  ...overrides,
});

function resetStores() {
  useWorkstation.setState({
    status: 'connected',
    transport: 'browser-sim',
    latencyMs: 12,
    positions: [],
    closedTrades: [],
    logs: [],
    currency: 'USD',
    strategyConfig: { ...useWorkstation.getState().strategyConfig, symbol: 'BOOM1000', stake: 0.5, stopLossTicks: 15 },
    settingsOpen: false,
  });
  useBacktest.setState({
    running: false,
    phase: 'idle',
    progress: 0,
    progressMessage: 'Ready.',
    error: null,
    result: null,
    data: null,
    history: [],
    preset: '6h',
    cancelRequested: false,
  });
}

beforeEach(resetStores);

describe('BacktestTradesTable', () => {
  it('lists every trade with gross, commission and net', () => {
    render(<BacktestTradesTable result={result()} selected={null} onSelect={() => {}} />);
    const rows = screen.getAllByRole('row');
    // header + 2 trades
    expect(rows).toHaveLength(3);
    const body = rows.slice(1).map((r) => r.textContent ?? '');
    // Both exit reasons are rendered, whichever order the rows are in.
    expect(body.some((t) => t.includes('Spike'))).toBe(true);
    expect(body.some((t) => t.includes('Hard stop'))).toBe(true);
    // Gross and net are both shown for the winning trade.
    expect(body.some((t) => t.includes('0.93') && t.includes('0.92'))).toBe(true);
    // Commission is displayed as a cost.
    expect(body.some((t) => t.includes('0.01'))).toBe(true);
  });

  it('filters to losses only', () => {
    render(<BacktestTradesTable result={result()} selected={null} onSelect={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Losses only' }));
    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(2);
    expect(within(rows[1]).getByText(/Hard stop/)).toBeInTheDocument();
  });

  it('sorts by best P/L first', () => {
    render(<BacktestTradesTable result={result()} selected={null} onSelect={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Best P/L' }));
    const rows = screen.getAllByRole('row');
    // The +0.92 winner must be the first body row once sorted by P/L.
    expect(rows[1].textContent).toContain('Spike');
    expect(rows[2].textContent).toContain('Hard stop');
  });

  it('explains an empty result instead of showing a blank table', () => {
    const empty = result({
      trades: [],
      notes: ['The strategy never took a trade in this window. Final state: WATCHING'],
    });
    render(<BacktestTradesTable result={empty} selected={null} onSelect={() => {}} />);
    expect(screen.getByText('No trades in this window')).toBeInTheDocument();
    expect(screen.getByText(/never took a trade/i)).toBeInTheDocument();
  });

  it('selects a trade on click', () => {
    const onSelect = vi.fn();
    render(<BacktestTradesTable result={result()} selected={null} onSelect={onSelect} />);
    const rows = screen.getAllByRole('row');
    fireEvent.click(rows[1]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    // Whichever row was clicked, the object handed back is a real trade.
    expect(['9000001', '9000002']).toContain(onSelect.mock.calls[0][0].contractId);
  });
});

describe('BacktestPage', () => {
  it('mirrors the live strategy config so you test what you trade', () => {
    useWorkstation.setState({
      strategyConfig: {
        ...useWorkstation.getState().strategyConfig,
        stake: 0.75,
        stopLossTicks: 22,
        spikeThresholdPips: 30,
      },
    });
    render(<BacktestPage onBackToLive={() => {}} />);
    expect(screen.getByText('0.75 USD')).toBeInTheDocument();
    expect(screen.getByText('22 pts')).toBeInTheDocument();
    expect(screen.getByText('30 pts')).toBeInTheDocument();
  });

  it('shows the empty state before any run', () => {
    render(<BacktestPage onBackToLive={() => {}} />);
    expect(screen.getByText('No backtest yet')).toBeInTheDocument();
  });

  it('renders metrics, tabs and the chart for a finished run', () => {
    useBacktest.setState({ result: result() });
    render(<BacktestPage onBackToLive={() => {}} />);

    expect(screen.getByText('Net P/L')).toBeInTheDocument();
    // Net P/L is signed (+$0.41); win rate is a plain percentage.
    expect(screen.getByText('+$0.41')).toBeInTheDocument();
    expect(screen.getByText('50.0%')).toBeInTheDocument();
    // Derived metrics must be visible, not hidden behind a menu.
    expect(screen.getByText(/peak-to-trough/)).toBeInTheDocument();
    expect(screen.getByText(/1W \/ 1L \/ 0BE/)).toBeInTheDocument();
    expect(screen.getByText(/−?0\.02 commission paid/)).toBeInTheDocument();
    expect(screen.getByTestId('bt-chart')).toHaveTextContent('chart:equity');
  });

  it('switches to the trades tab and the price view', () => {
    useBacktest.setState({ result: result() });
    render(<BacktestPage onBackToLive={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: /Trades \(2\)/ }));
    expect(screen.getAllByRole('row')).toHaveLength(3);

    fireEvent.click(screen.getByRole('button', { name: /Chart/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Price' }));
    expect(screen.getByTestId('bt-chart')).toHaveTextContent('chart:price');
  });

  it('breaks exits down in the analysis tab', () => {
    useBacktest.setState({ result: result() });
    render(<BacktestPage onBackToLive={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Analysis/ }));
    expect(screen.getByText('Exit breakdown')).toBeInTheDocument();
    expect(screen.getByText('Spike captured')).toBeInTheDocument();
    expect(screen.getByText('Hard stop')).toBeInTheDocument();
    // Research transparency: the methodology is stated in the UI.
    expect(screen.getByText(/no look-ahead/i)).toBeInTheDocument();
  });

  it('surfaces a history note when the exchange had less data than asked', () => {
    const truncated = result({ data: { ...result().data, truncated: true, ticks: 4000 } });
    useBacktest.setState({ result: truncated });
    render(<BacktestPage onBackToLive={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Analysis/ }));
    expect(screen.getByText(/Deriv had less history/i)).toBeInTheDocument();
  });

  it('keeps the range presets and custom range controls reachable', () => {
    render(<BacktestPage onBackToLive={() => {}} />);
    for (const label of ['30m', '2h', '6h', '1d', '3d', '1w', '1M']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('button', { name: /Custom/ }));
    expect(screen.getByLabelText('From')).toBeInTheDocument();
    expect(screen.getByLabelText('To')).toBeInTheDocument();
  });

  it('disables the run button while a run is in flight and offers cancel', () => {
    useBacktest.setState({ running: true, phase: 'fetching', progress: 0.2, progressMessage: 'Downloading…' });
    render(<BacktestPage onBackToLive={() => {}} />);
    expect(screen.getByRole('button', { name: /Running/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeInTheDocument();
  });

  it('shows an error instead of a silent failure', () => {
    useBacktest.setState({ error: 'Could not reach Deriv for historical data' });
    render(<BacktestPage onBackToLive={() => {}} />);
    expect(screen.getByText('Could not reach Deriv for historical data')).toBeInTheDocument();
  });
});

describe('backtest store', () => {
  it('resolves presets to concrete windows ending now', () => {
    useBacktest.setState({ preset: '1d' });
    const range = useBacktest.getState().resolveRange(1_700_000_000_000);
    expect(range.to).toBe(1_700_000_000);
    expect(range.to - range.from).toBe(86_400);
  });

  it('falls back to a sane window when a custom range is nonsense', () => {
    useBacktest.setState({ preset: 'custom', customFrom: 'not-a-date', customTo: 'also-bad' });
    const range = useBacktest.getState().resolveRange(1_700_000_000_000);
    expect(range.to - range.from).toBe(6 * 3600);
  });

  it('carries the live config into the run options', () => {
    const config = useWorkstation.getState().strategyConfig;
    const options = useBacktest.getState().toOptions(config);
    expect(options.config).toBe(config);
    expect(options.symbol).toBe(config.symbol);
    expect(options.range.preset).toBe('6h');
  });
});
