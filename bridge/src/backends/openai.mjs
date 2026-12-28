import { chatMessages } from './messages.mjs';

export function configure({ string, endpoint }) {
  const model = string('OPENAI_MODEL');
  if (!model) throw new Error('OPENAI_MODEL is required');
  const openaiApiKey = string('OPENAI_API_KEY');
  if (openaiApiKey && !/^[!-~]+$/.test(openaiApiKey)) throw new Error('Invalid OPENAI_API_KEY');
  return { model, modelEnv: 'OPENAI_MODEL', openaiApiKey,
    openaiBaseUrl: endpoint(string('OPENAI_BASE_URL'), 'OPENAI_BASE_URL'),
  };
}

async function readResponse(response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Chat Completions HTTP ' + response.status);
  }
  const parts = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    if ((size += chunk.length) > 2 * 1024 * 1024) throw new Error('Model response too large');
    parts.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new Error('Invalid Chat Completions JSON'); }
  const message = data?.choices?.[0]?.message;
  if (typeof message?.content !== 'string' || !message.content.trim() || message.tool_calls || message.function_call) {
    throw new Error('Expected a text completion');
  }
  const { prompt_tokens, total_tokens } = data.usage ?? {};
  return { text: message.content.trim(), usage: { inputTokens: prompt_tokens, totalTokens: total_tokens } };
}

export function create(config, { fetchImpl = fetch }) {
  return async turn => {
    const { signal } = turn;
    const response = await fetchImpl(config.openaiBaseUrl + '/chat/completions', {
      method: 'POST', redirect: 'error', signal,
      headers: {
        'Content-Type': 'application/json',
        ...(config.openaiApiKey ? { Authorization: 'Bearer ' + config.openaiApiKey } : {}),
      },
      body: JSON.stringify({
        model: turn.model || config.model, messages: chatMessages(turn, config), stream: false,
      }),
    });
    return readResponse(response);
  };
}
