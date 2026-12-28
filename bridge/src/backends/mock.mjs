export function configure() {
  return { model: 'mock' };
}

export function create() {
  return async ({ messages, signal }) => {
    signal?.throwIfAborted();
    const body = messages.map(m => m.text).join(' ').trim();
    return { text: '本地模拟回复：' + (body || '收到消息'), usage: {} };
  };
}
