/**
 * The browser holds one session cookie, so a request sent after another tab
 * switched accounts goes out as the account now signed in. Work started for one
 * sign-in — a write and what follows its answer, a pending proof of identity, a
 * run of requests — captures `sessionSignal()` when it starts and stops once
 * that aborts. The dashboard reports each sign-in it settles on.
 *
 * A sign-in is a session, not an account: several people may share one
 * account, and signing out and back in, in another tab, is someone else's.
 */
export class SessionChangedError extends Error {
  constructor() {
    super('the signed-in account changed');
    this.name = 'SessionChangedError';
  }
}

let current: string | null | undefined;
let controller = new AbortController();
const leaveListeners = new Set<() => void>();

/** Aborts when the sign-in now held leaves. */
export const sessionSignal = (): AbortSignal => controller.signal;

/** Throws `SessionChangedError` once the sign-in `signal` belongs to has left. */
export function checkSession(signal: AbortSignal) {
  if (signal.aborted) throw new SessionChangedError();
}

/** Names one sign-in for `enterSession`: the account and its session's id, never its token. */
export const sessionIdentity = (signedIn: {
  user: { id: string };
  session: { id: string };
}) => `${signedIn.user.id} ${signedIn.session.id}`;

/**
 * Runs `listener` each time a sign-in leaves, before the next one's dashboard
 * mounts: for state outside React that belongs to it, such as an open dialog.
 */
export function onSessionLeave(listener: () => void) {
  leaveListeners.add(listener);
}

/**
 * The dashboard settled on `next` (`sessionIdentity`), `null` signed out.
 * Leaving a sign-in calls off what was started for it. Work started signed
 * out, such as the end of a sign-in, belongs to whoever signs in, so entering
 * one calls off nothing.
 */
export function enterSession(next: string | null) {
  if (next === current) return;
  if (typeof current === 'string') {
    controller.abort();
    controller = new AbortController();
    for (const listener of leaveListeners) listener();
  }
  current = next;
}
