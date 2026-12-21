'use client';

import { ChevronDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ChatAgent } from '@/lib/api/endpoints/agents';
import { cn } from '@/lib/utils';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { InputGroupButton } from '@/components/ui/input-group';
import AgentIcon from '@/components/common/agent-chat/AgentIcon';
import { AiChatAgentMenu } from '../shared/AiChatAgentMenu';

// The agent of the session, next to its composer. It takes no selection while a reply
// is running: that answer belongs to the agent that is producing it.
export function ChatPanelAgentSwitcher({
  agents,
  selected,
  providerLabel,
  disabled,
  onSelect,
  compact,
}: {
  agents: ChatAgent[];
  selected: ChatAgent;
  providerLabel: (key: string) => string;
  disabled: boolean;
  onSelect: (agentId: number) => void;
  compact: boolean;
}) {
  const t = useTranslations('aiChat');

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <InputGroupButton
          type="button"
          variant="ghost"
          size="xs"
          className={cn(
            'max-w-44 min-w-24 shrink rounded-md text-muted-foreground hover:text-foreground',
            compact && '@max-sm:min-w-0 @max-sm:shrink-0 @max-sm:has-[>svg]:px-1',
          )}
          aria-label={compact ? selected.name : undefined}
          title={compact ? selected.name : t('agents')}
        >
          <AgentIcon image={selected.image} className="size-3.5 shrink-0" />
          <span className={cn('truncate', compact && '@max-sm:hidden')}>{selected.name}</span>
          <ChevronDown className="shrink-0 opacity-60" />
        </InputGroupButton>
      </DropdownMenuTrigger>
      <AiChatAgentMenu
        agents={agents}
        selectedId={selected.id}
        providerLabel={providerLabel}
        onSelect={onSelect}
      />
    </DropdownMenu>
  );
}
