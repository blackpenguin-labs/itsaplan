import { spawn, spawnSync } from 'node:child_process';
import { presetOf, type RunnerConfig } from './config';
import { tail } from './cut';
import { presetArgv, presetPrompt, usableSession, type Preset } from './presets';
import { resolveCommand } from './windows';
import {
  CATALOG_LIMIT,
  validReceipt,
  type Receipt,
  type Selection,
  type Catalog,
} from '@repo/agent-tools/chat-selection';
import type { Readable } from 'node:stream';

// Runs one task: the command the preset builds, or the operator's own in a shell, with the
// task on stdin and its context in the environment. Everything the agent needs beyond the
// task — the issue, its comments, its fields — it reads itself through the API or MCP with
// the key handed to it here.

// A queued run and a chat message differ only in these.
export interface Task {
  prompt: string;
  // A preset with no flag for it puts this in front of the prompt; the operator's own
  // command reads it from the environment.
  systemPrompt: string;
  env: Record<string, string>;
  // The coding agent session to resume, for a preset that keeps them.
  sessionId?: string | null;
  // A chat turn with a selection runs through the operator's selection wrapper.
  id?: number;
  selection?: Selection;
  catalog?: Catalog;
}

export const WRAPPER_AGENT = /^[a-zA-Z0-9._][a-zA-Z0-9._-]{0,63}$/;

export interface Outcome {
  status: 'success' | 'failed';
  error?: string;
}

// The longest error the server takes: a failure is reported as a RUN_ERROR event too.
const ERROR_LIMIT = 2000;

// How long the output of a command that was ended on Windows is still read after it exits.
const OUTPUT_GRACE_MS = 1000;

export function childEnv(
  config: RunnerConfig,
  env: Record<string, string>,
): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    ...config.env,
    ITSAPLAN_URL: config.url,
    ITSAPLAN_API_KEY: config.apiKey,
    ...env,
    ITSAPLAN_TIMEOUT_MS: String(config.timeoutMs),
  };
}

