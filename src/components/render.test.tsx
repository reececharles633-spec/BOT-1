// @vitest-environment jsdom
/**
 * render.test.tsx
 * ---------------------------------------------------------------------------
 * Mounts the real dashboard components in jsdom and drives the store through
 * realistic states. This catches the class of bug a type-check cannot: a
 * component that throws on undefined data, a formatter that explodes on a
 * missing currency, or a panel that crashes when a position appears.
 *
 * Lightweight Charts needs canvas, which jsdom does not provide, so <Chart> is
 * exercised through its pure presentational helpers rather than mounted.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

// Chart is canvas-dependent; stub it so App-level rendering stays testable.
vi.mock('@/components/Chart', () => ({
  Chart: ({ symbol, timeframe }: { symbol: string; timeframe: number }) => (
    <div data-testid="chart">
      chart:{symbol}:{timeframe}
    </div>
  ),
}));

import { TopBar } from './TopBar';
import { PositionsPanel } from './PositionsPanel';
import { ReceiptsPanel } from './ReceiptsPanel';
import { ConfigPanel } from './ConfigPanel';
import { LogsPanel } from './LogsPanel';
import { useWorkstation } from '@/store/useWorkstation';
import { money, signedMoney, price as fmtPrice, pnlClass, outcomeClass } from '@/lib/format';
import type { ClosedTrade, DerivAccount, OpenPosition } from '@/types/trading';

const demoAccount: DerivAccount = {
  accountId: 'VRTC654321',
  type: 'demo',
  currency: 'USD',
  balance: 10000,
  accountCategory: 'virtual',
  isDisabled: false,
};

const realAccount: DerivAccount = {
  accountId: 'CR123456',
  type: 'real',
  currency: 'USD',
  balance: 4500,
  accountCategory: 'trading',
  isDisabled: false,
};

const position = (overrides: Partial<OpenPosition> = {}): OpenPosition => ({
  contractId: '1092837482',
  longcode: 'Boom 1000 up',
  symbol: 'BOOM1000',
  direction: 'BUY',
  contractType: 'MULTUP',
  stake: 0.5,
  entrySpot: 10452.1,
  currentSpot: 10453.2,
  profit: 0.23,
  priceDelta: 110,
  multiplier: 100,
  boughtAt: Date.now() - 60_000,
  updatedAt: Date.now(),
  stopLoss: 10451.95,
  takeProfit: null,
  hardStopPrice: 10451.95,
  breakevenArmed: false,
  spikeCaptured: false,
  strategyId: 'strategy-1',
  peakFavourable: 120,
  closing: false,
  simulated: true,
  ...overrides,
});

const trade = (overrides: Partial<ClosedTrade> = {}): ClosedTrade => ({
  contractId: '1092837401',
  symbol: 'BOOM1000',
  direction: 'BUY',
  contractType: 'MULTUP',
  stake: 0.5,
  payout: 0.86,
  netPnl: 0.36,
  entrySpot: 10446.1,
  exitSpot: 10452.4,
  openedAt: Date.now() - 120_000,
  closedAt: Date.now() - 60_000,
  outcome: 'WIN',
  slippagePoints: 1.2,
  closeReason: 'Spike captured: +63.0 pts',
  strategyId: 'strategy-1',
  simulated: true,
  ...overrides,
});

function resetStore() {
  useWorkstation.setState({
    status: 'connected',
    transport: 'simulator',
    latencyMs: 18,
    session: null,
    accounts: [],
    activeAccountId: null,
    balance: 0,
    currency: 'USD',
    positions: [],
    closedTrades: [],
    logs: [],
    strategyEnabled: false,
    reauthPrompt: null,
    settingsOpen: false,
  });
}

beforeEach(resetStore);

describe('formatters', () => {
  it('formats money with the right symbol', () => {
    expect(money(1234.5, 'USD')).toBe('$1,234.50');
    expect(money(-0.5, 'USD')).toBe('-$0.50');
    expect(money(10, 'EUR')).toBe('€10.00');
    expect(money(10, 'JPY')).toBe('10.00 JPY');
  });

  it('signs money and numbers explicitly', () => {
    expect(signedMoney(0.36, 'USD')).toBe('+$0.36');
    expect(signedMoney(-0.5, 'USD')).toBe('-$0.50');
    expect(signedMoney(0, 'USD')).toBe('$0.00');
  });

  it('survives non-finite input', () => {
    expect(money(Number.NaN)).toBe('$0.00');
    expect(fmtPrice(Number.NaN)).toBe('—');
    expect(fmtPrice(10452.123)).toBe('10452.12');
  });

  it('maps P/L and outcome to the right colour classes', () => {
    expect(pnlClass(0.01)).toBe('text-bull');
    expect(pnlClass(-0.01)).toBe('text-bear');
    expect(pnlClass(0)).toBe('text-slate-400');
    expect(outcomeClass('WIN')).toContain('text-bull');
    expect(outcomeClass('LOSS')).toContain('text-bear');
    expect(outcomeClass('BREAKEVEN')).toContain('text-slate-300');
  });
});

describe('TopBar', () => {
  it('shows disconnected state and prompts for a token when unauthorized', () => {
    useWorkstation.setState({ status: 'disconnected' });
    render(<TopBar />);
    expect(screen.getByText('Disconnected')).toBeInTheDocument();
    expect(screen.getByText('Not authorized')).toBeInTheDocument();
    expect(screen.getByText(/Add token in Settings/i)).toBeInTheDocument();
    // Kill all must be disabled with no positions.
    expect(screen.getByRole('button', { name: /kill all/i })).toBeDisabled();
  });

  it('shows connected state with latency and the transport badge', () => {
    render(<TopBar />);
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('18ms')).toBeInTheDocument();
    expect(screen.getByText('SIMULATOR')).toBeInTheDocument();
  });

  it('renders the active account, demo badge and balance', () => {
    useWorkstation.setState({
      session: {
        loginId: 'VRTC654321',
        currency: 'USD',
        balance: 10000,
        isVirtual: true,
        scopes: ['read', 'trade'],
        accounts: [demoAccount, realAccount],
      },
      accounts: [demoAccount, realAccount],
      activeAccountId: 'VRTC654321',
      balance: 10000,
    });
    render(<TopBar />);
    expect(screen.getByText('VRTC654321')).toBeInTheDocument();
    expect(screen.getByText('DEMO')).toBeInTheDocument();
    expect(screen.getByText('$10,000.00')).toBeInTheDocument();
  });

  it('opens the account switcher and lists every linked account', () => {
    useWorkstation.setState({
      session: {
        loginId: 'VRTC654321',
        currency: 'USD',
        balance: 10000,
        isVirtual: true,
        scopes: ['read', 'trade'],
        accounts: [demoAccount, realAccount],
      },
      accounts: [demoAccount, realAccount],
      activeAccountId: 'VRTC654321',
      balance: 10000,
    });
    render(<TopBar />);
    fireEvent.click(screen.getByText('VRTC654321'));
    expect(screen.getByText('Linked accounts')).toBeInTheDocument();
    expect(screen.getByText('CR123456')).toBeInTheDocument();
    expect(screen.getByText('REAL')).toBeInTheDocument();
  });

  it('enables kill all when positions exist and shows the unrealised total', () => {
    useWorkstation.setState({
      session: {
        loginId: 'VRTC654321',
        currency: 'USD',
        balance: 10000,
        isVirtual: true,
        scopes: ['read'],
        accounts: [demoAccount],
      },
      accounts: [demoAccount],
      activeAccountId: 'VRTC654321',
      positions: [position(), position({ contractId: '2', profit: -0.1 })],
    });
    render(<TopBar />);
    const kill = screen.getByRole('button', { name: /kill all/i });
    expect(kill).toBeEnabled();
    expect(within(kill).getByText('2')).toBeInTheDocument();
    expect(screen.getByText('+$0.13')).toBeInTheDocument();
  });
});

describe('PositionsPanel', () => {
  it('shows an empty state with guidance', () => {
    render(<PositionsPanel />);
    expect(screen.getByText('No open positions')).toBeInTheDocument();
  });

  it('renders a position row with every required column', () => {
    useWorkstation.setState({ positions: [position()] });
    render(<PositionsPanel />);

    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(2); // header + one position
    const cells = within(rows[1]);

    expect(cells.getByText('1092837482')).toBeInTheDocument();
    expect(cells.getByText('Boom 1000')).toBeInTheDocument();
    expect(cells.getByText('BUY')).toBeInTheDocument();
    expect(cells.getByText('$0.50')).toBeInTheDocument();
    expect(cells.getByText('10452.10')).toBeInTheDocument();
    expect(cells.getByText('10453.20')).toBeInTheDocument();
    expect(cells.getByText('+$0.23')).toBeInTheDocument();
    expect(cells.getByText('+46.00%')).toBeInTheDocument();
    expect(cells.getByRole('button', { name: /close/i })).toBeEnabled();
  });

  it('exposes a per-row close action for the exact contract', () => {
    const closePosition = vi.fn().mockResolvedValue(undefined);
    useWorkstation.setState({
      positions: [position(), position({ contractId: '9999', symbol: 'CRASH1000', direction: 'SELL', contractType: 'MULTDOWN' })],
      closePosition,
    });
    render(<PositionsPanel />);

    const rows = screen.getAllByRole('row');
    // header + 2 data rows
    expect(rows).toHaveLength(3);

    fireEvent.click(screen.getAllByRole('button', { name: /close/i })[1]);
    expect(closePosition).toHaveBeenCalledWith('9999');
  });

  it('marks a closing row as busy and disables its button', () => {
    useWorkstation.setState({ positions: [position({ closing: true })] });
    render(<PositionsPanel />);
    const button = screen.getByRole('button', { name: /closing/i });
    expect(button).toBeDisabled();
  });

  it('totals unrealised P/L in the header', () => {
    useWorkstation.setState({
      positions: [position({ profit: 0.5 }), position({ contractId: '2', profit: -0.2 })],
    });
    render(<PositionsPanel />);
    expect(screen.getByText('+$0.30')).toBeInTheDocument();
  });
});

describe('ReceiptsPanel', () => {
  it('shows an empty state before any settlement', () => {
    render(<ReceiptsPanel />);
    expect(screen.getByText('No settled trades yet')).toBeInTheDocument();
  });

  it('renders a settled trade with slippage and outcome', () => {
    useWorkstation.setState({ closedTrades: [trade()] });
    render(<ReceiptsPanel />);

    const row = within(screen.getAllByRole('row')[1]);
    expect(row.getByText('1092837401')).toBeInTheDocument();
    // Stake and payout both read $0.50 / $0.86 within this row.
    expect(row.getByText('$0.86')).toBeInTheDocument();
    expect(row.getByText('WIN')).toBeInTheDocument();
    expect(row.getByText('1.2')).toBeInTheDocument();
    expect(row.getByText('Spike captured: +63.0 pts')).toBeInTheDocument();
    // Net P/L appears in both the row and the footer total for a single trade.
    expect(screen.getAllByText('+$0.36').length).toBeGreaterThanOrEqual(1);
  });

  it('computes session statistics in the footer', () => {
    useWorkstation.setState({
      closedTrades: [
        trade({ contractId: '1', outcome: 'WIN', netPnl: 0.4 }),
        trade({ contractId: '2', outcome: 'LOSS', netPnl: -0.5 }),
        trade({ contractId: '3', outcome: 'WIN', netPnl: 0.2 }),
      ],
    });
    const { container } = render(<ReceiptsPanel />);
    const footer = container.querySelector('footer')!;
    expect(within(footer).getByText('66.7%')).toBeInTheDocument();
    expect(within(footer).getByText('+$0.10')).toBeInTheDocument();
    expect(within(footer).getByText('3')).toBeInTheDocument();
  });
});

describe('ConfigPanel', () => {
  it('renders Strategy 1 with the master toggle and all parameters', () => {
    render(<ConfigPanel />);
    expect(screen.getByText('Strategy 1: Asymmetric Spike Hunter')).toBeInTheDocument();
    expect(screen.getByLabelText('Enable Strategy 1')).toBeInTheDocument();
    for (const label of ['Stake', 'Stop loss', 'Spike threshold', 'Breakeven at', 'Max concurrent', 'Zone lookback', 'Zone buffer', 'Cooldown', 'Take profit cap']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });

  it('explains each instrument bias but never locks the operator in', () => {
    useWorkstation.setState({
      strategyConfig: { ...useWorkstation.getState().strategyConfig, symbol: 'BOOM1000', direction: 'auto' },
    });
    const { unmount } = render(<ConfigPanel />);
    // The bias is described as the edge, not as a restriction.
    expect(screen.getByText(/Boom 1000 Index drifts down and spikes up/i)).toBeInTheDocument();
    // Both sides are selectable for any instrument.
    expect(screen.getByRole('button', { name: /^Buy/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Sell/ })).toBeInTheDocument();
    expect(screen.queryByText(/BUY only/i)).not.toBeInTheDocument();
    unmount();

    useWorkstation.setState({
      strategyConfig: { ...useWorkstation.getState().strategyConfig, symbol: 'CRASH1000', direction: 'auto' },
    });
    render(<ConfigPanel />);
    expect(screen.getByText(/Crash 1000 Index drifts up and spikes down/i)).toBeInTheDocument();
  });

  it('switches the strategy to the other side and warns that it is a fade', () => {
    useWorkstation.setState({
      strategyConfig: { ...useWorkstation.getState().strategyConfig, symbol: 'BOOM1000', direction: 'auto' },
    });
    render(<ConfigPanel />);

    fireEvent.click(screen.getByRole('button', { name: /^Sell/ }));
    expect(useWorkstation.getState().strategyConfig.direction).toBe('sell');
    // Fading the spike is allowed but must be called out, not hidden.
    expect(screen.getByText(/fading Boom 1000 Index/i)).toBeInTheDocument();
    expect(screen.getByText(/spike exit and spike statistics only apply on the BUY side/i)).toBeInTheDocument();
  });

  it('lets the manual ticket pick either side', () => {
    useWorkstation.setState({
      strategyConfig: { ...useWorkstation.getState().strategyConfig, symbol: 'BOOM1000', direction: 'auto' },
    });
    render(<ConfigPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'SELL' }));
    expect(screen.getByRole('button', { name: /SELL 0\.50 USD/i })).toBeInTheDocument();
    expect(screen.getByText(/Against the spike bias/i)).toBeInTheDocument();
  });

  it('sets how many contracts one signal opens', () => {
    useWorkstation.setState({
      strategyConfig: { ...useWorkstation.getState().strategyConfig, symbol: 'BOOM1000' },
    });
    render(<ConfigPanel />);
    expect(screen.getByText('Contracts / signal')).toBeInTheDocument();
    // Scope to the field's own label so the many other "1" inputs are ignored.
    const label = screen.getByText('Contracts / signal').closest('label') as HTMLElement;
    const input = within(label).getByRole('spinbutton');
    // NumberField commits on blur/Enter, so the draft alone changes nothing.
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    expect(useWorkstation.getState().strategyConfig.contractsPerSignal).toBe(4);
  });

  it('disables the manual ticket until authorized and armed', () => {
    useWorkstation.setState({ strategyConfig: { ...useWorkstation.getState().strategyConfig, symbol: 'BOOM1000' } });
    render(<ConfigPanel />);
    const ticket = screen.getByRole('button', { name: /BUY 0\.50 USD/i });
    expect(ticket).toBeDisabled();
    expect(screen.getByText('Authorize to trade')).toBeInTheDocument();
  });

  it('enables the manual ticket when authorized, armed and within limits', () => {
    const state = useWorkstation.getState();
    useWorkstation.setState({
      session: {
        loginId: 'VRTC1',
        currency: 'USD',
        balance: 10000,
        isVirtual: true,
        scopes: ['trade'],
        accounts: [demoAccount],
      },
      accounts: [demoAccount],
      activeAccountId: 'VRTC1',
      strategyEnabled: true,
      strategyConfig: { ...state.strategyConfig, symbol: 'BOOM1000' },
    });
    render(<ConfigPanel />);
    const ticket = screen.getByRole('button', { name: /BUY 0.50 USD/i });
    expect(ticket).toBeEnabled();
  });

  it('renders the Strategy 2 placeholder slot', () => {
    render(<ConfigPanel />);
    expect(screen.getByText('Strategy 2')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
  });

  it('shows the risk controls', () => {
    render(<ConfigPanel />);
    expect(screen.getByText('Risk controls')).toBeInTheDocument();
    expect(screen.getByText('Halt all entries')).toBeInTheDocument();
    expect(screen.getByText('Allow real money')).toBeInTheDocument();
  });
});

describe('LogsPanel', () => {
  it('renders entries with level and timestamp', () => {
    useWorkstation.setState({
      logs: [
        { id: '1', at: Date.now(), level: 'INFO', message: 'WebSocket connected to Deriv' },
        { id: '2', at: Date.now(), level: 'ORDER', message: 'BUY executed. Contract #1092837482' },
        { id: '3', at: Date.now(), level: 'ERROR', message: 'Order rejected' },
      ],
    });
    render(<LogsPanel />);
    expect(screen.getByText(/WebSocket connected to Deriv/)).toBeInTheDocument();
    expect(screen.getByText(/Contract #1092837482/)).toBeInTheDocument();
    expect(screen.getByText('Order rejected')).toBeInTheDocument();
  });

  it('filters to trades only', () => {
    useWorkstation.setState({
      logs: [
        { id: '1', at: Date.now(), level: 'INFO', message: 'system noise' },
        { id: '2', at: Date.now(), level: 'ORDER', message: 'BUY executed' },
      ],
    });
    render(<LogsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Trades' }));
    expect(screen.queryByText('system noise')).not.toBeInTheDocument();
    expect(screen.getByText('BUY executed')).toBeInTheDocument();
  });

  it('filters to errors only', () => {
    useWorkstation.setState({
      logs: [
        { id: '1', at: Date.now(), level: 'INFO', message: 'fine' },
        { id: '2', at: Date.now(), level: 'ERROR', message: 'boom' },
      ],
    });
    render(<LogsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Errors' }));
    expect(screen.getByText('boom')).toBeInTheDocument();
    expect(screen.queryByText('fine')).not.toBeInTheDocument();
  });

  it('shows a helpful empty state per filter', () => {
    useWorkstation.setState({ logs: [], logFilter: 'All' });
    const { unmount } = render(<LogsPanel />);
    expect(screen.getByText('Awaiting events…')).toBeInTheDocument();
    unmount();

    useWorkstation.setState({ logs: [], logFilter: 'Errors' });
    render(<LogsPanel />);
    expect(screen.getByText('No errors events yet.')).toBeInTheDocument();
  });
});
