import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agentDefaultRole } from './agentDefaults';

const defaults = {
  defaultAgentIds: [1, 2],
  defaultAgentRoles: [{ agentId: 1, roleId: 7 }],
};

describe('agentDefaults', () => {
  it('reads the chosen role, or null for the default role', () => {
    assert.equal(agentDefaultRole(defaults, 1), 7);
    assert.equal(agentDefaultRole(defaults, 2), null);
  });
});
