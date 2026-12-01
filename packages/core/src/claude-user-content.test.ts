import { describe, expect, it } from 'vitest';

import type { AgentUserInput } from './agent-session.js';
import { toSdkInput } from './claude-user-content.js';

async function* inputs(...items: AgentUserInput[]): AsyncGenerator<AgentUserInput> {
  for (const item of items) yield item;
}

async function collect(...items: AgentUserInput[]) {
  const out = [];
  for await (const message of toSdkInput(inputs(...items))) out.push(message);
  return out;
}

describe('toSdkInput の isSynthetic', () => {
  it('synthetic: true のときだけ isSynthetic: true を足す', async () => {
    const [message] = await collect({ text: '合図', synthetic: true });
    expect(message).toMatchObject({ type: 'user', isSynthetic: true });
  });

  it('synthetic が無い・false のときは欄ごと出さない', async () => {
    const [plain, explicitFalse] = await collect(
      { text: '依頼者の言葉' },
      { text: '依頼者の言葉', synthetic: false },
    );
    expect(plain).not.toHaveProperty('isSynthetic');
    expect(explicitFalse).not.toHaveProperty('isSynthetic');
  });

  it('画像付きでも synthetic の印は同じ規則で載る', async () => {
    const [message] = await collect({
      text: '合図',
      images: [{ mediaType: 'image/png', data: 'AAAA' }],
      synthetic: true,
    });
    expect(message).toMatchObject({ isSynthetic: true });
  });
});
