// Tab-scoped session (SPEC 5.13 as amended for 0.2.4): the opened invite, the chosen name and a pending claim nonce
// live in sessionStorage for this tab only. They survive reload, Back and Forward, and an iOS background-tab discard
// in the same tab; they never reach another tab, localStorage, cookies or IndexedDB, and they go when the tab closes.
// Leave, Access removed and an expired link clear them.

export interface GuestSession { invite: string; name?: string; nonce?: string }

const key = () => `obmp:${location.pathname}`;

export function loadSession(): GuestSession | null {
  try {
    const raw = sessionStorage.getItem(key());
    if (!raw) return null;
    const s = JSON.parse(raw) as GuestSession;
    return typeof s.invite === "string" && s.invite ? s : null;
  } catch {
    return null;
  }
}

export function saveSession(s: GuestSession): void {
  try { sessionStorage.setItem(key(), JSON.stringify(s)); } catch { /* storage off: the tab works, a reload asks for the link again */ }
}

export function clearSession(): void {
  try { sessionStorage.removeItem(key()); } catch { /* nothing kept */ }
}
