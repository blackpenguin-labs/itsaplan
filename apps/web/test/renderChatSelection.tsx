import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { ChatSelection } from '@/components/common/agent-chat/ChatSelection';
import { useChatSelection } from '@/components/common/agent-chat/useChatSelection';
import type { ChatAgent } from '@/lib/api/endpoints/agents';
import type { Selection } from '@/utils/chatSelection';
import aiChat from '../messages/en/aiChat.json';

function Picker({ agent, selection }: { agent: ChatAgent; selection?: Selection }) {
  return <ChatSelection {...useChatSelection(agent)} selection={selection} />;
}

export function renderChatSelection(agent: ChatAgent, selection?: Selection) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ aiChat }}>
      <Picker agent={agent} selection={selection} />
    </NextIntlClientProvider>,
  );
}
