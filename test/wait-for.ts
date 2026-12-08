/**
 * Waiting on something the operating system does on its own schedule: a process starting or ending, a socket closing,
 * FSEvents reporting a write, a tmux pane drawing. `probe` is asked every `everyMs` until it answers truthy or `ms` have
 * passed, and its last answer is returned for the test to assert on, so a wait that runs out fails on the outcome it
 * was waiting for.
 *
 * 2026-12-08: the gate runs on a Mac shared with a dozen agent sessions and other gates, at load averages of 20 to 40,
 * and a fixed sleep or a poll capped at a second or two failed whichever test drew the slow moment that day. The ceiling
 * is long because it costs nothing when the outcome comes: the wait ends as soon as it holds. It stays under the
 * suite's default per-test limit (test/preload.ts), so a wait that runs out is reported as its assertion, not a timeout.
 */
export const WAIT_MS = 15_000;

export async function waitFor<T>(probe: () => T | Promise<T>, options: { ms?: number; everyMs?: number } = {}): Promise<T> {
  const deadline = Date.now() + (options.ms ?? WAIT_MS);
  for (;;) {
    const value = await probe();
    if (value || Date.now() >= deadline) return value;
    await Bun.sleep(options.everyMs ?? 20);
  }
}
