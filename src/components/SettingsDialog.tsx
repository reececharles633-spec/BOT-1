import { useEffect, useState } from 'react';
import { KeyRound, ShieldCheck, Radio, ExternalLink, Trash2, FlaskConical, AlertTriangle } from 'lucide-react';
import { useWorkstation } from '@/store/useWorkstation';
import { loadToken, maskToken } from '@/store/persistence';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/cn';

export function SettingsDialog() {
  const open = useWorkstation((s) => s.settingsOpen);
  const setOpen = useWorkstation((s) => s.setSettingsOpen);
  const connect = useWorkstation((s) => s.connectWithToken);
  const session = useWorkstation((s) => s.session);
  const transport = useWorkstation((s) => s.transport);
  const reauthPrompt = useWorkstation((s) => s.reauthPrompt);
  const risk = useWorkstation((s) => s.risk);
  const updateRisk = useWorkstation((s) => s.updateRisk);
  const log = useWorkstation((s) => s.log);

  const [token, setToken] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stored, setStored] = useState(() => loadToken());

  useEffect(() => {
    if (open) setStored(loadToken());
  }, [open]);

  useEffect(() => {
    if (reauthPrompt) setError(reauthPrompt);
  }, [reauthPrompt]);

  const submit = async () => {
    if (!token.trim()) {
      setError('Paste your Deriv Personal Access Token (it needs the “trade” scope).');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await connect(token.trim(), remember);
      setToken('');
      setStored(loadToken());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const switchTransport = (mode: 'relay' | 'simulator' | 'direct') => {
    const url = new URL(window.location.href);
    if (mode === 'relay') url.searchParams.delete('transport');
    else url.searchParams.set('transport', mode);
    window.location.href = url.toString();
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        title="Connection & credentials"
        description="Your token is used to authorize preview mode accounts and can execute real trades if you enable live trading."
        className="w-[min(94vw,620px)] max-h-[88vh] overflow-y-auto"
      >
        {/* transport */}
        <div className="mb-4">
          <div className="field-label">Data source</div>
          <div className="grid grid-cols-3 gap-1.5">
            <TransportCard
              active={transport === 'relay'}
              title="Relay → Deriv"
              subtitle="Server-enforced limits"
              icon={<ShieldCheck className="h-3.5 w-3.5" />}
              onClick={() => switchTransport('relay')}
            />
            <TransportCard
              active={transport === 'simulator'}
              title="Simulator"
              subtitle="No credentials needed"
              icon={<FlaskConical className="h-3.5 w-3.5" />}
              onClick={() => switchTransport('simulator')}
            />
            <TransportCard
              active={transport === 'direct'}
              title="Direct"
              subtitle="Browser → Deriv"
              icon={<Radio className="h-3.5 w-3.5" />}
              onClick={() => switchTransport('direct')}
            />
          </div>
          {transport === 'simulator' ? (
            <p className="field-hint">
              Simulator mode speaks the Deriv protocol but generates synthetic prices locally. Any non-empty token
              authorizes a demo session — use one containing “cr” to preview a real-account layout.
            </p>
          ) : null}
        </div>

        {/* token */}
        <div className="rounded-lg border border-terminal-700 bg-terminal-850/50 p-3">
          <div className="mb-2 flex items-center gap-1.5">
            <KeyRound className="h-3.5 w-3.5 text-slate-500" />
            <span className="text-[11px] font-semibold text-slate-200">Deriv Personal Access Token</span>
          </div>

          {session ? (
            <div className="flex items-center justify-between rounded border border-bull/25 bg-bull/5 px-2.5 py-2">
              <div className="text-[11px]">
                <div className="font-semibold text-bull">Authorized</div>
                <div className="numeric text-slate-400">
                  {session.loginId} · {session.currency} · {session.isVirtual ? 'Demo' : 'Real'}
                </div>
              </div>
              <span className="chip border-bull/40 bg-bull/10 text-bull">Connected</span>
            </div>
          ) : (
            <>
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="a1-XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submit();
                }}
              />
              <label className="mt-2 flex items-center justify-between gap-2 text-[10px] text-slate-400">
                <span>
                  Remember this token on this device
                  <span className="block text-slate-600">
                    Off = kept in session memory only, cleared when the tab closes.
                  </span>
                </span>
                <Switch checked={remember} onCheckedChange={setRemember} aria-label="Remember token" />
              </label>
              <div className="mt-2 flex items-center justify-between gap-2">
                <a
                  href="https://app.deriv.com/account/api-token"
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 text-[10px] text-accent hover:underline"
                >
                  Create a token <ExternalLink className="h-2.5 w-2.5" />
                </a>
                <Button size="sm" variant="primary" loading={busy} onClick={() => void submit()}>
                  Authorize
                </Button>
              </div>
            </>
          )}

          {stored ? (
            <div className="mt-2 flex items-center justify-between border-t border-terminal-700/70 pt-2 text-[10px] text-slate-500">
              <span className="numeric">
                Stored: {maskToken(stored.token)} · {stored.remember ? 'localStorage' : 'sessionStorage'}
              </span>
              <button
                onClick={() => {
                  useWorkstation.getState().disconnect();
                  setStored(null);
                }}
                className="inline-flex items-center gap-1 text-slate-500 transition-colors hover:text-bear"
              >
                <Trash2 className="h-3 w-3" /> Forget
              </button>
            </div>
          ) : null}

          {error ? (
            <div className="mt-2 flex items-start gap-1.5 rounded border border-bear/30 bg-bear/5 px-2 py-1.5 text-[10px] text-bear">
              <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
        </div>

        {/* real-money guard */}
        <div className="mt-3 rounded-lg border border-bear/25 bg-bear/5 p-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-[11px] font-semibold text-bear">Real-money session consent</div>
              <p className="mt-0.5 text-[10px] leading-relaxed text-slate-400">
                Real accounts stay locked until you enable this for the current session, plus the server must allow it
                (<code className="text-slate-500">ENABLE_REAL_TRADING</code>). Consent resets on every reload.
              </p>
            </div>
            <Switch
              checked={risk.allowRealTrading}
              onCheckedChange={(v) => {
                updateRisk({ allowRealTrading: v });
                log('RISK', v ? 'Operator enabled real-money trading for this session.' : 'Operator disabled real-money trading.');
              }}
              aria-label="Allow real money trading"
            />
          </div>
        </div>

        <div className="mt-3 flex items-center justify-between text-[10px] text-slate-600">
          <span>
            Upstream app id <span className="numeric text-slate-400">{import.meta.env.VITE_DERIV_APP_ID ?? '1089'}</span>
          </span>
          <button onClick={() => setOpen(false)} className={cn('rounded px-2 py-1 text-slate-400 hover:bg-terminal-750')}>
            Close
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function TransportCard({
  active,
  title,
  subtitle,
  icon,
  onClick,
}: {
  active: boolean;
  title: string;
  subtitle: string;
  icon: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'flex flex-col items-start gap-0.5 rounded-md border px-2 py-1.5 text-left transition-colors',
        active
          ? 'border-accent/50 bg-accent/10 text-accent'
          : 'border-terminal-600 bg-terminal-850 text-slate-400 hover:border-terminal-500 hover:text-slate-200',
      )}
    >
      <span className="flex items-center gap-1 text-[10px] font-semibold">
        {icon}
        {title}
      </span>
      <span className="text-[9px] leading-tight text-slate-500">{subtitle}</span>
    </button>
  );
}
