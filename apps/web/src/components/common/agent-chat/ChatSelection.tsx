'use client';

import { Check, ChevronDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { InputGroupButton } from '@/components/ui/input-group';
import { cn } from '@/lib/utils';
import type { useChatSelection } from './useChatSelection';

export function ChatSelection({
  options,
  selection,
  invalid,
  change,
  username,
  compact,
  home,
}: ReturnType<typeof useChatSelection> & { compact?: boolean; home?: boolean }) {
  const t = useTranslations('aiChat.selection');
  if (!options || !username) return null;

  const exact = selection?.mode === 'exact' ? selection : undefined;
  const current = exact ?? options.default;
  const model = options.models.find((option) => option.id === current.model);
  const effort = model && current.effort && t('level', { level: current.effort });
  const base = { version: 2, agent: username } as const;
  const label = model?.label ?? t('agentDefault');
  const title = effort ? t('exact', { model: label, effort }) : label;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <InputGroupButton
          className={cn(
            'max-w-44 min-w-min shrink rounded-md text-muted-foreground hover:text-foreground',
            compact && '@max-sm:flex-1 @max-sm:has-[>svg]:px-1',
            home && 'h-8 max-w-64 gap-2 rounded-lg bg-muted hover:bg-accent [&>svg]:size-4',
            home && exact && 'text-foreground',
          )}
          title={title}
        >
          <span className="grid grid-cols-[minmax(6ch,1fr)_auto] text-start">
            <span className="truncate" dir="auto">
              {label}
            </span>
            {effort && (
              <span className="shrink-0 whitespace-pre">
                {' · '}
                {effort}
              </span>
            )}
          </span>
          <ChevronDown className={home ? 'text-muted-foreground' : 'shrink-0 opacity-60'} />
        </InputGroupButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 max-w-[calc(100vw-1rem)]">
        {invalid && (
          <DropdownMenuLabel className="whitespace-normal text-muted-foreground">
            {t('invalidHint')}
          </DropdownMenuLabel>
        )}
        <DropdownMenuGroup aria-label={t('model')}>
          <DropdownMenuLabel>{t('model')}</DropdownMenuLabel>
          {options.models.map(({ id, label, efforts }) => {
            const checked = id === exact?.model;
            return (
              <DropdownMenuItem
                key={id}
                role="menuitemradio"
                aria-checked={checked}
                onSelect={() => {
                  const level =
                    current.effort && efforts.includes(current.effort)
                      ? current.effort
                      : (efforts.find((item) => item === 'high') ?? efforts[0]);
                  change({ ...base, mode: 'exact', model: id, effort: level });
                }}
              >
                <span className="min-w-0 flex-1 truncate" title={label}>
                  {label}
                </span>
                {checked && <Check />}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
        {model && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-label={t('effort')}>
              <DropdownMenuLabel>{t('effort')}</DropdownMenuLabel>
              {model.efforts.map((level) => (
                <DropdownMenuItem
                  key={level}
                  role="menuitemradio"
                  aria-checked={level === current.effort}
                  onSelect={() =>
                    change({ ...base, mode: 'exact', model: model.id, effort: level })
                  }
                >
                  <span className="flex-1">{t('level', { level })}</span>
                  {level === current.effort && <Check />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          role="menuitemradio"
          aria-checked={!exact}
          onSelect={() => change({ ...base, mode: 'reset' })}
        >
          <span className="flex-1">{t('agentDefault')}</span>
          {!exact && <Check />}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
