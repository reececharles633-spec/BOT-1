import { useEffect, useState } from 'react';
import { Zap, History, Settings as SettingsIcon, FlaskConical } from 'lucide-react';
import { TopBar } from '@/components/TopBar';
import { Chart } from '@/components/Chart';
import { PositionsPanel } from '@/components/PositionsPanel';
import { ReceiptsPanel } from '@/components/ReceiptsPanel';
import { ConfigPanel } from '@/components/ConfigPanel';
import { LogsPanel } from '@/components/LogsPanel';
import { SettingsDialog } from '@/components/SettingsDialog';
import { BacktestPage } from '@/components/BacktestPage';
import { useWorkstation } from '@/store/useWorkstation';
import { cn } from '@/lib/cn';

type Screen = 'live' | 'backtest';

/**
 * App shell.
 *
 * Layout note — the previous version pinned the whole app to `h-screen` with
 * `overflow-hidden` and gave each column a `grid-rows` track list. On a phone
 * that produced three problems at once: the chart collapsed to a sliver, the
 * strategy panel could not be scrolled (its own scroll container was shorter
 * than one card), and the bottom panels were unreachable because the page
 * itself refused to scroll.
 *
 * The fix is a single scrolling document on small screens (natural touch
 * scrolling, no nested traps) and the original fixed three-column terminal on
 * `lg` and up, where there is room for it.
 */
export default function App() {
  const initialise = useWorkstation((s) => s.initialise);
  const shutdown = useWorkstation((s) => s.shutdown);
  const symbol = useWorkstation((s) => s.symbol);
  const timeframe = useWorkstation((s) => s.timeframe);
  const candles = useWorkstation((s) => s.candles);
  const positions = useWorkstation((s) => s.positions);
  const closedTrades = useWorkstation((s) => s.closedTrades);
  const lastTick = useWorkstation((s) => s.lastTick);
  const tickRatePerMin = useWorkstation((s) => s.tickRatePerMin);
  const setSymbol = useWorkstation((s) => s.setSymbol);
  const setTimeframe = useWorkstation((s) => s.setTimeframe);

  const [screen, setScreen] = useState<Screen>(() =>
    typeof window !== 'undefined' && window.location.hash === '#backtest' ? 'backtest' : 'live',
  );

  useEffect(() => {
    initialise();
    return () => shutdown();
  }, [initialise, shutdown]);

  // Keep the URL honest so a backtest can be linked to or refreshed.
  useEffect(() => {
    const next = screen === 'backtest' ? '#backtest' : '#live';
    if (window.location.hash !== next) window.history.replaceState(null, '', next);
  }, [screen]);

  useEffect(() => {
    const onHash = () => setScreen(window.location.hash === '#backtest' ? 'backtest' : 'live');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return (
    <div className="flex min-h-dvh flex-col bg-terminal-950 lg:h-dvh lg:overflow-hidden">
      <TopBar />

      <ScreenTabs screen={screen} onChange={setScreen} />

      {screen === 'backtest' ? (
        // The backtest workspace scrolls as one page on mobile; only the
        // desktop split view gets its own scroll boundaries.
        <main className="min-h-0 flex-1 p-2 lg:overflow-hidden">
          <BacktestPage onBackToLive={() => setScreen('live')} />
        </main>
      ) : (
        <main className="grid min-h-0 flex-1 gap-2 p-2 lg:overflow-hidden lg:grid-cols-[minmax(0,1fr)_380px]">
          {/* Left column: chart + books. On phones these stack and the page
              scrolls; on desktop they share the fixed viewport. */}
          <div className="grid min-h-0 gap-2 lg:grid-rows-[minmax(340px,1.55fr)_minmax(160px,0.85fr)_minmax(180px,0.75fr)] lg:overflow-hidden">
            <Chart
              symbol={symbol}
              timeframe={timeframe}
              candles={candles[timeframe]}
              positions={positions}
              closedTrades={closedTrades}
              lastTick={lastTick}
              tickRatePerMin={tickRatePerMin}
              onSymbolChange={setSymbol}
              onTimeframeChange={setTimeframe}
            />
            <PositionsPanel />
            <ReceiptsPanel />
          </div>

          {/* Right column: controls + log. */}
          <div className="grid min-h-0 gap-2 lg:grid-rows-[minmax(0,1fr)_minmax(180px,0.55fr)] lg:overflow-hidden">
            <ConfigPanel />
            <LogsPanel />
          </div>
        </main>
      )}

      <SettingsDialog />
    </div>
  );
}

function ScreenTabs({ screen, onChange }: { screen: Screen; onChange: (s: Screen) => void }) {
  return (
    <nav
      aria-label="Primary"
      className="flex shrink-0 items-center gap-1 border-b border-terminal-700/70 bg-terminal-900/60 px-2 py-1.5"
    >
      <TabButton
        active={screen === 'live'}
        onClick={() => onChange('live')}
        icon={<Zap className="h-3.5 w-3.5" />}
        label="Live terminal"
      />
      <TabButton
        active={screen === 'backtest'}
        onClick={() => onChange('backtest')}
        icon={<FlaskConical className="h-3.5 w-3.5" />}
        label="Backtest"
      />
      <div className="ml-auto flex items-center gap-1.5 pr-1 text-[10px] text-slate-600">
        <History className="hidden h-3 w-3 sm:block" />
        <span className="hidden sm:inline">Replay real Deriv tick history</span>
        <SettingsIcon className="hidden h-3 w-3 lg:block" aria-hidden />
      </div>
    </nav>
  );
}

function TabButton({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex h-7 items-center gap-1.5 rounded px-2.5 text-[11px] font-semibold transition-colors',
        active
          ? 'bg-accent/15 text-accent ring-1 ring-inset ring-accent/30'
          : 'text-slate-400 hover:bg-terminal-800 hover:text-slate-200',
      )}
    >
      {icon}
      {label}
    </button>
  );
}
