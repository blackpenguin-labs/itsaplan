'use client';

import { useEffect, useState } from 'react';
import type { ChatAgent } from '@/lib/api/endpoints/agents';
import { optionsFor, validSelection, type Selection } from '@/utils/chatSelection';

function restore(key: string | null, agent: string): Selection | 'invalid' | undefined {
  if (!key || typeof window === 'undefined') return;
  let raw;
  try {
    raw = sessionStorage.getItem(key);
  } catch {
    return;
  }
  if (!raw) return;
  try {
    const saved: unknown = JSON.parse(raw);
    if (validSelection(saved, agent)) return saved;
  } catch {
    // A broken selection must not silently turn into a standard run.
  }
  return 'invalid';
}

// ChatPanelSession mounts a separate thread per session and remounts on agent change.
// The first POST gives a new chat its permanent key without changing the draft.
export function useChatSelection(agent: ChatAgent, project: string | null, thread: string | null) {
  const options = optionsFor(agent);
  const key =
    options && thread
      ? 'chatSelection:' + JSON.stringify([project, agent.teamId, agent.id, agent.username, thread])
      : null;
  const [choice, change] = useState(() => restore(key, agent.username));
  useEffect(() => {
    if (!key || choice === 'invalid') return;
    try {
      if (choice) sessionStorage.setItem(key, JSON.stringify(choice));
      else sessionStorage.removeItem(key);
    } catch {
      // As with the upstream chat, storage is optional.
    }
  }, [key, choice]);

  const invalid =
    !!options && (choice === 'invalid' || (!!choice && !validSelection(choice, agent.username)));
  const selection = options && !invalid && choice !== 'invalid' ? choice : undefined;
  return { options, selection, invalid, change, username: agent.username };
}

const control =
  'h-9 min-w-0 max-w-full cursor-pointer rounded-md border bg-background px-2 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring';

export function ChatSelection({
  options,
  selection,
  invalid,
  change,
  username,
}: ReturnType<typeof useChatSelection>) {
  if (!options) return null;
  const exact = selection?.mode === 'exact' ? selection : null;
  const model = options.find((m) => m.id === exact?.model);
  return (
    <>
      <select
        aria-label="Modell"
        className={control + ' w-44'}
        value={invalid ? 'invalid' : (exact?.model ?? selection?.mode ?? '')}
        onChange={(event) => {
          const id = event.target.value;
          if (!id) return change(undefined);
          const base = { version: 1, agent: username } as const;
          if (id === 'reset') return change({ ...base, mode: 'reset' });
          const next = options.find((m) => m.id === id);
          if (!next) return change('invalid');
          const effort = next.efforts.includes('high') ? 'high' : next.efforts[0];
          change({ ...base, mode: 'exact', model: id, effort });
        }}
      >
        {invalid && (
          <option value="invalid" disabled>
            Auswahl prüfen
          </option>
        )}
        <option value="">Ohne Vorgabe</option>
        <option value="reset">Agentenstandard</option>
        {options.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </select>
      <select
        aria-label="Effort"
        className={control + ' w-20 disabled:opacity-70'}
        disabled={!model}
        value={exact?.effort ?? ''}
        onChange={(event) => {
          if (exact) change({ ...exact, effort: event.target.value });
        }}
      >
        {!model && <option value="">Effort</option>}
        {model?.efforts.map((level) => (
          <option key={level}>{level}</option>
        ))}
      </select>
      {invalid && (
        <span role="alert" className="w-full text-xs text-destructive">
          Modell oder Effort nicht mehr verfügbar. Bitte neu auswählen.
        </span>
      )}
    </>
  );
}
