import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  LogOut,
  Radio,
  Settings,
  ShieldCheck,
  ShieldAlert,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useWorkstation } from '@/store/useWorkstation';
import type { DerivAccount } from '@/types/trading';
import { money, signedMoney } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { cn } from '@/lib/cn';

export function TopBar() {
  const status = useWorkstation((s) => s.status);
  const transport = useWorkstation((s) => s.transport);
  const latency = useWorkstation((s) => s.latencyMs);
  const session = useWorkstation((s) => s.session);
  const accounts = useWorkstation((s) => s.accounts);
  const activeAccountId = useWorkstation((s) => s.activeAccountId);
  const balance = useWorkstation((s) => s.balance);
  const multiplier = useWorkstation((s) => s.multiplier);
  const setMultiplier = useWorkstation((s) => s.setMultiplier);
  const currency = useWorkstation((s) => s.currency);
  const positions = useWorkstation((s) => s.positions);
  const setSettingsOpen = useWorkstation((s) => s.setSettingsOpen);
  const switchAccount = useWorkstation((s) => s.switchAccount);
  const disconnect = useWorkstation((s) => s.disconnect);
  const killAll = useWorkstation((s) => s.killAll);
  const risk = useWorkstation((s) => s.risk);

  const [accountOpen, setAccountOpen] = useState(false);
  const [killOpen, setKillOpen] = useState(false);
  const [multiplierDraft, setMultiplierDraft] = useState(String(multiplier));

  // Keep the draft in sync when the store changes from anywhere else, but never
  // while the operator is mid-edit.
  useEffect(() => setMultiplierDraft(String(multiplier)), [multiplier]);

  const commitMultiplier = (raw: string) => {
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) {
      setMultiplierDraft(String(multiplier));
      return;
    }
    setMultiplier(parsed);
  };
  const [killing, setKilling] = useState(false);

  const unrealised = positions.reduce((acc, p) => acc + p.profit, 0);
  const activeAccount = accounts.find((a) => a.accountId === activeAccountId);

  return (
    <header className="flex min-h-[3.5rem] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-terminal-700 bg-terminal-900/90 px-2 py-1.5 sm:px-3 lg:h-14 lg:flex-nowrap lg:py-0">
      {/* brand + connection */}
      <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-md border border-accent/30 bg-accent/10">
            <Activity className="h-4 w-4 text-accent" />
          </div>
          <div className="hidden leading-tight sm:block">
            <div className="text-sm font-semibold tracking-tight text-slate-100">Spike Hunter</div>
            <div className="text-[10px] uppercase tracking-[0.14em] text-slate-500">Deriv Synthetic Workstation</div>
          </div>
        </div>

        <div className="ml-1 flex items-center gap-2 rounded-md border border-terminal-700 bg-terminal-850 px-2 py-1">
          <ConnectionDot status={status} />
          <span className="hidden text-[11px] font-medium text-slate-300 sm:inline">{statusLabel(status)}</span>
          {latency != null && status === 'connected' ? (
            <span className="numeric flex items-center gap-1 border-l border-terminal-700 pl-2 text-[10px] text-slate-500">
              <Radio className="h-3 w-3" />
              {latency}ms
            </span>
          ) : null}
        </div>

        <span
          className={cn(
            'chip hidden md:inline-flex',
            transport === 'simulator' || transport === 'browser-sim'
              ? 'border-amberish/40 bg-amberish/10 text-amberish'
              : transport === 'relay'
                ? 'border-accent/40 bg-accent/10 text-accent'
                : 'border-terminal-600 text-slate-400',
          )}
          title={
            transport === 'browser-sim'
              ? 'Simulator running inside this page — no real money at risk, and real Deriv history is still reachable for backtests.'
              : transport === 'simulator'
                ? 'Connected to the bundled market simulator — no real money at risk.'
                : transport === 'relay'
                  ? 'Routed through the local relay, which enforces server-side stake and account limits.'
                  : 'Direct connection to Deriv from the browser.'
          }
        >
          {transport === 'browser-sim' ? 'DEMO SIM' : transport === 'simulator' ? 'SIMULATOR' : transport === 'relay' ? 'RELAY' : 'DIRECT'}
        </span>

        {risk.tradingHalted ? (
          <span className="chip border-bear/40 bg-bear/10 text-bear">
            <AlertTriangle className="h-3 w-3" /> HALTED
          </span>
        ) : null}
      </div>

      {/* account + actions */}
      <div className="flex items-center gap-2">
        {positions.length > 0 ? (
          <div className="hidden items-center gap-2 rounded-md border border-terminal-700 bg-terminal-850 px-2.5 py-1 lg:flex">
            <span className="text-[10px] uppercase tracking-wide text-slate-500">Unrealised</span>
            <span className={cn('numeric text-xs font-semibold', unrealised >= 0 ? 'text-bull' : 'text-bear')}>
              {signedMoney(unrealised, currency)}
            </span>
          </div>
        ) : null}

        {/* account switcher */}
        <div className="relative">
          <button
            onClick={() => setAccountOpen((v) => !v)}
            disabled={!session}
            className={cn(
              'flex h-9 items-center gap-2 rounded-md border px-2.5 text-left transition-colors',
              session
                ? 'border-terminal-600 bg-terminal-850 hover:border-terminal-500 hover:bg-terminal-800'
                : 'cursor-not-allowed border-terminal-700 bg-terminal-900 opacity-70',
            )}
          >
            {activeAccount ? <AccountBadge account={activeAccount} /> : <ShieldAlert className="h-3.5 w-3.5 text-slate-500" />}
            <div className="leading-tight">
              <div className="numeric text-[11px] font-semibold text-slate-100">
                {activeAccount?.accountId ?? 'Not authorized'}
              </div>
              <div className="numeric hidden text-[10px] text-slate-500 sm:block">
                {session ? money(balance, currency) : 'Add token in Settings'}
              </div>
            </div>
            <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
          </button>

          {accountOpen && session ? (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setAccountOpen(false)} />
              <div className="absolute right-0 top-11 z-40 w-72 overflow-hidden rounded-lg border border-terminal-600 bg-terminal-850 shadow-2xl shadow-black/70">
                <div className="border-b border-terminal-700 px-3 py-2">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">Linked accounts</div>
                  <div className="truncate text-[11px] text-slate-400">{session.email ?? session.fullName ?? 'Deriv account'}</div>
                </div>
                <div className="max-h-64 overflow-y-auto py-1">
                  {accounts.map((account) => (
                    <button
                      key={account.accountId}
                      onClick={async () => {
                        setAccountOpen(false);
                        await switchAccount(account.accountId);
                      }}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-terminal-750',
                        account.accountId === activeAccountId && 'bg-terminal-800',
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <AccountBadge account={account} />
                        <div className="leading-tight">
                          <div className="numeric text-[11px] font-medium text-slate-200">{account.accountId}</div>
                          <div className="text-[10px] text-slate-500">
                            {account.type === 'demo' ? 'Demo' : 'Real money'} · {account.currency}
                          </div>
                        </div>
                      </div>
                      <span className="numeric text-[11px] text-slate-400">{money(account.balance, account.currency)}</span>
                    </button>
                  ))}
                </div>
                <div className="flex items-center justify-between border-t border-terminal-700 px-2 py-1.5">
                  <button
                    onClick={() => {
                      setAccountOpen(false);
                      setSettingsOpen(true);
                    }}
                    className="flex items-center gap-1.5 rounded px-2 py-1 text-[11px] text-slate-400 hover:bg-terminal-750 hover:text-slate-200"
                  >
                    <Settings className="h-3 w-3" /> Settings
                  </button>
                  <button
                    onClick={() => {
                      setAccountOpen(false);
                      disconnect();
                    }}
                    className="flex items-center gap-1.5 rounded px-2 py-1 text-[11px] text-slate-400 hover:bg-terminal-750 hover:text-bear"
                  >
                    <LogOut className="h-3 w-3" /> Sign out
                  </button>
                </div>
              </div>
            </>
          ) : null}
        </div>

        <Button variant="ghost" size="icon" onClick={() => setSettingsOpen(true)} title="Settings">
          <Settings className="h-4 w-4" />
        </Button>

        <Button
          variant="danger"
          size="sm"
          className="h-9 uppercase tracking-wide"
          onClick={() => setKillOpen(true)}
          disabled={positions.length === 0}
          title={positions.length === 0 ? 'No open positions' : 'Liquidate every open position immediately'}
        >
          {/* Contract multiplier lives here because it applies to every entry,
              strategy or manual, and it is the one number that silently scales
              the size of a loss. */}
          <label
            className="hidden items-center gap-1 rounded border border-terminal-600 bg-terminal-900 px-1.5 py-0.5 lg:flex"
            title="Multiplier applied to every new multiplier contract"
          >
            <span className="text-[9px] uppercase tracking-wider text-slate-500">x</span>
            <input
              type="number"
              min={1}
              max={300}
              step={10}
              value={multiplierDraft}
              onChange={(e) => setMultiplierDraft(e.target.value)}
              onBlur={() => commitMultiplier(multiplierDraft)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitMultiplier(multiplierDraft);
              }}
              aria-label="Contract multiplier"
              className="numeric w-12 bg-transparent text-[11px] text-slate-200 focus:outline-none"
            />
          </label>

          <AlertTriangle className="h-4 w-4" />
          <span className="hidden sm:inline">Kill all</span>
          {positions.length ? <span className="numeric rounded bg-black/30 px-1 text-[10px]">{positions.length}</span> : null}
        </Button>
      </div>

      {/* KILL ALL confirmation. The actual liquidation runs in parallel and the
          dialog closes immediately so the UI never freezes. */}
      <ConfirmDialog
        open={killOpen}
        onOpenChange={setKillOpen}
        title="Liquidate all open positions?"
        description={`This closes ${positions.length} position(s) at market, immediately. There is no undo.`}
        confirmLabel={killing ? 'Closing…' : 'Kill all positions'}
        destructive
        onConfirm={() => {
          setKilling(true);
          void killAll().finally(() => setKilling(false));
        }}
      >
        <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-terminal-700 bg-terminal-950 p-2">
          {positions.map((p) => (
            <div key={p.contractId} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="numeric text-slate-400">#{p.contractId}</span>
              <span className="text-slate-300">
                {p.symbol} {p.direction}
              </span>
              <span className={cn('numeric', p.profit >= 0 ? 'text-bull' : 'text-bear')}>{signedMoney(p.profit, currency)}</span>
            </div>
          ))}
        </div>
      </ConfirmDialog>
    </header>
  );
}

