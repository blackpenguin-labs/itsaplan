import { setTimeout as sleep } from 'node:timers/promises';
import { RequestError } from './client';
import type { Log } from './tasks';

export const ERROR_BACKOFF_MS = 5_000;
// A claim that keeps failing the same way is logged once in this many attempts.
const REPEAT_LOG_EVERY = 120;

// Both feeds are drained the same way; they differ in what asking for work means — a poll
// for runs, a waiting claim for chat. `onEmpty` waits before asking again, and returns
// false to give the feed up entirely.
export async function drain<T>(
  state: { stopping: boolean },
  log: Log,
  concurrency: number,
  take: () => Promise<T | null>,
  run: (item: T) => Promise<void>,
  onEmpty: () => Promise<boolean>,
  backoffMs = ERROR_BACKOFF_MS,
): Promise<void> {
  const active = new Set<Promise<void>>();
  let done = false;
  let failure = '';
  let repeats = 0;
  while (!state.stopping && !done) {
    if (active.size >= concurrency) {
      await Promise.race(active);
      continue;
    }
    let item: T | null = null;
    try {
      item = await take();
      failure = '';
    } catch (err) {
      // A key the server refuses will be refused just as much on the next poll, so
      // stop instead of hiding it in a log line every few seconds.
      if (err instanceof RequestError && (err.status === 401 || err.status === 403)) throw err;
      const text = String(err);
      repeats = text === failure ? repeats + 1 : 0;
      failure = text;
      if (repeats % REPEAT_LOG_EVERY === 0) {
        log(`claim failed: ${text}${repeats ? ` (repeated ${repeats} times)` : ''}`);
      }
      // Backing off here and not in onEmpty: a claim that waits on the server returns
      // instantly when it fails, and retrying it at that rate would hammer both sides.
      await sleep(backoffMs);
      continue;
    }
    if (!item) {
      done = !(await onEmpty());
      continue;
    }
    const task = run(item).finally(() => active.delete(task));
    active.add(task);
  }
  await Promise.all(active);
}
