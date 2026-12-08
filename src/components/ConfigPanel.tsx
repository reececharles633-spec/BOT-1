import { useEffect, useState } from 'react';
import {
  Crosshair,
  ShieldAlert,
  Zap,
  Power,
  Plus,
  Lock,
  Gauge,
  ArrowUpRight,
  ArrowDownRight,
  CircleDot,
} from 'lucide-react';
import { useWorkstation, getStrategy } from '@/store/useWorkstation';
import { INSTRUMENTS, SYMBOL_CODES } from '@/types/market';
import type { SetupState, StrategyStatus } from '@/types/strategy';
import { NumberField } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { money, signedNumber, price as fmtPrice } from '@/lib/format';
import { cn } from '@/lib/cn';

const STATE_STYLES: Record<SetupState, { label: string; className: string; dot: string }> = {
  IDLE: { label: 'Idle', className: 'border-terminal-600 bg-terminal-800 text-slate-400', dot: 'bg-slate-500' },
  WATCHING: { label: 'Watching', className: 'border-accent/30 bg-accent/10 text-accent', dot: 'bg-accent' },
  ARMED: { label: 'Armed', className: 'border-bull/40 bg-bull/10 text-bull', dot: 'bg-bull animate-pulse-dot' },
  IN_POSITION: { label: 'In position', className: 'border-violet-500/40 bg-violet-500/10 text-violet-300', dot: 'bg-violet-400' },
  COOLDOWN: { label: 'Cooldown', className: 'border-amberish/40 bg-amberish/10 text-amberish', dot: 'bg-amberish' },
  PAUSED: { label: 'Paused', className: 'border-terminal-600 bg-terminal-800 text-slate-500', dot: 'bg-slate-600' },
};

