import { useContext, useEffect, useRef, useState } from 'react';
import type { AiAgent } from '@/lib/api/endpoints/agents';
import { ShellCtx } from '@/context/shellContext';
import {
  useCreateAiAgent,
  useUpdateAiAgent,
  useAgentToolsQuery,
} from '@/services/aiAgents.service';
import {
  useIntegrationCatalogQuery,
  useIntegrationModelsQuery,
  useIntegrationOptionsQuery,
} from '@/services/integrations.service';
import {
  useTeam,
  useTeamProjectDefaultsQuery,
  useTeamProjectOptionsQuery,
  useTeamQuery,
  useUpdateTeamProjectDefault,
} from '@/services/teams.service';
import {
  useSkillOptionsQuery,
  useAgentSkillsQuery,
  useSetAgentSkills,
} from '@/services/agentSkills.service';
import {
  useConfiguredToolOptionsQuery,
  useAgentToolLinksQuery,
  useSetAgentTools,
} from '@/services/customTools.service';
import { Button } from '@/components/ui/button';
import { useAgentCan, useAgentSection } from '../../context/agentSection';
import AgentAvatarField from './AgentAvatarField';
import { AgentSkillsPanel } from './AgentSkillsPanel';
import { AgentToolsPanel } from './AgentToolsPanel';
import TeamAiAgentFields, { AGENT_EXPANDED_WIDTH } from './TeamAiAgentFields';
import {
  initialAgentValue,
  isAgentFormValid,
  suggestUsername,
  toCreateInput,
  toUpdatePatch,
  type AgentFormValue,
} from '../../utils/agentForm';
import { agentDefaultRole } from '../../utils/agentDefaults';
import { useTranslations } from 'next-intl';

