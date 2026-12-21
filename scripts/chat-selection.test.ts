import { expect, it } from 'bun:test';
import { join } from 'node:path';

it('keeps chat selection independent of agent handles and model names', async () => {
  for (const file of [
    'packages/agent-tools/src/chat-selection.ts',
    'packages/runner/src/selection.ts',
    'packages/runner/src/chat.ts',
    'packages/runner/src/client.ts',
    'packages/runner/src/execute.ts',
    'apps/api/src/modules/agents/chat/selection.ts',
    'apps/api/src/modules/agents/chat/service.ts',
    'apps/api/src/modules/agents/chat/index.ts',
    'apps/web/src/utils/chatSelection.ts',
    'apps/web/src/components/common/agent-chat/useChatSelection.ts',
    'apps/web/src/components/common/agent-chat/ChatSelection.tsx',
    'apps/web/src/features/ai-chat/components/shared/AiChatThread.tsx',
    'apps/web/src/features/home/components/HomeAsk.tsx',
    'apps/web/src/features/teams/components/ai-agents/TeamAiAgentTestChat.tsx',
  ]) {
    const source = await Bun.file(join(import.meta.dir, '..', file)).text();
    expect(source).not.toMatch(
      /chatModels\.json|['"](?:codex|claude|vibe|agy|gemini)['"]|(?:gpt|gemini)-\d/i,
    );
  }
});
