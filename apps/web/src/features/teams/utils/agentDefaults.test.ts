import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agentDefaultRole, withAgentDefault } from './agentDefaults';

const defaults = {
  defaultAgentIds: [1, 2],
  defaultAgentRoles: [{ agentId: 1, roleId: 7 }],
};

describe('agentDefaults', () => {
  it('reads the chosen role, or null for the default role', () => {
    assert.equal(agentDefaultRole(defaults, 1), 7);
    assert.equal(agentDefaultRole(defaults, 2), null);
  });

  it('adds an agent on a role and keeps the others', () => {
    assert.deepEqual(withAgentDefault(defaults, 3, true, 8), {
      defaultAgentIds: [1, 2, 3],
      defaultAgentRoles: [
        { agentId: 1, roleId: 7 },
        { agentId: 3, roleId: 8 },
      ],
    });
  });

  it('replaces the role of an agent, and clears it for the default role', () => {
    assert.deepEqual(withAgentDefault(defaults, 1, true, 8).defaultAgentRoles, [
      { agentId: 1, roleId: 8 },
    ]);
    assert.deepEqual(withAgentDefault(defaults, 1, true, null).defaultAgentRoles, []);
  });

  it('drops the role with the agent', () => {
    assert.deepEqual(withAgentDefault(defaults, 1, false, 7), {
      defaultAgentIds: [2],
      defaultAgentRoles: [],
    });
  });
});
