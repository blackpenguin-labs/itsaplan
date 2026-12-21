import { spawn } from 'node:child_process';
import { CATALOG_LIMIT, validCatalog, type Catalog } from '@repo/agent-tools/chat-selection';
import type { RunnerConfig } from './config';
import { childEnv, killGroup, WRAPPER_AGENT } from './execute';

export async function readCatalog(
  config: RunnerConfig,
  agent: string,
): Promise<Catalog | undefined> {
  if (!config.selectionWrapper || !WRAPPER_AGENT.test(agent)) return;
  try {
    const child = spawn('python3', ['-I', config.selectionWrapper, '--chat-catalog', agent], {
      cwd: config.cwd,
      env: childEnv(config, { ITSAPLAN_TRIGGER: 'chat' }),
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const output = await new Promise<Buffer | undefined>((resolve) => {
      let size = 0;
      const chunks: Buffer[] = [];
      const fail = () => {
        if (child.pid && child.exitCode === null && child.signalCode === null) killGroup(child.pid);
        child.stdout.destroy();
        clearTimeout(timer);
        resolve(undefined);
      };
      const timer = setTimeout(fail, 10_000);
      child.on('error', fail);
      child.stdout.on('error', fail);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > CATALOG_LIMIT) fail();
        else chunks.push(chunk);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? Buffer.concat(chunks) : undefined);
      });
    });
    if (!output) return;
    const line = new TextDecoder('utf-8', { fatal: true }).decode(output).replace(/\r?\n$/, '');
    if (/[\r\n]/.test(line)) return;
    const catalog: unknown = JSON.parse(line);
    if (validCatalog(catalog, agent)) return catalog;
  } catch {
    // A wrapper without a usable catalog can still answer plain chat.
  }
}
