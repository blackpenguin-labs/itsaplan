import { useTranslations } from 'next-intl';
import { useTeamRoleOptionsQuery } from '@/services/roles.service';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useAgentSection } from '../../context/agentSection';

// Radix Select forbids an empty-string item value, so no chosen role uses this sentinel.
const DEFAULT_ROLE = 'default';

// Whether the agent joins each new project of the team, and on which role. A null `roleId`
// is the default role.
export function AgentNewProjectsField({
  disabled,
  joins,
  onJoinsChange,
  roleId,
  onRoleIdChange,
}: {
  disabled: boolean;
  joins: boolean;
  onJoinsChange: (on: boolean) => void;
  roleId: number | null;
  onRoleIdChange: (roleId: number | null) => void;
}) {
  const t = useTranslations('teams.agents');
  const { teamId } = useAgentSection();
  const roles = useTeamRoleOptionsQuery(joins ? teamId : null).data;

  return (
    <div className="space-y-3 border-b border-border/60 pb-4">
      <label className="flex cursor-pointer items-center gap-2">
        <Checkbox
          checked={joins}
          disabled={disabled}
          onCheckedChange={(v) => onJoinsChange(v === true)}
        />
        <span>
          <span className="text-sm">{t('joinNewProjects')}</span>
          <span className="block text-xs text-muted-foreground">{t('joinNewProjectsHint')}</span>
        </span>
      </label>
      {joins && roles && (
        <div className="space-y-1.5 ps-6">
          <label htmlFor="agent-new-projects-role" className="text-sm font-medium">
            {t('newProjectsRole')}
          </label>
          <Select
            disabled={disabled}
            value={roleId === null ? DEFAULT_ROLE : String(roleId)}
            onValueChange={(value) => {
              // In a form Radix reports '' when no item matches the value.
              if (value) onRoleIdChange(value === DEFAULT_ROLE ? null : Number(value));
            }}
          >
            <SelectTrigger id="agent-new-projects-role" className="w-full sm:w-64">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT_ROLE}>{t('newProjectsRoleDefault')}</SelectItem>
              {roles.map((role) => (
                <SelectItem key={role.id} value={String(role.id)}>
                  {role.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {roleId !== null && (
            <p className="text-xs text-muted-foreground">{t('newProjectsRoleHint')}</p>
          )}
        </div>
      )}
    </div>
  );
}
