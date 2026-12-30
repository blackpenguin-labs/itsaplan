'use client';

import { TeamAiAgentSheetBody } from './TeamAiAgentSheetBody';
import type { AiAgent } from '@/lib/api/endpoints/agents';
import { SHEET_CLASS } from '@/components/common/overlay/SheetBar';
import { cn } from '@/lib/utils';
import { Sheet, SheetContent } from '@/components/ui/sheet';

// Full-width sheet for one agent. Opened for create (agent null) or to edit an
// existing one. Create and edit share the same form (AgentSheetForm): on create the
// sheet stays open and switches to editing the new agent.
export function TeamAiAgentSheet({
  open,
  agent,
  onClose,
}: {
  open: boolean;
  agent: AiAgent | null;
  onClose: () => void;
}) {
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      {/* duration-0 cancels the slide-in/out animation from SheetContent so the
          full-screen editor appears at once instead of sliding in from the right. */}
      <SheetContent
        side="right"
        className={cn(
          SHEET_CLASS,
          'w-full duration-0 data-[state=closed]:duration-0 data-[state=open]:duration-0 sm:max-w-none',
        )}
        // Escape in the test chat while it replies stops the reply, not the sheet.
        onEscapeKeyDown={(event) => {
          if ((event.target as HTMLElement | null)?.closest('[data-chat-replying]'))
            event.preventDefault();
        }}
      >
        {/* Key by agent (or 'new' for create) so switching gives a fresh form and chat
            session; create keeps the 'new' key while it becomes edit, so no remount. */}
        {open && <TeamAiAgentSheetBody key={agent?.id ?? 'new'} initialAgent={agent} />}
      </SheetContent>
    </Sheet>
  );
}
