import { expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Runs the CLI itself, so what it does with a failed chat claim is covered and not only
// what `drain` does.
it('claims chat again after a 404 and answers the next message', async () => {
  let claims = 0;
  let answered!: (result: unknown) => void;
  const result = new Promise((resolve) => (answered = resolve));
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/agent-runs/claim') return Response.json({ run: null });
      if (pathname === '/agent-chats/claim') {
        claims++;
        if (claims === 1) return new Response('Not found', { status: 404 });
        if (claims > 2) {
          await Bun.sleep(1000);
          return Response.json({ message: null });
        }
        return Response.json({
          message: { id: 7, threadId: 't', prompt: 'Hi', systemPrompt: '', sessionId: null },
        });
      }
      if (pathname === '/agent-chats/7/result') answered(await request.json());
      return Response.json({ canceled: false });
    },
  });
  const dir = await mkdtemp(join(tmpdir(), 'itsaplan-cli-'));
  const config = join(dir, 'runner.json');
  await writeFile(
    config,
    JSON.stringify({ url: `http://localhost:${server.port}`, apiKey: 'test', command: 'echo ok' }),
  );
  // Only PATH: ITSAPLAN_* variables of the surrounding shell would override the file.
  const runner = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'cli.ts'), config], {
    env: { PATH: process.env.PATH },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  try {
    expect(await result).toMatchObject({ status: 'success' });
  } finally {
    runner.kill('SIGKILL');
    await runner.exited;
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