function ConnectionDot({ status }: { status: string }) {
  const color =
    status === 'connected'
      ? 'bg-bull'
      : status === 'reconnecting' || status === 'connecting'
        ? 'bg-amberish'
        : status === 'disconnected'
          ? 'bg-bear'
          : 'bg-slate-500';
  const Icon = status === 'connected' ? Wifi : status === 'disconnected' ? WifiOff : ShieldCheck;
  return (
    <span className="relative flex h-3 w-3 items-center justify-center">
      <span className={cn('absolute h-2 w-2 rounded-full', color, status === 'connected' && 'animate-pulse-dot')} />
      <Icon className="h-3 w-3 opacity-0" aria-hidden />
    </span>
  );
}

function statusLabel(status: string): string {
  switch (status) {
    case 'connected':
      return 'Connected';
    case 'connecting':
      return 'Connecting…';
    case 'reconnecting':
      return 'Reconnecting…';
    case 'disconnected':
      return 'Disconnected';
    default:
      return 'Standby';
  }
}

function AccountBadge({ account }: { account: DerivAccount }) {
  return (
    <span
      className={cn(
        'flex h-5 items-center rounded px-1.5 text-[9px] font-bold uppercase tracking-wide',
        account.type === 'demo'
          ? 'bg-amberish/15 text-amberish'
          : 'bg-bear/15 text-bear',
      )}
    >
      {account.type === 'demo' ? 'DEMO' : 'REAL'}
    </span>
  );
}
