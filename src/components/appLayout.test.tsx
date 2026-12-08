// @vitest-environment jsdom
/**
 * appLayout.test.tsx — guards the responsive-shell contract.
 *
 * The bug this exists to prevent: the shell was `h-screen` + `overflow-hidden`
 * at every size, `body` also had `overflow: hidden`, and each column used a
 * fixed `grid-rows` list. On a phone that collapsed the chart to a sliver and
 * made the strategy panel and the bottom docks impossible to reach — there was
 * no scroll container anywhere in the chain.
 *
 * These assertions are deliberately about *classes*, because that is where the
 * layout lives. They fail loudly if someone puts the trap back.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@/components/Chart', () => ({
  Chart: () => <div data-testid="chart">chart</div>,
}));
vi.mock('@/components/SettingsDialog', () => ({
  SettingsDialog: () => <div data-testid="settings" />,
}));
vi.mock('@/components/BacktestPage', () => ({
  BacktestPage: ({ onBackToLive }: { onBackToLive: () => void }) => (
    <div data-testid="backtest-page">
      <button onClick={onBackToLive}>back</button>
    </div>
  ),
}));

import App from '@/App';
import { useWorkstation } from '@/store/useWorkstation';

beforeEach(() => {
  useWorkstation.setState({
    status: 'connected',
    positions: [],
    closedTrades: [],
    logs: [],
    settingsOpen: false,
    strategyEnabled: false,
  });
  window.location.hash = '';
});

describe('app shell layout', () => {
  it('lets the document scroll on small screens instead of locking it', () => {
    const { container } = render(<App />);
    const root = container.firstElementChild as HTMLElement;

    // Mobile: natural height + page scrolling.
    expect(root.className).toContain('min-h-dvh');
    expect(root.className).not.toContain('h-screen');
    // Desktop: the shell may own the viewport.
    expect(root.className).toContain('lg:h-dvh');
    expect(root.className).toContain('lg:overflow-hidden');
  });

  it('stacks the terminal columns on phones and grids them on desktop', () => {
    const { container } = render(<App />);
    const main = container.querySelector('main') as HTMLElement;

    // No unconditional fixed-height track list.
    expect(main.className).not.toMatch(/(^|\s)grid-rows-/);
    expect(main.className).toContain('lg:grid-cols-[minmax(0,1fr)_380px]');
    expect(main.className).toContain('lg:overflow-hidden');

    const left = main.firstElementChild as HTMLElement;
    expect(left.className).toContain('lg:grid-rows-');
    expect(left.className).not.toMatch(/(^|\s)grid-rows-\[/);
  });

  it('gives the strategy panel a scroll boundary only where one exists', () => {
    render(<App />);
    const controller = screen.getByText('Strategy controller').closest('section') as HTMLElement;
    // It must scroll on desktop…
    expect(controller.className).toContain('lg:overflow-y-auto');
    // …and must NOT trap scrolling on a phone, where the page scrolls instead.
    expect(controller.className).not.toMatch(/(^|\s)overflow-y-auto(\s|$)/);
  });

  it('renders every terminal panel without a nested scroll trap on mobile', () => {
    render(<App />);
    for (const heading of ['Open positions', 'Receipts & history', 'Terminal', 'Strategy controller']) {
      const section = screen.getByText(heading).closest('section') as HTMLElement;
      expect(section, heading).toBeInTheDocument();
      expect(section.className, `${heading} should not clamp height on mobile`).not.toMatch(
        /(^|\s)h-screen|(^|\s)max-h-\[/,
      );
    }
  });

  it('switches to the backtest workspace and back', () => {
    render(<App />);
    expect(screen.getByTestId('chart')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Backtest/ }));
    expect(screen.getByTestId('backtest-page')).toBeInTheDocument();
    expect(screen.queryByTestId('chart')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(screen.getByTestId('chart')).toBeInTheDocument();
  });

  it('restores the backtest screen from the URL hash', () => {
    window.location.hash = '#backtest';
    render(<App />);
    expect(screen.getByTestId('backtest-page')).toBeInTheDocument();
  });
});
