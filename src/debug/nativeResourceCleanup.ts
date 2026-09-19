import { hasDebugSession, isDebugSessionStopped } from './sessionState';

type Cleanup = () => Promise<boolean>;
const pending = new Map<string, Set<Cleanup>>();
const running = new Map<string, Promise<void>>();

/** Kept outside panel lifetime so closing a panel while running does not lose frees. */
export async function deferNativeCleanup(sessionId: string, cleanup: Cleanup): Promise<void> {
    if (!hasDebugSession(sessionId)) { return; }
    let entries = pending.get(sessionId);
    if (!entries) { pending.set(sessionId, entries = new Set()); }
    entries.add(cleanup);
    await flushNativeCleanup(sessionId);
}

export async function flushNativeCleanup(sessionId: string): Promise<void> {
    if (!isDebugSessionStopped(sessionId)) { return; }
    const active = running.get(sessionId);
    if (active) { return active; }
    const operation = Promise.resolve().then(async () => {
        const entries = pending.get(sessionId);
        if (!entries) { return; }
        for (const cleanup of entries) {
            if (!isDebugSessionStopped(sessionId) || pending.get(sessionId) !== entries) { break; }
            if (await cleanup()) { entries.delete(cleanup); }
        }
        if (entries.size === 0 && pending.get(sessionId) === entries) { pending.delete(sessionId); }
    });
    running.set(sessionId, operation);
    try { await operation; }
    finally { if (running.get(sessionId) === operation) { running.delete(sessionId); } }
}

/** An exited target's address space is gone; never send frees to another session. */
export function discardNativeCleanup(sessionId: string): void {
    pending.delete(sessionId);
}
