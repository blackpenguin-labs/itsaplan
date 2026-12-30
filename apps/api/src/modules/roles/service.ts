import {
  db,
  team,
  teamRole,
  projectMember,
  aiAgent,
  teamInvite,
  scimGroupMapping,
  type DbExecutor,
} from '@repo/db';
import { and, asc, count, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { HttpError, iso } from '#shared/lib';
import { memberRoles } from '#shared/member-roles';
import {
  PERMISSION_ACTIONS,
  PERMISSION_RESOURCES,
  needsWorkItems,
  normalizePermissions,
  permissionGaps,
  type Permissions,
} from '#shared/permissions';

// Data access for roles: the permission matrices projects assign to their members.
// Owners bypass roles. A role belongs to a team, or to no team: a system role, which
// every team assigns and only god mode writes. A teamId of null addresses the system
// roles. The system role marked default is what a member joins on without a chosen one.

export interface RoleRow {
  id: number;
  name: string;
  isDefault: boolean;
  system: boolean;
  permissions: Permissions;
  createdAt: string;
}

function mapRole(row: typeof teamRole.$inferSelect): RoleRow {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.isDefault,
    system: row.teamId === null,
    permissions: normalizePermissions(row.permissions),
    createdAt: iso(row.createdAt),
  };
}

// The roles a team writes: its own, or with null the system roles.
function ownedBy(teamId: number | null) {
  return teamId === null ? isNull(teamRole.teamId) : eq(teamRole.teamId, teamId);
}

// The roles a team assigns: the system roles and its own.
function assignableBy(teamId: number | null) {
  return teamId === null
    ? isNull(teamRole.teamId)
    : or(isNull(teamRole.teamId), eq(teamRole.teamId, teamId));
}

// System roles first, then the team's, each oldest first.
const roleOrder = [asc(sql`${teamRole.teamId} IS NOT NULL`), asc(teamRole.id)];

export interface RolePage {
  items: RoleRow[];
  total: number;
}