// The command gets its own process group (on Windows, its own hidden console), so the
// Ctrl-C that stops the runner does not reach it — the runner promises to finish what is
// in flight. The timeout and a stop then have to kill that group themselves, or a command
// that is a pipeline leaves its children behind. Windows cannot signal a group, so
// taskkill ends the process tree instead.
export function killGroup(pid: number): void {
  if (process.platform === 'win32') {
    // A bare name is looked up in the current directory first, and the agent can write there.
    const taskkill = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\taskkill.exe`;
    spawnSync(taskkill, ['/pid', String(pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

// A preset is spawned directly, with no shell in between: the session id and the
// operator's arguments reach the command as they are, with nothing to quote. The
// operator's own command goes through a shell, which is what it was written for.
function spawnArgs(
  config: RunnerConfig,
  preset: Preset | undefined,
  task: Task,
  env: Record<string, string>,
): [string, string[]] {
  if (!preset) return ['sh', ['-c', config.command ?? '']];
  return resolveCommand(
    preset.bin,
    presetArgv(preset, task.sessionId ?? null, task.systemPrompt, config.args, task.prompt),
    env,
  );
}

// A CLI that took the task as an argument would read it twice if it also arrived here.
function stdinText(preset: Preset | undefined, task: Task): string {
  if (!preset) return task.prompt;
  if (preset.promptVia === 'arg') return '';
  return presetPrompt(preset, task.systemPrompt, task.prompt, task.sessionId != null);
}

// `onData` is the only reader of stdout: the caller reads the answer and the transcript out
// of it as it arrives. `signal` ends the command the way the timeout does, for a run or a
// chat answer someone stopped.
export async function execute(
  config: RunnerConfig,
  task: Task,
  opts: {
    onData?: (chunk: string) => void;
    signal?: AbortSignal;
    // Called with the selection wrapper's receipt before the outcome is returned.
    applied?: (receipt: Receipt) => Promise<void>;
  } = {},
): Promise<Outcome> {
  const { selection, catalog } = task;
  const agent = catalog?.agent ?? '';
  if (selection && !WRAPPER_AGENT.test(agent)) {
    throw new Error('Invalid selection wrapper agent');
  }
  const preset = selection ? undefined : presetOf(config);
  task = { ...task, sessionId: usableSession(task.sessionId) };
  const env = childEnv(config, task.env);
  const [bin, args]: [string, string[]] = selection
    ? [
        'python3',
        [
          '-I',
          config.selectionWrapper ?? '',
          ...(selection.version === 2 ? ['--chat-selection-v2', agent] : ['--chat-selection-v1']),
        ],
      ]
    : spawnArgs(config, preset, task, env);
  // On Windows `detached` would drop the hidden console that windowsHide gives the
  // command, and every console program it starts would open a window.
  const child = spawn(bin, args, {
    cwd: config.cwd,
    stdio: selection ? ['pipe', 'pipe', 'pipe', 'pipe'] : 'pipe',
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
  });

  // Windows frees the pid when the command exits, and taskkill would then reach whatever
  // process got it next. taskkill also finds a tree through the parents that still run, so
  // a process that outlived its parent is out of its reach and can hold stdout open for as
  // long as it runs. After a timeout or a stop on Windows, the runner therefore stops
  // reading the output shortly after the command exits.
  // Only the wrapper owns fd 3. Neither the prompt nor the CLI's stdout is an acknowledgement.
  let receipt = '';
  if (selection) {
    const fd3 = child.stdio[3] as Readable;
    // A detached descendant can keep fd 3 open. Drain bytes already in the pipe on exit.
    child.once('exit', () => setImmediate(() => fd3.destroy()));
    fd3.setEncoding('utf8');
    fd3
      .on('data', (chunk: string) => {
        if (receipt.length <= CATALOG_LIMIT) receipt += chunk.slice(0, CATALOG_LIMIT + 1);
      })
      .on('error', () => {
        receipt = 'invalid';
      });
  }

  const stopReading = () => {
    setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, OUTPUT_GRACE_MS).unref();
  };
  const kill = () => {
    if (child.pid === undefined) return;
    if (process.platform !== 'win32') {
      killGroup(child.pid);
    } else if (child.exitCode === null && child.signalCode === null) {
      killGroup(child.pid);
      child.once('exit', stopReading);
    } else {
      stopReading();
    }
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, config.timeoutMs);
  opts.signal?.addEventListener('abort', kill, { once: true });

  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => opts.onData?.(chunk));
  // Cut as it arrives, so a command that writes to stderr for half an hour does not buffer
  // all of it. The end is kept: it says why the command stopped.
  child.stderr.on('data', (chunk: string) => {
    stderr = tail(stderr + chunk, ERROR_LIMIT);
  });
  // A command that ignores stdin closes the pipe before the prompt is written, which is an
  // EPIPE the runner has no reason to fail on.
  child.stdin.on('error', () => {});
  child.stdin.end(stdinText(preset, task));

  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
  });

  let code: number | null;
  let signal: string | null;
  try {
    ({ code, signal } = await exited);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', kill);
  }

  if (selection && receipt && receipt.length <= CATALOG_LIMIT) {
    let applied: unknown;
    try {
      applied = JSON.parse(receipt);
    } catch {
      throw new Error('Invalid selection receipt');
    }
    if (!validReceipt(applied, task.id ?? NaN, selection, catalog?.default)) {
      throw new Error('Invalid selection receipt');
    }
    if (!opts.applied) throw new Error('Selection receipt has no reporter');
    await opts.applied(applied);
  } else if (selection && code === 0) {
    throw new Error('Missing selection receipt');
  }

  if (code === 0) return { status: 'success' };
  // The timeout says more about the failure than whatever the command printed.
  if (timedOut) return { status: 'failed', error: `Timed out after ${config.timeoutMs}ms` };
  return {
    status: 'failed',
    error:
      stderr.trim() || (signal ? `Command killed by ${signal}` : `Command exited with ${code}`),
  };
}
