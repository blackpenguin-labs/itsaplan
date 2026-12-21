'use client';

import { useSyncExternalStore } from 'react';
import type { ChatAgent } from '@/lib/api/endpoints/agents';
import { optionsFor, validSelection, type Selection } from '@/utils/chatSelection';

const changed = 'chat-selection-changed';
const memory = new Map<string, string | null>();

function subscribe(update: () => void) {
  window.addEventListener('storage', update);
  window.addEventListener(changed, update);
  return () => {
    window.removeEventListener('storage', update);
    window.removeEventListener(changed, update);
  };
}

function read(key: string) {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function restore(raw: string | null, agent: ChatAgent | null) {
  if (raw === null || !agent) return;
  try {
    const saved: unknown = JSON.parse(raw);
    if (validSelection(saved, agent)) return saved;
  } catch {
    // Invalid storage has the same hint as a removed option.
  }
}

export function useChatSelection(agent: ChatAgent | null) {
  const options = optionsFor(agent);
  const key = options && agent ? 'chatSelection:' + JSON.stringify([agent.teamId, agent.id]) : null;
  const raw = useSyncExternalStore(
    subscribe,
    () => key && read(key),
    () => null,
  );
  const selection = restore(raw, agent);
  const invalid = raw !== null && !selection;

  function change(choice?: Selection) {
    if (!key) return;
    try {
      if (choice) window.localStorage.setItem(key, JSON.stringify(choice));
      else window.localStorage.removeItem(key);
      memory.delete(key);
    } catch {
      memory.set(key, choice ? JSON.stringify(choice) : null);
    }
    window.dispatchEvent(new Event(changed));
  }

  function forMessage(text: string) {
    const commands = text.match(
      /^(?:\/(?:projekt|hilfe|modell|effort|standard)\b[^\n]*(?:\n|$))+/i,
    )?.[0];
    if (commands && /^\/(?:modell|effort|standard)\b/im.test(commands)) change();
    return commands ? undefined : selection;
  }

  return { options, selection, invalid, change, forMessage, username: agent?.username };
}
