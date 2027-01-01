import { bash, say, think, withUsage, type FakeProviderType, type ProtocolName } from '@moonshot-ai/testkit/model';
import { test as base, describe, expect } from 'vitest';

import { engineFixtures, type EngineFixtures } from './support/engine';

const PROVIDERS: ReadonlyArray<{ readonly type: FakeProviderType; readonly protocol: ProtocolName; readonly path: RegExp }> = [
  { type: 'kimi', protocol: 'openai', path: /^\/v1\/chat\/completions$/ },
  { type: 'openai', protocol: 'openai', path: /^\/v1\/chat\/completions$/ },
  { type: 'anthropic', protocol: 'anthropic', path: /^\/v1\/messages/ },
  { type: 'google-genai', protocol: 'google', path: /^\/v1beta\/models\/testkit-model:streamGenerateContent/ },
];

describe('a model alias that names its provider', () => {
  const test = base.extend<EngineFixtures>(engineFixtures({
    provider: { type: 'openai', alias: 'e2e/stub', providerAlias: 'e2e', modelName: 'stub', maxContextSize: 128_000, apiKey: 'test-key' },
  }));

  test('is the default model and sends the wire model name through its provider', async ({ engine, model }) => {
    expect(await engine.sdk.getConfig()).toMatchObject({ defaultModel: 'e2e/stub', models: { 'e2e/stub': { provider: 'e2e', model: 'stub' } } });
    model.script(say('ready'));
    expect(await engine.run(await engine.create(), 'check the selected model')).toMatchObject({ reason: 'completed' });
    expect(model.requests('main')).toMatchObject([{ authorization: 'Bearer test-key', view: { model: 'stub' } }]);
  });
});

describe.each(PROVIDERS)('the engine talking to a $type provider', ({ type, protocol, path }) => {
  const test = base.extend<EngineFixtures>(engineFixtures({ provider: { type } }));

  test('decodes thinking, a tool call, its result and the final answer', async ({ engine, model }) => {
    model.script(
      withUsage({ input: 40, output: 8, cacheRead: 10 }, think('plan the call', bash(`echo via-${type}`, { text: 'Checking.' }))),
      say('all done'),
    );
    const id = await engine.create();
    const turn = await engine.run(id, 'go');
    expect(turn.reason).toBe('completed');
    expect(turn.usage[0]).toMatchObject({ inputCacheRead: 10, output: 8 });

    const [first, second] = model.requests('main');
    expect(first).toMatchObject({ protocol, firstUserText: 'go' });
    expect(first?.path).toMatch(path);
    expect(first?.tools).toContain('Bash');
    expect(second?.view.messages.find((message) => message.role === 'tool')?.text).toContain(`via-${type}`);

    await engine.close();
    expect(await engine.shown(id), 'the turn a new process restores').toMatchObject([{
      prompt: 'go',
      reasoning: ['plan the call'],
      answers: ['Checking.', 'all done'],
      tools: [{ name: 'Bash', input: { command: `echo via-${type}` }, failed: false }],
    }]);
  });
});

describe.each(PROVIDERS)('the engine reading a $type stream split at random byte boundaries', ({ type }) => {
  const test = base.extend<EngineFixtures>(engineFixtures({ provider: { type }, modelOptions: { chunking: { seed: 20_261_119, maxBytes: 5 } } }));

  test('rebuilds multi-byte text, reasoning and tool arguments exactly', async ({ engine, model }) => {
    model.script(think('想一想🙂', bash('echo 你好，世界🙂', { text: '先检查一下。' })), say('完成了 ✅'));
    const id = await engine.create();
    expect(await engine.run(id, 'go')).toMatchObject({ reason: 'completed' });
    expect(model.requests('main')[1]?.view.messages.find((message) => message.role === 'tool')?.text).toContain('你好，世界🙂');

    await engine.close();
    expect(await engine.shown(id)).toMatchObject([{
      reasoning: ['想一想🙂'],
      answers: ['先检查一下。', '完成了 ✅'],
      tools: [{ name: 'Bash', input: { command: 'echo 你好，世界🙂' }, failed: false }],
    }]);
  });
});

describe.each(PROVIDERS)('the engine keeping one prompt cache prefix with a $type provider', ({ type }) => {
  const test = base.extend<EngineFixtures>(engineFixtures({ provider: { type }, modelOptions: { checkPromptCache: true, reportCachedTokens: true } }));

  test('extends the previous request on every step and turn, and after a restart, and records the cached tokens', async ({ engine, model }) => {
    model.script(bash(`echo cache-${type}`), say('first answer'), say('second answer'), say('third answer'));
    const id = await engine.create();
    await engine.run(id, 'run it');
    const second = await engine.run(id, 'run it again');
    await engine.close();
    const third = await engine.run(id, 'run it after a restart');

    const main = model.promptCache().filter((entry) => entry.role === 'main');
    expect(main.map(({ request, baseline, reusedFrom }) => ({ request, baseline, reusedFrom }))).toEqual([
      { request: main[0]?.request, baseline: undefined, reusedFrom: undefined },
      { request: main[1]?.request, baseline: main[0]?.request, reusedFrom: main[0]?.request },
      { request: main[2]?.request, baseline: main[1]?.request, reusedFrom: main[1]?.request },
      { request: main[3]?.request, baseline: main[2]?.request, reusedFrom: main[2]?.request },
    ]);
    expect(main.map((entry) => entry.break)).toEqual([undefined, undefined, undefined, undefined]);
    expect(main[2]?.reusedTokens).toBeGreaterThan(0);
    expect(second.usage).toEqual([expect.objectContaining({ inputCacheRead: main[2]?.reusedTokens })]);
    expect(third.usage).toEqual([expect.objectContaining({ inputCacheRead: main[3]?.reusedTokens })]);
  });
});
