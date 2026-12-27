import { Box } from 'lucide-react';
import type { TeamProjectOption } from '@/lib/api/endpoints/teams';
import type { AgentFormValue } from '../../utils/agentForm';
import { AgentEmptyNotice } from './AgentEmptyNotice';
import { AgentNewProjectsField } from './AgentNewProjectsField';
import { TeamFormSection } from '../TeamFormSection';
import { AgentPickList } from './AgentPickList';
import { useTranslations } from 'next-intl';

// The projects of the team the agent works in. Membership is what lets its key reach a
// project, so this is where an operator attaches and detaches one; an agent with none
// authenticates and reaches nothing.
export default function AgentProjectsSection({
  open,
  onOpenChange,
  value,
  onChange,
  projects,
  newProjectsReady,
  joinsNewProjects,
  onJoinsNewProjectsChange,
  newProjectsRoleId,
  onNewProjectsRoleIdChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: AgentFormValue;
  onChange: (patch: Partial<AgentFormValue>) => void;
  projects: TeamProjectOption[];
  // False until the team's defaults load.
  newProjectsReady: boolean;
  joinsNewProjects: boolean;
  // Undefined for a member who cannot change the team's defaults; the field is hidden.
  onJoinsNewProjectsChange?: (on: boolean) => void;
  newProjectsRoleId: number | null;
  onNewProjectsRoleIdChange: (roleId: number | null) => void;
}) {
  const t = useTranslations('teams.agents');

  function toggle(ids: number[], on: boolean) {
    onChange({
      projectIds: on
        ? [...new Set([...value.projectIds, ...ids])]
        : value.projectIds.filter((x) => !ids.includes(x)),
    });
  }

  return (
    <TeamFormSection
      open={open}
      onOpenChange={onOpenChange}
      icon={Box}
      title={t('projects')}
      hint={t('projectsHint')}
      headerRight={
        projects.length > 0 ? `${value.projectIds.length} / ${projects.length}` : undefined
      }
    >
      {onJoinsNewProjectsChange && (
        <AgentNewProjectsField
          disabled={!newProjectsReady}
          joins={joinsNewProjects}
          onJoinsChange={onJoinsNewProjectsChange}
          roleId={newProjectsRoleId}
          onRoleIdChange={onNewProjectsRoleIdChange}
        />
      )}
      {projects.length === 0 ? (
        <AgentEmptyNotice icon={Box} title={t('noProjects')} hint={t('noProjectsHint')} />
      ) : (
        <AgentPickList
          items={projects.map((project) => ({
            id: project.id,
            name: project.name,
            note: project.key,
          }))}
          selected={value.projectIds}
          onToggle={toggle}
          heading={t('worksIn')}
          chooseLabel={t('chooseProjects')}
          noneText={t('noProjectsOn')}
          searchPlaceholder={t('searchProjects')}
          removeLabel={(name) => t('removeFromProject', { project: name })}
        />
      )}
    </TeamFormSection>
  );
}
