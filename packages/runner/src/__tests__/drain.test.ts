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
});
