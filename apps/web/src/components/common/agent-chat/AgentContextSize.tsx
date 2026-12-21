'use client';

import { useTranslations } from 'next-intl';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { compactTokens } from '@/utils/compactTokens';

// How large a conversation's context is after its last completed answer, which is what
// says how close it is to the agent's limit. Null where the agent reports no counts
// that can be read as a context size.
export function AgentContextSize({
  tokens,
  withUnit = false,
  compact = false,
}: {
  tokens: number | null;
  withUnit?: boolean;
  compact?: boolean;
}) {
  const t = useTranslations('common.agentChat');
  const tRuns = useTranslations('issue.agentRuns');
  const size = tokens === null ? '—' : compactTokens(tokens);
  const label = tokens !== null && withUnit ? tRuns('contextTokens', { size }) : size;
  const compactUnit = compact && tokens !== null && withUnit;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="text-xs whitespace-nowrap text-muted-foreground"
          dir={withUnit ? undefined : 'ltr'}
          title={compactUnit ? label : undefined}
        >
          {compactUnit ? (
            <>
              <span className="@max-sm:sr-only">{label}</span>
              <span className="hidden @max-sm:inline" aria-hidden="true" dir="ltr">
                {size}
              </span>
            </>
          ) : (
            label
          )}
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {tokens === null ? t('contextUnavailable') : t('contextSize', { count: tokens })}
      </TooltipContent>
    </Tooltip>
  );
}
