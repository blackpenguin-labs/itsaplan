import type { TeamProjectDefaults } from '@/lib/api/endpoints/teams';

// The role chosen for the agent in new projects, or null for the default role.
export function agentDefaultRole(defaults: TeamProjectDefaults, agentId: number): number | null {
  return defaults.defaultAgentRoles.find((one) => one.agentId === agentId)?.roleId ?? null;
}
