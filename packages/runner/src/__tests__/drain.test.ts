import { describe, expect, test } from 'bun:test';
import { RequestError } from '../client';
import { drain } from '../drain';

describe('drain', () => {
  test('keeps claiming after a 404 and handles the next item', async () => {
    const state = { stopping: false };
    const logs: string[] = [];
    const handled: string[] = [];
    const answers: Array<() => string> = [
      () => {
        throw new RequestError(404, 'not found');
      },
      () => 'hello',
    ];
    let calls = 0;

    await drain<string>(
      state,
      (message) => logs.push(message),
      1,
      async () => answers[calls++]?.() ?? null,
      async (item) => {
        handled.push(item);
        state.stopping = true;
      },
      () => Promise.resolve(true),
      1,
    );

    expect(handled).toEqual(['hello']);
    expect(calls).toBe(2);
    expect(logs).toHaveLength(1);
  });

  test('logs a repeated claim error once in a while and again after a success', async () => {
    const state = { stopping: false };
    const logs: string[] = [];
    let calls = 0;

    await drain<string>(
      state,
      (message) => logs.push(message),
      1,
      async () => {
        calls++;
        if (calls === 123) return null;
        if (calls === 124) state.stopping = true;
        throw new RequestError(404, 'not found');
      },
      async () => {},
      () => Promise.resolve(true),
      0,
    );

    expect(logs).toEqual([
      'claim failed: Error: not found',
      'claim failed: Error: not found (repeated 120 times)',
      'claim failed: Error: not found',
    ]);
  });
});
