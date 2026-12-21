import { expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

it('matches the checked-in OpenAPI document', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'openapi-'));
  try {
    const output = join(directory, 'openapi.json');
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', 'scripts/export-openapi.ts', output],
      {
        cwd: fileURLToPath(new URL('../', import.meta.url)),
        stdout: 'ignore',
        stderr: 'pipe',
      },
    );
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(exitCode, stderr).toBe(0);

    const checkedIn = Bun.file(new URL('../openapi.json', import.meta.url));
    const matches =
      (await checkedIn.exists()) && (await checkedIn.text()) === (await Bun.file(output).text());
    expect(matches, 'Run bun --filter=api run openapi:export from the repository root').toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
