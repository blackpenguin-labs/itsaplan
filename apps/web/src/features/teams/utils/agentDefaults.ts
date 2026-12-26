import type { TeamProjectDefaults } from '@/lib/api/endpoints/teams';

// The role chosen for the agent in new projects, or null for the default role.
export function agentDefaultRole(defaults: TeamProjectDefaults, agentId: number): number | null {
  return defaults.defaultAgentRoles.find((one) => one.agentId === agentId)?.roleId ?? null;
}

// The team's defaults with one agent joining on `roleId` or not joining, the others unchanged.
export function withAgentDefault(
  defaults: TeamProjectDefaults,
  agentId: number,
  joins: boolean,
  roleId: number | null = null,
): TeamProjectDefaults {
  const ids = defaults.defaultAgentIds.filter((id) => id !== agentId);
  const roles = defaults.defaultAgentRoles.filter((one) => one.agentId !== agentId);
  return {
    defaultAgentIds: joins ? [...ids, agentId] : ids,
    defaultAgentRoles: joins && roleId !== null ? [...roles, { agentId, roleId }] : roles,
  };
}
