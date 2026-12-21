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
