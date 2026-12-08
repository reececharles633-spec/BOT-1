/**
 * Tiny, typed localStorage wrapper with versioning and safe fallbacks.
 * Everything is namespaced so the workstation never collides with other apps
 * on the same origin, and reads never throw (private mode / quota errors).
 */
const PREFIX = 'spike-workstation:';

export function loadJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw == null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function saveJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* quota or private-mode — persistence is best effort */
  }
}

export function removeKey(key: string): void {
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {
    /* noop */
  }
}

/**
 * Token storage.
 * ---------------------------------------------------------------------------
 * A Deriv PAT is a bearer credential. We prefer `sessionStorage` (cleared when
 * the tab closes) and only fall back to `localStorage` when the operator opts
 * into "remember on this device". The raw token is never logged or rendered.
 */
const TOKEN_KEY = 'deriv-pat';

export interface StoredToken {
  token: string;
  remember: boolean;
  loginId?: string;
  savedAt: number;
}

export function saveToken(value: StoredToken): void {
  const packed = JSON.stringify(value);
  try {
    if (value.remember) {
      localStorage.setItem(PREFIX + TOKEN_KEY, packed);
      sessionStorage.removeItem(PREFIX + TOKEN_KEY);
    } else {
      sessionStorage.setItem(PREFIX + TOKEN_KEY, packed);
      localStorage.removeItem(PREFIX + TOKEN_KEY);
    }
  } catch {
    /* noop */
  }
}

export function loadToken(): StoredToken | null {
  const sources = [sessionStorage, localStorage];
  for (const store of sources) {
    try {
      const raw = store.getItem(PREFIX + TOKEN_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as StoredToken;
      if (parsed?.token) return parsed;
    } catch {
      /* try next */
    }
  }
  return null;
}

export function clearToken(): void {
  try {
    sessionStorage.removeItem(PREFIX + TOKEN_KEY);
    localStorage.removeItem(PREFIX + TOKEN_KEY);
  } catch {
    /* noop */
  }
}

/** Mask a token for display: never show more than the first/last 3 chars. */
export function maskToken(token: string): string {
  if (token.length <= 8) return '•'.repeat(token.length);
  return `${token.slice(0, 3)}${'•'.repeat(Math.min(18, token.length - 6))}${token.slice(-3)}`;
}