// One page of the roles a team assigns, with how many match in all. The search
// matches the name.
export async function listRolesPage(
  teamId: number,
  options: { search?: string; limit: number; offset: number },
): Promise<RolePage> {
  const term = options.search?.trim();
  const where = and(assignableBy(teamId), term ? ilike(teamRole.name, `%${term}%`) : undefined);
  const [rows, counted] = await Promise.all([
    db
      .select()
      .from(teamRole)
      .where(where)
      .orderBy(...roleOrder)
      .limit(options.limit)
      .offset(options.offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(teamRole)
      .where(where),
  ]);
  return { items: rows.map(mapRole), total: counted[0]?.count ?? 0 };
}

// Every role a team assigns, or with null every system role. Read by the pickers that
// assign one, and by the clipboard export, which carries the matrices of all of them.
export async function listRoles(teamId: number | null): Promise<RoleRow[]> {
  const rows = await db
    .select()
    .from(teamRole)
    .where(assignableBy(teamId))
    .orderBy(...roleOrder);
  return rows.map(mapRole);
}

// A role the team writes. A system role is not one of them unless teamId is null.
export async function getRole(teamId: number | null, roleId: number): Promise<RoleRow | null> {
  const rows = await db
    .select()
    .from(teamRole)
    .where(and(ownedBy(teamId), eq(teamRole.id, roleId)));
  return rows[0] ? mapRole(rows[0]) : null;
}

// A role a member of the team's projects may be put on: the team's own or a system role.
export async function getAssignableRole(
  teamId: number,
  roleId: number,
  executor: DbExecutor = db,
): Promise<RoleRow | null> {
  const rows = await executor
    .select()
    .from(teamRole)
    .where(and(assignableBy(teamId), eq(teamRole.id, roleId)));
  return rows[0] ? mapRole(rows[0]) : null;
}

// Which of the roles the team assigns, each kept from deletion until the transaction ends.
export async function lockAssignableRoles(
  tx: DbExecutor,
  teamId: number,
  roleIds: number[],
): Promise<Set<number>> {
  const rows = await tx
    .select({ id: teamRole.id })
    .from(teamRole)
    .where(and(assignableBy(teamId), inArray(teamRole.id, roleIds)))
    .orderBy(asc(teamRole.id))
    .for('key share');
  return new Set(rows.map((row) => row.id));
}

// The role a member joins on when the caller picks none: the default system role.
export async function getDefaultRoleId(executor: DbExecutor = db): Promise<number | null> {
  const rows = await executor
    .select({ id: teamRole.id })
    .from(teamRole)
    .where(and(isNull(teamRole.teamId), eq(teamRole.isDefault, true)));
  return rows[0]?.id ?? null;
}

// The role a project member is put on: the one roleId names, or the default system role
// when it is null. Null when roleId names a role the team does not assign.
export async function getMemberRole(
  teamId: number,
  roleId: number | null | undefined,
): Promise<RoleRow | null> {
  const id = roleId ?? (await getDefaultRoleId());
  return id == null ? null : getAssignableRole(teamId, id);
}

function writablePermissions(input: unknown): Permissions {
  const permissions = normalizePermissions(input);
  const gaps = permissionGaps(permissions);
  if (gaps.length > 0) {
    throw new HttpError(
      400,
      'Granting an action requires every supported one before it in the order ' +
        `${PERMISSION_ACTIONS.join(', ')}, and ` +
        `${PERMISSION_RESOURCES.filter(needsWorkItems).join(', ')} require reading work_items. ` +
        `Fix: ${gaps.join(', ')}`,
    );
  }
  return permissions;
}

export async function createRole(
  teamId: number | null,
  input: { name: string; permissions: unknown },
): Promise<RoleRow> {
  const [row] = await db
    .insert(teamRole)
    .values({
      teamId,
      name: input.name,
      isDefault: false,
      permissions: writablePermissions(input.permissions),
    })
    .returning();
  return mapRole(row);
}

export async function updateRole(
  teamId: number | null,
  roleId: number,
  input: { name?: string; permissions?: unknown },
): Promise<RoleRow | null> {
  const set: { name?: string; permissions?: Permissions } = {};
  if (input.name !== undefined) set.name = input.name;
  if (input.permissions !== undefined) set.permissions = writablePermissions(input.permissions);
  if (Object.keys(set).length === 0) return getRole(teamId, roleId);
  const [row] = await db
    .update(teamRole)
    .set(set)
    .where(and(ownedBy(teamId), eq(teamRole.id, roleId)))
    .returning();
  return row ? mapRole(row) : null;
}

// Who currently works under a role: project members, AI agents, pending invites that
// would put their invitee on it, and the provisioned group mappings that grant it. A
// role with any of them cannot be deleted until the caller names the role to move
// them to.
export interface RoleUsage {
  members: number;
  agents: number;
  invites: number;
  groups: number;
}

export async function getRoleUsage(roleId: number, executor: DbExecutor = db): Promise<RoleUsage> {
  const [members, agents, invites, groups, beside] = await Promise.all([
    executor
      .select({ n: count() })
      .from(projectMember)
      // An agent's bot user holds a project_member row like a person does; it is
      // counted as an agent instead. Same agent test as listMembers.
      .leftJoin(aiAgent, eq(aiAgent.userId, projectMember.userId))
      .where(and(eq(projectMember.roleId, roleId), isNull(aiAgent.id))),
    executor
      .select({ n: count() })
      .from(projectMember)
      .innerJoin(aiAgent, eq(aiAgent.userId, projectMember.userId))
      .where(eq(projectMember.roleId, roleId)),
    executor
      .select({ n: count() })
      .from(teamInvite)
      .where(and(eq(teamInvite.roleId, roleId), eq(teamInvite.status, 'pending'))),
    executor
      .select({ n: count() })
      .from(scimGroupMapping)
      .where(eq(scimGroupMapping.roleId, roleId)),
    memberRoles().holders(roleId),
  ]);
  return {
    members: members[0].n + beside.members,
    agents: agents[0].n + beside.agents,
    invites: invites[0].n,
    groups: groups[0].n,
  };
}

function isRoleInUse(usage: RoleUsage): boolean {
  return usage.members + usage.agents + usage.invites + usage.groups > 0;
}

// Deletes a role after moving everything on it — memberships, people's and agents'
// alike, pending invites, and the group mappings that grant it — to targetRoleId, in
// one transaction, so nothing is left with a dangling role. A mapping left behind
// would be nulled by its foreign key, and the next SCIM sync would silently move the
// members it provisions onto the default role. The caller guards against deleting
// the default role. A system role in use is refused, with or without a target.
export async function deleteRole(
  teamId: number | null,
  roleId: number,
  targetRoleId?: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    // Waits for a transaction that is putting a member on the role, so the usage counts it.
    const [locked] = await tx
      .select({ id: teamRole.id })
      .from(teamRole)
      .where(and(ownedBy(teamId), eq(teamRole.id, roleId)))
      .for('update');
    if (!locked) throw new HttpError(404, 'Role not found');
    if (isRoleInUse(await getRoleUsage(roleId, tx))) {
      if (teamId === null) throw new HttpError(409, 'This role is in use');
      if (targetRoleId === undefined) {
        throw new HttpError(
          400,
          'This role is in use. Pass targetRoleId to move its members, agents, pending invites and group mappings to another role.',
        );
      }
      if (targetRoleId === roleId) {
        throw new HttpError(400, 'Move to a role other than the one being deleted');
      }
      const target = await getAssignableRole(teamId, targetRoleId, tx);
      if (!target) throw new HttpError(404, 'Target role not found');
      await memberRoles().move(tx, roleId, target.id);
      await tx
        .update(projectMember)
        .set({ roleId: target.id })
        .where(eq(projectMember.roleId, roleId));
      await tx
        .update(teamInvite)
        .set({ roleId: target.id })
        .where(and(eq(teamInvite.roleId, roleId), eq(teamInvite.status, 'pending')));
      await tx
        .update(scimGroupMapping)
        .set({ roleId: target.id })
        .where(eq(scimGroupMapping.roleId, roleId));
    }
    await tx.delete(teamRole).where(eq(teamRole.id, roleId));
    // A default agent set to the role stops joining new projects, since any other role may
    // grant it more. Runs under the role lock, which waits for a setTeamProjectDefaults
    // that is choosing the role.
    const teams = await tx
      .select({ id: team.id, ids: team.defaultAgentIds, roles: team.defaultAgentRoles })
      .from(team)
      .where(
        sql`${team.defaultAgentRoles} @> jsonb_build_array(jsonb_build_object('roleId', ${roleId}::int))`,
      )
      .orderBy(asc(team.id))
      .for('no key update');
    for (const one of teams) {
      const dropped = one.roles.filter((r) => r.roleId === roleId).map((r) => r.agentId);
      await tx
        .update(team)
        .set({
          defaultAgentIds: one.ids.filter((id) => !dropped.includes(id)),
          defaultAgentRoles: one.roles.filter((r) => r.roleId !== roleId),
        })
        .where(eq(team.id, one.id));
    }
  });
}