// The Edit tab of the agent sheet, used for both create and edit. With no agent it
// creates one; once created (onCreated lifts it to the sheet) the same form switches
// to editing that agent without remounting, so the entered values stay. The kind can
// be chosen on create but not changed after. A new external agent's key is revealed
// once in the API key section. An internal agent's skills are linked through a separate
// endpoint, right after the agent is created or saved.
export function AgentSheetForm({
  agent,
  expanded = false,
  onCreated,
}: {
  agent: AiAgent | null;
  // The full-width layout: one column of sections, with the footer sized to match.
  expanded?: boolean;
  onCreated: (agent: AiAgent) => void;
}) {
  const t = useTranslations('teams.agents');
  const tCommon = useTranslations('common');
  const [value, setValue] = useState<AgentFormValue>(() => initialAgentValue(agent ?? undefined));
  const isCreate = agent == null;
  // The sheet also opens for the test chat, to a viewer who may not change the agent.
  const can = useAgentCan();
  const canSave = isCreate || (can('edit') && agent.canManage);
  // The plaintext key issued in this sheet, by the create or by a regenerate. It is
  // shown once in the API key section and cannot be read back from the server.
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  // While creating, the username is derived from the name until the user edits it.
  // Clearing the username field resumes auto-generation.
  const [usernameEdited, setUsernameEdited] = useState(false);

  // Skills are a separate permission; when the user can't manage them, the Skills
  // section is hidden and its queries and save are skipped (the backend enforces it
  // too). Providers are their own resource — the model select just stays empty when
  // the user can't read them.
  const { teamId } = useAgentSection();
  const team = useTeamQuery(teamId).data;
  const canManageSkills = team?.permissions.agent_skills.edit ?? false;
  const canManageTools = team?.permissions.agent_tools.edit ?? false;

  const projectOptions = useTeamProjectOptionsQuery(teamId).data;
  const projects = projectOptions ?? [];
  const openProjectId = useContext(ShellCtx)?.project?.project.id;
  const teamRole = useTeam(teamId)?.role;
  const canEditDefaults = teamRole != null && teamRole !== 'member';
  const defaults = useTeamProjectDefaultsQuery(canEditDefaults ? teamId : null).data;
  const updateDefaults = useUpdateTeamProjectDefault(teamId);
  const toolsQuery = useAgentToolsQuery(teamId);
  const catalogQuery = useIntegrationCatalogQuery(teamId);
  const catalog = catalogQuery.data ?? [];
  const llmCredentials = useIntegrationOptionsQuery(teamId, 'llm').data ?? [];
  const selectedProvider =
    llmCredentials.find((c) => c.id === value.modelCredentialId)?.integrationKey ?? null;
  const providerModelsQuery = useIntegrationModelsQuery(
    teamId,
    value.kind === 'internal' ? selectedProvider : null,
  );
  const skillsLibraryQuery = useSkillOptionsQuery(
    value.kind === 'internal' && canManageSkills ? teamId : null,
  );
  const agentSkillsQuery = useAgentSkillsQuery(
    teamId,
    agent && agent.kind === 'internal' && canManageSkills ? agent.id : null,
  );
  const toolsLibraryQuery = useConfiguredToolOptionsQuery(canManageTools ? teamId : null);
  const agentToolsQuery = useAgentToolLinksQuery(teamId, agent && canManageTools ? agent.id : null);

  const createAgent = useCreateAiAgent(teamId);
  const updateAgent = useUpdateAiAgent(teamId);
  const setAgentSkills = useSetAgentSkills(teamId);
  const setAgentTools = useSetAgentTools(teamId);
  const saving =
    createAgent.isPending ||
    updateAgent.isPending ||
    setAgentSkills.isPending ||
    setAgentTools.isPending ||
    updateDefaults.isPending;

  // A new agent starts with every action granted. Seed the tool set once the action
  // catalog loads, only while creating and only if the user has not changed it yet.
  const toolsSeeded = useRef(false);
  useEffect(() => {
    const actions = toolsQuery.data;
    if (isCreate && !toolsSeeded.current && actions && actions.length > 0) {
      toolsSeeded.current = true;
      setValue((v) => ({ ...v, tools: actions.map((t) => t.key) }));
    }
  }, [isCreate, toolsQuery.data]);

  // It also starts in the project open behind the sheet, or in the only one of the team.
  const projectSeeded = useRef(false);
  useEffect(() => {
    if (!isCreate || projectSeeded.current || !projectOptions) return;
    projectSeeded.current = true;
    const only = projectOptions.length === 1 ? projectOptions[0] : undefined;
    const start = projectOptions.find((project) => project.id === openProjectId) ?? only;
    if (start) setValue((v) => ({ ...v, projectIds: [start.id] }));
  }, [isCreate, projectOptions, openProjectId]);

  // The agent's enabled skills, seeded from the server once loaded (edit mode only).
  const [skillIds, setSkillIds] = useState<number[] | null>(null);
  useEffect(() => {
    if (agentSkillsQuery.data && skillIds === null) {
      setSkillIds(agentSkillsQuery.data.map((s) => s.id));
    }
  }, [agentSkillsQuery.data, skillIds]);
  const selectedSkills = skillIds ?? [];

  // The agent's enabled custom tools, seeded from the server once loaded (edit only).
  const [toolIds, setToolIds] = useState<number[] | null>(null);
  useEffect(() => {
    if (agentToolsQuery.data && toolIds === null) {
      setToolIds(agentToolsQuery.data.map((t) => t.id));
    }
  }, [agentToolsQuery.data, toolIds]);
  const selectedTools = toolIds ?? [];

  // Whether the agent joins new projects and on which role (null is the default role). Only
  // the viewer's edits are state, so a save does not write back a value someone else changed.
  const [joinsEdit, setJoinsEdit] = useState<boolean>();
  const [roleEdit, setRoleEdit] = useState<number | null>();
  const savedJoins = agent != null && (defaults?.defaultAgentIds.includes(agent.id) ?? false);
  const savedRoleId = agent && defaults ? agentDefaultRole(defaults, agent.id) : null;
  const joinsNewProjects = joinsEdit ?? savedJoins;
  const newProjectsRoleId = roleEdit === undefined ? savedRoleId : roleEdit;

  async function saveJoinsNewProjects(agentId: number) {
    if (!defaults) return;
    const roleKept = !joinsNewProjects || newProjectsRoleId === savedRoleId;
    if (!roleKept || joinsNewProjects !== savedJoins) {
      await updateDefaults.mutateAsync({
        agentId,
        joins: joinsNewProjects,
        roleId: joinsNewProjects ? roleEdit : undefined,
      });
    }
    setJoinsEdit(undefined);
    setRoleEdit(undefined);
  }

  function merge(patch: Partial<AgentFormValue>) {
    setValue((prev) => {
      const next = { ...prev, ...patch };
      if (isCreate && 'name' in patch && !usernameEdited) {
        next.username = suggestUsername(next.name);
      }
      return next;
    });
    if ('username' in patch) setUsernameEdited((patch.username ?? '').trim() !== '');
  }

  function toggleSkill(ids: number[], on: boolean) {
    setSkillIds((prev) => {
      const base = prev ?? [];
      return on ? [...new Set([...base, ...ids])] : base.filter((x) => !ids.includes(x));
    });
  }

  function toggleTool(ids: number[], on: boolean) {
    setToolIds((prev) => {
      const base = prev ?? [];
      return on ? [...new Set([...base, ...ids])] : base.filter((x) => !ids.includes(x));
    });
  }

  async function submit() {
    if (!isAgentFormValid(value) || saving) return;
    if (isCreate) {
      const res = await createAgent.mutateAsync(toCreateInput(value));
      // The agent exists from here on: if a write below fails, its key is on screen and the
      // next submit edits it.
      setRevealedKey(res.apiKey);
      onCreated(res.agent);
      // Link the picked skills/tools against the freshly created agent id (the join
      // tables need an id, which only exists after the create returns).
      if (res.agent.kind === 'internal' && canManageSkills && skillIds && skillIds.length > 0) {
        await setAgentSkills.mutateAsync({ agentId: res.agent.id, skillIds });
      }
      if (canManageTools && toolIds && toolIds.length > 0) {
        await setAgentTools.mutateAsync({ agentId: res.agent.id, agentToolIds: toolIds });
      }
      await saveJoinsNewProjects(res.agent.id);
    } else {
      await updateAgent.mutateAsync({ id: agent.id, patch: toUpdatePatch(value) });
      if (agent.kind === 'internal' && canManageSkills && skillIds !== null) {
        await setAgentSkills.mutateAsync({ agentId: agent.id, skillIds });
      }
      if (canManageTools && toolIds !== null) {
        await setAgentTools.mutateAsync({ agentId: agent.id, agentToolIds: toolIds });
      }
      await saveJoinsNewProjects(agent.id);
    }
  }

  const skillsLibrary = skillsLibraryQuery.data ?? [];
  const showSkills = value.kind === 'internal' && canManageSkills;

  const skillsContent = showSkills ? (
    <AgentSkillsPanel teamId={teamId} selected={selectedSkills} onToggle={toggleSkill} />
  ) : null;

  const toolsLibrary = toolsLibraryQuery.data ?? [];
  const toolsContent = canManageTools ? (
    <AgentToolsPanel
      teamId={teamId}
      catalog={catalog}
      selected={selectedTools}
      onToggle={toggleTool}
    />
  ) : null;

  // "enabled / available" over each capability library, shown in the section header
  // and its nav entry. Nothing to count while the library is empty.
  const countBadge = (selected: number, total: number) =>
    total > 0 ? `${selected} / ${total}` : undefined;

  // In the sheet the form owns its scroll container: it holds the section nav, whose
  // scroll spy needs that root. The compact side panel stacks in a single column here.
  const contentWidth = expanded ? AGENT_EXPANDED_WIDTH : '';

  const fields = (
    <TeamAiAgentFields
      value={value}
      onChange={merge}
      projects={projects}
      tools={toolsQuery.data ?? []}
      toolsLoading={toolsQuery.isLoading}
      kindLocked={!isCreate}
      expanded={expanded}
      credentials={llmCredentials}
      catalog={catalog}
      models={providerModelsQuery.data ?? []}
      modelsLoading={providerModelsQuery.isLoading}
      agent={agent}
      avatar={agent && canSave ? <AgentAvatarField agent={agent} /> : null}
      skillsContent={skillsContent}
      skillsBadge={countBadge(selectedSkills.length, skillsLibrary.length)}
      toolsContent={toolsContent}
      toolsBadge={countBadge(selectedTools.length, toolsLibrary.length)}
      revealedKey={revealedKey}
      onRevealedKey={setRevealedKey}
      newProjectsReady={defaults !== undefined}
      joinsNewProjects={joinsNewProjects}
      onJoinsNewProjectsChange={canEditDefaults ? setJoinsEdit : undefined}
      newProjectsRoleId={newProjectsRoleId}
      onNewProjectsRoleIdChange={setRoleEdit}
    />
  );

  return (
    <form
      className="flex h-full min-h-0 flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        // The mutation cache toasts a failed write.
        if (canSave) void submit().catch(() => undefined);
      }}
    >
      {expanded ? (
        fields
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-5 pb-6 sm:px-6">
          <div className={`mx-auto w-full space-y-6 ${contentWidth}`}>{fields}</div>
        </div>
      )}
      {canSave && (
        <div className="border-t border-border/60 px-4 py-3 sm:px-6">
          <div className={`mx-auto flex w-full ${contentWidth} ${expanded ? 'justify-end' : ''}`}>
            <Button
              type="submit"
              className={expanded ? 'min-w-40' : 'w-full'}
              disabled={!isAgentFormValid(value) || saving}
            >
              {saving ? tCommon('saving') : isCreate ? t('create') : t('save')}
            </Button>
          </div>
        </div>
      )}
    </form>
  );
}
