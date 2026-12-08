import { useEffect } from 'react';
import { TopBar } from '@/components/TopBar';
import { Chart } from '@/components/Chart';
import { PositionsPanel } from '@/components/PositionsPanel';
import { ReceiptsPanel } from '@/components/ReceiptsPanel';
import { ConfigPanel } from '@/components/ConfigPanel';
import { LogsPanel } from '@/components/LogsPanel';
import { SettingsDialog } from '@/components/SettingsDialog';
import { useWorkstation } from '@/store/useWorkstation';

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

  useEffect(() => {
    initialise();
    return () => shutdown();
  }, [initialise, shutdown]);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-terminal-950">
      <TopBar />

      {/* Dense three-region terminal: chart + books left, controls right. */}
      <main className="grid min-h-0 flex-1 gap-2 overflow-hidden p-2 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="grid min-h-0 grid-rows-[minmax(320px,1.55fr)_minmax(150px,0.85fr)_minmax(150px,0.75fr)] gap-2 overflow-hidden">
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

        <div className="grid min-h-0 grid-rows-[minmax(0,1fr)_minmax(140px,0.5fr)] gap-2 overflow-hidden">
          <ConfigPanel />
          <LogsPanel />
        </div>
      </main>

      <SettingsDialog />
    </div>
  );
}
