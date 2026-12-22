'use client';

import { AgentChatPanel } from '@/components/common/agent-chat/AgentChatPanel';
import AgentIcon from '@/components/common/agent-chat/AgentIcon';
import { ChatSelection } from '@/components/common/agent-chat/ChatSelection';
import { useChatSelection } from '@/components/common/agent-chat/useChatSelection';
import { useAgentChat } from '@/hooks/useAgentChat';
import type { AiAgent } from '@/lib/api/endpoints/agents';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';

export function TeamAiAgentTestChat({ agent, empty }: { agent: AiAgent; empty: ReactNode }) {
  const t = useTranslations('teams.agents');
  const projectKey = agent.projects[0]?.ref;
  const chat = useAgentChat(projectKey, agent.id, agent.kind === 'external');
  const choice = useChatSelection(agent);
  if (!projectKey && chat.messages.length === 0 && chat.pending.length === 0) return empty;

  return (
    <AgentChatPanel
      agent={agent}
      projectKey={projectKey}
      messages={chat.messages}
      status={chat.status}
      activeTool={chat.activeTool}
      pending={chat.pending}
      composerDisabledReason={projectKey ? undefined : t('chatNeedsProject')}
      composerStart={
        projectKey &&
        choice.options && (
          <>
            <span
              className="flex h-6 max-w-36 items-center gap-1 px-1 text-muted-foreground"
              title={agent.name}
            >
              <AgentIcon image={agent.image} className="size-3.5 shrink-0" />
              <span dir="auto" className="truncate @max-sm:sr-only">
                {agent.name}
              </span>
            </span>
            <ChatSelection {...choice} />
          </>
        )
      }
      onSend={(text) => chat.send(text, choice.forMessage(text))}
      onStop={chat.stop}
      onRemovePending={chat.removePending}
      onReset={chat.newChat}
    />
  );
}
