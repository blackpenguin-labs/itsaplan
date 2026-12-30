'use client';

import { useState } from 'react';
import { MessageSquare } from 'lucide-react';
import type { AiAgent } from '@/lib/api/endpoints/agents';
import { useAiAgentsQuery } from '@/services/aiAgents.service';
import SheetBar from '@/components/common/overlay/SheetBar';
import { useAgentCan, useAgentSection } from '../../context/agentSection';
import { TeamAiAgentTestChat } from './TeamAiAgentTestChat';
import { AgentSheetForm } from './AgentSheetForm';
import { useTranslations } from 'next-intl';

export function TeamAiAgentSheetBody({ initialAgent }: { initialAgent: AiAgent | null }) {
  const t = useTranslations('teams.agents');
  const can = useAgentCan();
  const { teamId } = useAgentSection();
  // The agent just created in this sheet, if any. Once set, the form switches from
  // create to edit for it without remounting.
  const [createdAgent, setCreatedAgent] = useState<AiAgent | null>(null);
  const agents = useAiAgentsQuery(teamId).data ?? [];
  const selected = initialAgent ?? createdAgent;
  const agent = agents.find((a) => a.id === selected?.id) ?? selected;
  let title = t('newAgent');
  if (agent) title = t(can('edit') && agent.canManage ? 'edit' : 'testChat');
  const emptyChat = (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <MessageSquare className="size-5 text-muted-foreground" />
      <p className="text-sm font-medium">{t('testChat')}</p>
      <p className="max-w-xs text-xs text-muted-foreground">
        {agent ? t('chatNeedsProject') : t('chatNeedsAgent')}
      </p>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SheetBar title={title}>
        {agent && (
          <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
            {t(`kindLabel.${agent.kind}`)}
          </span>
        )}
      </SheetBar>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 basis-0 flex-col border-e border-border/60">
          <AgentSheetForm agent={agent} expanded onCreated={setCreatedAgent} />
        </div>

        <div className="flex min-h-0 min-w-0 flex-1 basis-0 flex-col">
          {agent ? (
            <TeamAiAgentTestChat key={agent.id} agent={agent} empty={emptyChat} />
          ) : (
            emptyChat
          )}
        </div>
      </div>
    </div>
  );
}