export function ConfigPanel() {
  const config = useWorkstation((s) => s.strategyConfig);
  const enabled = useWorkstation((s) => s.strategyEnabled);
  const setEnabled = useWorkstation((s) => s.setStrategyEnabled);
  const update = useWorkstation((s) => s.updateStrategyConfig);
  const risk = useWorkstation((s) => s.risk);
  const updateRisk = useWorkstation((s) => s.updateRisk);
  const session = useWorkstation((s) => s.session);
  const currency = useWorkstation((s) => s.currency);
  const setSymbol = useWorkstation((s) => s.setSymbol);
  const manualBuy = useWorkstation((s) => s.manualBuy);
  const positions = useWorkstation((s) => s.positions);

  const [status, setStatus] = useState<StrategyStatus | null>(null);
  const [toggling, setToggling] = useState(false);
  const [placing, setPlacing] = useState(false);

  // The strategy mutates its status synchronously outside React's render loop,
  // so poll it at a UI cadence. Only assign when something actually changed:
  // previously this replaced the object every 400ms, re-rendering ~40 inputs.
  useEffect(() => {
    const read = () => {
      const next = getStrategy()?.getStatus() ?? null;
      setStatus((prev) => {
        if (prev === next) return prev;
        if (
          prev &&
          next &&
          prev.state === next.state &&
          prev.message === next.message &&
          prev.spikesCaptured === next.spikesCaptured &&
          prev.entriesToday === next.entriesToday &&
          prev.distanceToZone === next.distanceToZone &&
          prev.activeZone?.price === next.activeZone?.price
        ) {
          return prev;
        }
        return next;
      });
    };
    read();
    const timer = setInterval(read, 500);
    return () => clearInterval(timer);
  }, [config.symbol]);

  const instrument = INSTRUMENTS[config.symbol];
  const stateStyle = STATE_STYLES[status?.state ?? 'IDLE'];
  const isBoom = instrument.kind === 'boom';
  const manualDirection = isBoom ? 'BUY' : 'SELL';
  const atCapacity = positions.length >= Math.max(1, risk.maxOpenPositions);
  const stakeTooHigh = config.stake > risk.maxStakePerTrade;

  return (
    <section className="panel lg:min-h-0 lg:overflow-y-auto">
      <header className="panel-header sticky top-0 z-20 bg-terminal-900">
        <span className="panel-title">
          <Crosshair className="h-3.5 w-3.5" />
          Strategy controller
        </span>
        <span className={cn('chip', stateStyle.className)}>
          <span className={cn('h-1.5 w-1.5 rounded-full', stateStyle.dot)} />
          {stateStyle.label}
        </span>
      </header>

      <div className="space-y-3 p-3">
        {/* ── Strategy 1 header + master toggle ─────────────────────────── */}
        <div className="rounded-lg border border-terminal-700 bg-terminal-850/60 p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <Zap className="h-3.5 w-3.5 text-violet-400" />
                <h3 className="truncate text-xs font-semibold text-slate-100">Strategy 1: Asymmetric Spike Hunter</h3>
              </div>
              <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
                Fades into validated {isBoom ? 'support' : 'resistance'}, survives the bleed, and exits on the{' '}
                {isBoom ? 'upward' : 'downward'} spike.
              </p>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1">
              <Switch
                checked={enabled}
                disabled={toggling || !session}
                onCheckedChange={async (next) => {
                  setToggling(true);
                  try {
                    await setEnabled(next);
                  } finally {
                    setToggling(false);
                  }
                }}
                aria-label="Enable Strategy 1"
              />
              <span className={cn('text-[9px] font-bold uppercase tracking-wider', enabled ? 'text-bull' : 'text-slate-600')}>
                {enabled ? 'Live' : 'Off'}
              </span>
            </div>
          </div>

          {/* live status strip */}
          <div className="mt-2.5 rounded border border-terminal-700/70 bg-terminal-950/60 px-2 py-1.5">
            <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
              <CircleDot className="h-2.5 w-2.5 text-slate-600" />
              <span className="truncate" title={status?.message}>
                {status?.message ?? (session ? 'Strategy idle.' : 'Authorize an account to arm the strategy.')}
              </span>
            </div>
            <div className="mt-1.5 grid grid-cols-3 gap-2 border-t border-terminal-800 pt-1.5 text-[9px]">
              <Metric label="Zone" value={status?.activeZone ? fmtPrice(status.activeZone.price) : '—'} />
              <Metric
                label="Distance"
                value={status?.distanceToZone != null ? `${status.distanceToZone.toFixed(0)} pts` : '—'}
                accent={status?.distanceToZone != null && status.distanceToZone <= config.zoneBufferPips ? 'bull' : undefined}
              />
              <Metric label="Spikes" value={String(status?.spikesCaptured ?? 0)} />
            </div>
          </div>
        </div>

        {/* ── parameters ────────────────────────────────────────────────── */}
        <div className="grid grid-cols-2 gap-2.5">
          <label className="col-span-2 block">
            <span className="field-label">Asset</span>
            <select
              value={config.symbol}
              onChange={(e) => {
                const next = e.target.value as typeof config.symbol;
                setSymbol(next);
              }}
              className="h-8 w-full cursor-pointer rounded-md border border-terminal-600 bg-terminal-850 px-2 text-xs text-slate-200 focus:border-accent/60 focus:outline-none"
            >
              {SYMBOL_CODES.map((code) => (
                <option key={code} value={code}>
                  {INSTRUMENTS[code].label} — {INSTRUMENTS[code].kind === 'boom' ? 'BUY only' : 'SELL only'}
                </option>
              ))}
            </select>
            <span className="field-hint">
              Direction is locked: {isBoom ? 'Boom spikes up, so only MULTUP/BUY is routed.' : 'Crash spikes down, so only MULTDOWN/SELL is routed.'}
            </span>
          </label>

          <NumberField
            label="Stake"
            suffix={currency}
            value={config.stake}
            min={0.01}
            max={risk.maxStakePerTrade}
            step={0.01}
            onChange={(v) => update({ stake: v })}
            hint={stakeTooHigh ? `Above the ${money(risk.maxStakePerTrade, currency)} cap` : undefined}
          />

          <NumberField
            label="Stop loss"
            suffix="ticks"
            value={config.stopLossTicks}
            min={1}
            max={500}
            step={1}
            onChange={(v) => update({ stopLossTicks: v })}
            hint="Hard market exit, not a resting order"
          />

          <NumberField
            label="Spike threshold"
            suffix="pts"
            value={config.spikeThresholdPips}
            min={1}
            max={500}
            step={1}
            onChange={(v) => update({ spikeThresholdPips: v })}
            hint={`Typical spike ≈ ${instrument.typicalSpikePoints} pts`}
          />

          <NumberField
            label="Breakeven at"
            suffix="pts"
            value={config.breakevenTicks}
            min={1}
            max={500}
            step={1}
            onChange={(v) => update({ breakevenTicks: v })}
            hint="Locks stop at entry +1 tick"
          />

          <NumberField
            label="Max concurrent"
            value={config.maxConcurrentTrades}
            min={1}
            max={10}
            step={1}
            onChange={(v) => update({ maxConcurrentTrades: v })}
            hint={`Risk cap: ${risk.maxOpenPositions || '∞'}`}
          />

          <NumberField
            label="Zone lookback"
            suffix="bars"
            value={config.zoneLookbackBars}
            min={10}
            max={300}
            step={5}
            onChange={(v) => update({ zoneLookbackBars: v })}
            hint="M15/M5 structure depth"
          />

          <NumberField
            label="Zone buffer"
            suffix="pts"
            value={config.zoneBufferPips}
            min={1}
            max={200}
            step={1}
            onChange={(v) => update({ zoneBufferPips: v })}
            hint="Arming proximity"
          />

          <NumberField
            label="Cooldown"
            suffix="sec"
            value={config.cooldownSeconds}
            min={0}
            max={600}
            step={5}
            onChange={(v) => update({ cooldownSeconds: v })}
          />

          <NumberField
            label="Take profit cap"
            suffix="pts"
            value={config.takeProfitTicks}
            min={0}
            max={1000}
            step={5}
            onChange={(v) => update({ takeProfitTicks: v })}
            hint="0 = spike exit only"
          />
        </div>

        {/* spike exit mode */}
        <div className="rounded-md border border-terminal-700 bg-terminal-850/40 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-[11px] font-medium text-slate-200">Close immediately on spike</div>
              <div className="text-[10px] text-slate-500">
                Off = hold and trail for {config.trailCandles} candles after the spike
              </div>
            </div>
            <Switch
              checked={config.closeOnSpike}
              onCheckedChange={(v) => update({ closeOnSpike: v })}
              aria-label="Close immediately on spike"
            />
          </div>
          {!config.closeOnSpike ? (
            <div className="mt-2">
              <NumberField
                label="Trail candles"
                value={config.trailCandles}
                min={1}
                max={20}
                step={1}
                onChange={(v) => update({ trailCandles: v })}
              />
            </div>
          ) : null}
        </div>

        {/* ── risk controls ─────────────────────────────────────────────── */}
        <div className="rounded-md border border-terminal-700 bg-terminal-850/40 p-2.5">
          <div className="mb-2 flex items-center gap-1.5">
            <Gauge className="h-3 w-3 text-slate-500" />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Risk controls</span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <NumberField
              label="Max stake"
              value={risk.maxStakePerTrade}
              min={0.01}
              max={1000}
              step={0.5}
              onChange={(v) => updateRisk({ maxStakePerTrade: v })}
            />
            <NumberField
              label="Max open"
              value={risk.maxOpenPositions}
              min={0}
              max={50}
              step={1}
              onChange={(v) => updateRisk({ maxOpenPositions: v })}
            />
            <NumberField
              label="Daily loss"
              value={risk.maxDailyLoss}
              min={0}
              max={10000}
              step={5}
              onChange={(v) => updateRisk({ maxDailyLoss: v })}
            />
          </div>
          <div className="mt-2 flex items-center justify-between rounded border border-terminal-700 bg-terminal-900 px-2 py-1.5">
            <span className="flex items-center gap-1.5 text-[10px] text-slate-400">
              <Power className="h-3 w-3" />
              Halt all entries
            </span>
            <Switch checked={risk.tradingHalted} onCheckedChange={(v) => updateRisk({ tradingHalted: v })} />
          </div>
          <div className="mt-1.5 flex items-center justify-between rounded border border-bear/20 bg-bear/5 px-2 py-1.5">
            <span className="flex items-center gap-1.5 text-[10px] text-bear/80">
              <ShieldAlert className="h-3 w-3" />
              Allow real money
            </span>
            <Switch
              checked={risk.allowRealTrading}
              onCheckedChange={(v) => updateRisk({ allowRealTrading: v })}
              aria-label="Allow real money trading"
            />
          </div>
        </div>

        {/* ── manual ticket ─────────────────────────────────────────────── */}
        <div className="rounded-md border border-terminal-700 bg-terminal-850/40 p-2.5">
          <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Manual order</div>
          <Button
            variant={isBoom ? 'bull' : 'bear'}
            size="sm"
            className="w-full"
            loading={placing}
            disabled={!session || !enabled || atCapacity || risk.tradingHalted || stakeTooHigh}
            onClick={async () => {
              setPlacing(true);
              try {
                await manualBuy(manualDirection, config.stake);
              } finally {
                setPlacing(false);
              }
            }}
          >
            {isBoom ? <ArrowUpRight className="h-3.5 w-3.5" /> : <ArrowDownRight className="h-3.5 w-3.5" />}
            {manualDirection} {config.stake.toFixed(2)} {currency}
          </Button>
          <div className="mt-1 text-[10px] text-slate-600">
            {!session
              ? 'Authorize to trade'
              : !enabled
                ? 'Arm Strategy 1 to enable manual orders'
                : atCapacity
                  ? 'Max open positions reached'
                  : risk.tradingHalted
                    ? 'Entries halted by risk control'
                    : `Market order · SL ${config.stopLossTicks} pts`}
          </div>
        </div>

        {/* ── strategy 2 placeholder ────────────────────────────────────── */}
        <div className="rounded-lg border border-dashed border-terminal-700 bg-terminal-900/40 p-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Lock className="h-3 w-3 text-slate-600" />
              <span className="text-[11px] font-semibold text-slate-500">Strategy 2</span>
            </div>
            <span className="chip border-terminal-700 text-slate-600">Inactive</span>
          </div>
          <p className="mt-1.5 text-[10px] leading-relaxed text-slate-600">
            Modular slot. Implement <code className="text-slate-500">ITradingStrategy</code> in{' '}
            <code className="text-slate-500">src/strategies/</code> and register it with the manager — no UI or transport
            changes required.
          </p>
          <Button variant="outline" size="xs" className="mt-2 w-full" disabled>
            <Plus className="h-3 w-3" /> Add strategy module
          </Button>
        </div>

        <div className="pb-1 text-center text-[9px] text-slate-700">
          {positions.length}/{risk.maxOpenPositions || '∞'} slots · {signedNumber(config.stake, 2)} {currency} risk per entry
        </div>
      </div>
    </section>
  );
}

function Metric({ label, value, accent }: { label: string; value: string; accent?: 'bull' }) {
  return (
    <div className="leading-tight">
      <div className="text-slate-600">{label}</div>
      <div className={cn('numeric font-semibold', accent === 'bull' ? 'text-bull' : 'text-slate-300')}>{value}</div>
    </div>
  );
}
