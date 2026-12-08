import type { SymbolCode } from './market';

/** Where the socket actually points. */
/** `browser-sim` runs the simulator inside the page — used on serverless hosts. */
export type TransportMode = 'direct' | 'relay' | 'simulator' | 'browser-sim';

export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export type AccountType = 'demo' | 'real';

export interface DerivAccount {
  /** Deriv login id, e.g. `VRTC654321` or `CR123456`. */
  accountId: string;
  type: AccountType;
  currency: string;
  balance: number;
  /** Human label for the account type shown in the switcher. */
  accountCategory: string;
  isDisabled: boolean;
}

export interface AuthorizedSession {
  loginId: string;
  currency: string;
  balance: number;
  isVirtual: boolean;
  email?: string;
  fullName?: string;
  scopes: string[];
  accounts: DerivAccount[];
}

/** MULTUP/MULTDOWN are multipliers, CALL/PUT are rise/fall options. */
export type ContractType = 'MULTUP' | 'MULTDOWN' | 'CALL' | 'PUT';
export type TradeDirection = 'BUY' | 'SELL';

export interface ContractPlan {
  contractType: ContractType;
  family: 'multiplier' | 'risefall';
  /** Multiplier value for MULTUP/MULTDOWN (ignored for CALL/PUT). */
  multiplier?: number;
  /** Option duration, required for CALL/PUT only. */
  duration?: number;
  durationUnit?: 't' | 's' | 'm';
}

export interface Proposal {
  id: string;
  askPrice: number;
  payout: number;
  spot: number;
  spotTime: number;
  contractType: ContractType;
  symbol: SymbolCode;
  /** Deriv's own commission quote for multipliers, if provided. */
  commission?: number;
}

export interface EntryParams {
  symbol: SymbolCode;
  direction: TradeDirection;
  stake: number;
  stopLossTicks: number;
  takeProfitTicks?: number;
  /** Strategy id that produced the signal (for audit + receipt attribution). */
  strategyId: string;
  reason: string;
  /**
   * Multiplier scale (x100 by default). Carried on the entry so a position
   * rehydrated from the exchange is valued the same way it was opened.
   */
  multiplier?: number;
  /**
   * True when the operator chose the direction themselves.
   *
   * Boom and Crash are asymmetric instruments: the spike (and therefore the
   * edge in Strategy 1) only exists in one direction. A manual direction is
   * still routed — the operator is never locked out — but it is excluded from
   * the strategy's spike hunt, so its spike exits and counters cannot pollute
   * the live statistics. The order router logs the trade-off.
   */
  manualDirection?: boolean;
}

export interface OpenPosition {
  contractId: string;
  /** Deriv's longcode description, useful for receipts. */
  longcode: string;
  symbol: SymbolCode;
  direction: TradeDirection;
  contractType: ContractType;
  stake: number;
  entrySpot: number;
  currentSpot: number;
  /** Unrealised profit reported by Deriv (includes commission). */
  profit: number;
  /** Signed price excursion in points since entry. */
  priceDelta: number;
  multiplier: number;
  boughtAt: number;
  updatedAt: number;
  stopLoss: number | null;
  takeProfit: number | null;
  /** Price level used for the "hard 15-tick exit". */
  hardStopPrice: number | null;
  breakevenArmed: boolean;
  spikeCaptured: boolean;
  strategyId: string;
  /** Max favourable excursion in points, used for the trailing rule. */
  peakFavourable: number;
  /** True when the operator picked the direction against the instrument's bias. */
  manualDirection?: boolean;
  /** True once the strategy has asked Deriv to sell; blocks double-sells. */
  closing: boolean;
  /** Simulation-only flag so the UI can badge synthetic fills. */
  simulated: boolean;
}

export type TradeOutcome = 'WIN' | 'LOSS' | 'BREAKEVEN';

export interface ClosedTrade {
  contractId: string;
  symbol: SymbolCode;
  direction: TradeDirection;
  contractType: ContractType;
  stake: number;
  /** Amount returned to the account on settlement. */
  payout: number;
  /** Realised P/L in account currency (payout - stake). */
  netPnl: number;
  entrySpot: number;
  exitSpot: number;
  openedAt: number;
  closedAt: number;
  outcome: TradeOutcome;
  /** Difference between the expected close price and the actual fill, in points. */
  slippagePoints: number;
  closeReason: string;
  strategyId: string;
  simulated: boolean;
}

export interface LogEntry {
  id: string;
  at: number;
  level: 'INFO' | 'AUTH' | 'TICK' | 'STRAT1' | 'ORDER' | 'RISK' | 'ERROR' | 'SYSTEM';
  message: string;
}

export type LogFilter = 'All' | 'Trades' | 'Errors' | 'System';

export interface RiskLimits {
  maxStakePerTrade: number;
  maxOpenPositions: number;
  /** Hard daily loss cap in account currency; trading pauses when hit. */
  maxDailyLoss: number;
  /** Blocks every order when true. */
  tradingHalted: boolean;
  /** Real accounts additionally require this explicit opt-in. */
  allowRealTrading: boolean;
}
