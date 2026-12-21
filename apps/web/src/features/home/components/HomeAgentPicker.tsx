import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { HomeChatAgent } from '@/lib/api/endpoints/agents';
import type { AgentCreateTeam } from '@/hooks/useAgentCreateTeams';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import TeamPickMenu from '@/components/common/TeamPickMenu';
import AgentMark from '@/components/common/agent-chat/AgentMark';
import HomeAgentMenu from './HomeAgentMenu';

// The agent the question goes to. Its menu also creates an agent: in the one team the user
// may create one in, or in the team they pick next.
export default function HomeAgentPicker({
  agents,
  selected,
  teams,
  onSelect,
  onCreateAgent,
}: {
  agents: HomeChatAgent[];
  selected: HomeChatAgent;
  teams: AgentCreateTeam[];
  onSelect: (agentId: number) => void;
  onCreateAgent: ((teamId: number) => void) | null;
}) {
  const t = useTranslations('home.ask');
  const tChat = useTranslations('aiChat');
  const [open, setOpen] = useState(false);
  const [pickingTeam, setPickingTeam] = useState(false);
  const close = () => {
    setOpen(false);
    setPickingTeam(false);
  };
  const create = (teamId: number) => {
    close();
    onCreateAgent?.(teamId);
  };

  return (
    <Popover open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          aria-label={`${t('agent')}: ${selected.name}`}
          className={cn(
            'h-8 max-w-[min(100%,20rem)] min-w-0 shrink gap-2 rounded-lg bg-muted ps-1 pe-2 hover:bg-accent',
            selected.chatSelection &&
              'max-w-max min-w-18 flex-1 @max-sm:gap-1 @max-sm:has-[>svg]:px-1 @sm:min-w-32',
          )}
        >
          <AgentMark name={selected.name} image={selected.image} strong />
          <span dir="auto" className="truncate">
            {selected.name}
          </span>
          <span
            dir="auto"
            className={cn(
              'truncate font-normal text-muted-foreground',
              selected.chatSelection && '@max-sm:hidden',
            )}
          >
            {selected.teamName}
          </span>
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-70 p-0">
        {pickingTeam ? (
          <TeamPickMenu teams={teams} heading={tChat('createIn')} onPick={create} />
        ) : (
          <HomeAgentMenu
            agents={agents}
            selectedId={selected.id}
            onSelect={(agentId) => {
              onSelect(agentId);
              close();
            }}
            onCreate={
              onCreateAgent
                ? () => (teams.length === 1 ? create(teams[0].id) : setPickingTeam(true))
                : null
            }
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
