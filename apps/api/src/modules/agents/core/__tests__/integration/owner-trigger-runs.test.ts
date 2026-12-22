import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createAgent } from '#tests/helpers/agents';
import { apiKeyApi, authedApi, createProject, type Api } from '#tests/helpers/app';
import { signUpTestUser } from '#tests/helpers/auth';
import { resetDb } from '#tests/helpers/db';
import { joinProject } from '#tests/helpers/members';

const originalAllowlist = process.env.AGENT_OWNER_TRIGGER_USER_IDS;

async function setup() {
  const asOwner = authedApi((await signUpTestUser()).cookie);
  const project = (await createProject(asOwner, { key: 'PRJ', name: 'Project' })).data!;
  const asOwnerInProject = asOwner.projects({ projectKey: project.key });
  const { columns } = (await asOwnerInProject.get()).data!;
  const target = await createAgent(asOwner, project.key, {
    name: 'Target Agent',
    username: 'target',
    kind: 'external',
    runnerScope: 'owner',
    triggerOnAssign: true,
    triggerOnMention: true,
    delegationDelaySec: 0,
  });
  expect(target.status).toBe(201);
  const { agent, apiKey } = target.data!;
  const runner = apiKeyApi(apiKey!)['agent-runs'];
  return {
    asOwner,
    projectKey: project.key,
    target: agent,
    runner,
    queued: async () => (await asOwnerInProject['agent-runs'].queue.get()).data!.items,
    newIssue: async () => {
      const { data } = await asOwnerInProject.issues.post({
        columnId: columns[0].id,
        title: 'Task',
      });
      return data!.id;
    },
    claim: async () => {
      const response = await runner.claim.post();
      expect(response.status).toBe(200);
      return response.data!.run;
    },
  };
}

async function createSource(creator: Api, projectKey: string) {
  const source = await createAgent(creator, projectKey, {
    name: 'Source Agent',
    username: 'source',
    kind: 'external',
  });
  expect(source.status).toBe(201);
  return { ...source.data!.agent, api: apiKeyApi(source.data!.apiKey!) };
}

async function trigger(api: Api, issueId: number, target: { userId: string; username: string }) {
  const issue = api.issues({ issueId });
  expect((await issue.patch({ delegateUserId: target.userId })).status).toBe(200);
  expect((await issue.comments.post({ body: `Please review @${target.username}` })).status).toBe(
    201,
  );
}

describe('owner-scoped agent triggers', () => {
  beforeEach(resetDb);

  afterEach(() => {
    if (originalAllowlist === undefined) delete process.env.AGENT_OWNER_TRIGGER_USER_IDS;
    else process.env.AGENT_OWNER_TRIGGER_USER_IDS = originalAllowlist;
  });

  it('lets a listed agent with the same owner delegate and mention, and lets the runner claim', async () => {
    const { asOwner, projectKey, target, runner, newIssue, queued, claim } = await setup();
    const source = await createSource(asOwner, projectKey);
    process.env.AGENT_OWNER_TRIGGER_USER_IDS = `unused-user-id, ${source.userId} ,`;

    const issueId = await newIssue();
    await trigger(source.api, issueId, target);
    const runs = await queued();
    expect(runs).toHaveLength(2);
    for (const trigger of ['delegation', 'mention']) {
      expect(runs.find((run) => run.trigger === trigger)).toMatchObject({
        agentId: target.id,
        startedBy: { agentUsername: source.username },
        initiator: null,
      });
    }
    const delegated = await claim();
    expect(delegated).toMatchObject({ trigger: 'delegation', issueId });
    expect(
      (await runner({ runId: delegated!.id }).result.post({ status: 'success', output: 'Done' }))
        .status,
    ).toBe(204);
    expect(await claim()).toMatchObject({ trigger: 'mention', issueId });

    expect(
      (
        await source.api
          .projects({ projectKey })
          ['ai-agents']({ agentId: target.id })
          .run.post({ prompt: 'Review the task' })
      ).status,
    ).toBe(403);
  });

  it('keeps owner-only triggers with an unset, empty or nonmatching list', async () => {
    const { asOwner, projectKey, target, newIssue, queued } = await setup();
    const source = await createSource(asOwner, projectKey);
    delete process.env.AGENT_OWNER_TRIGGER_USER_IDS;
    await trigger(source.api, await newIssue(), target);
    process.env.AGENT_OWNER_TRIGGER_USER_IDS = '';
    await trigger(source.api, await newIssue(), target);
    process.env.AGENT_OWNER_TRIGGER_USER_IDS = source.username;
    await trigger(source.api, await newIssue(), target);
    expect(await queued()).toEqual([]);
  });

  it('refuses listed agents with a different owner and listed human members', async () => {
    const { asOwner, projectKey, target, newIssue, queued } = await setup();
    const otherOwner = await signUpTestUser();
    const invite = await asOwner
      .projects({ projectKey })
      .invites.post({ email: otherOwner.email, role: 'owner' });
    const asOtherOwner = authedApi(otherOwner.cookie);
    expect((await asOtherOwner.invites({ token: invite.data!.token }).accept.post()).status).toBe(
      200,
    );
    const source = await createSource(asOtherOwner, projectKey);
    const member = await joinProject(asOwner, projectKey);
    process.env.AGENT_OWNER_TRIGGER_USER_IDS = `${source.userId},${member.userId}`;

    await trigger(source.api, await newIssue(), target);
    await trigger(member.api, await newIssue(), target);
    expect(await queued()).toEqual([]);
  });
});
