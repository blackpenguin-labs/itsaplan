'use client';

import { useId } from 'react';
import { Check, ChevronDown, CircleAlert } from 'lucide-react';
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
}: ReturnType<typeof useChatSelection> & { compact: boolean }) {
  const t = useTranslations('aiChat.selection');
  const errorId = useId();
  if (!options) return null;

  const exact = selection?.mode === 'exact' ? selection : undefined;
  const model = options.find((option) => option.id === exact?.model);
  const effort = exact && t('level', { level: exact.effort });
  const base = { version: 1, agent: username } as const;
  const modelItems = [
    { label: t('noPreference'), choice: undefined },
    { label: t('agentDefault'), choice: { ...base, mode: 'reset' } as const },
    ...options.map(({ id, label, efforts }) => ({
      label,
      choice: {
        ...base,
        mode: 'exact' as const,
        model: id,
        effort: efforts.includes('high') ? 'high' : efforts[0],
      },
    })),
  ];
  let label = t('model');
  if (invalid) label = t('invalid');
  else if (selection?.mode === 'reset') label = t('agentDefault');
  else if (model && effort) label = t('exact', { model: model.label, effort });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <InputGroupButton
          type="button"
          variant="ghost"
          size="xs"
          className={cn(
            'max-w-44 shrink rounded-md text-muted-foreground hover:text-foreground',
            !effort && 'min-w-0',
            compact && '@max-sm:has-[>svg]:px-1',
            compact && model && effort && '@max-sm:min-w-min @max-sm:flex-1',
            invalid && 'text-destructive hover:text-destructive',
          )}
          title={invalid ? t('invalidHint') : label}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
        >
          {invalid && <CircleAlert aria-hidden="true" className="shrink-0" />}
          {model && effort ? (
            <span
              className={cn(
                'grid grid-cols-[minmax(0,1fr)_auto] text-start',
                compact && '@max-sm:grid-cols-[minmax(6ch,1fr)_auto]',
              )}
            >
              <span className="truncate" dir="ltr">
                {model.label}
              </span>
              <span className="shrink-0 whitespace-pre">
                {' · '}
                {effort}
              </span>
            </span>
          ) : (
            <span className="truncate">{label}</span>
          )}
          <ChevronDown className="shrink-0 opacity-60" />
        </InputGroupButton>
      </DropdownMenuTrigger>
      {invalid && (
        <span id={errorId} role="alert" className="sr-only">
          {t('invalidHint')}
        </span>
      )}
      <DropdownMenuContent align="start" className="w-64">
        {invalid && (
          <DropdownMenuLabel className="text-destructive">{t('invalidHint')}</DropdownMenuLabel>
        )}
        <DropdownMenuGroup aria-label={t('model')}>
          <DropdownMenuLabel>{t('model')}</DropdownMenuLabel>
          {modelItems.map(({ label, choice }) => {
            const id = choice?.mode === 'exact' ? choice.model : choice?.mode;
            const checked = !invalid && id === (exact?.model ?? selection?.mode);
            return (
              <DropdownMenuItem
                key={id ?? 'none'}
                role="menuitemradio"
                aria-checked={checked}
                onSelect={() => {
                  if (!checked) change(choice);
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
        {model && exact && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-label={t('effort')}>
              <DropdownMenuLabel>{t('effort')}</DropdownMenuLabel>
              {model.efforts.map((level) => (
                <DropdownMenuItem
                  key={level}
                  role="menuitemradio"
                  aria-checked={level === exact.effort}
                  onSelect={() => change({ ...exact, effort: level })}
                >
                  <span className="flex-1">{t('level', { level })}</span>
                  {level === exact.effort && <Check />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
