import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { forgetLearnedModelQuirks, runCompletion } from '../src/ai/providers';
import { useConnection } from '../src/ai/connection';

type Handler = (body: any, n: number) => Response;
const sent: any[] = [];
function gateway(h: Handler) {
  vi.stubGlobal('fetch', async (_u: string, init: any) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    if (!init?.body) return new Response('', { status: 404 });
    const body = JSON.parse(init.body);
    sent.push(body);
    return h(body, sent.length);
  });
}
const frame = (o: unknown) => `data: ${JSON.stringify(o)}`;
const text = (t: string) => frame({ choices: [{ delta: { content: t } }] });
const sse = (...frames: string[]) => new Response(frames.join('\n\n'), { status: 200 });
const err = (status: number, message: string, headers = {}) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers });
const turn = (extra = {}) =>
  runCompletion({ system: 's', messages: [{ role: 'user', content: 'u' }], temperature: 0.9, topP: 0.95, maxTokens: 100, onDelta: () => {}, ...extra });

beforeEach(() => {
  sent.length = 0;
  forgetLearnedModelQuirks();
  useConnection.getState().setConnection({ provider: 'openai-compatible', baseUrl: 'https://gw.test/v1', model: 'some-model' });
});
afterEach(() => vi.unstubAllGlobals());

it('последний кадр потока без пустой строки не теряется', async () => {
  gateway(() => sse(text('Она ушла'), text(' домой.')));
  expect(await turn()).toBe('Она ушла домой.');
});

it('модель не принимает температуру: ход остаётся потоковым, дальше сразу верный запрос', async () => {
  gateway((b) => ('temperature' in b || 'top_p' in b ? err(400, "Unsupported parameter: 'temperature'") : sse(text('ок'), 'data: [DONE]\n\n')));
  expect(await turn()).toBe('ок');
  expect(sent.length).toBe(2);
  expect(sent[1].stream).toBe(true);
  expect(await turn()).toBe('ок');
  expect(sent.length).toBe(3);
});

it('температура вне диапазона не считается «модель её не умеет»', async () => {
  gateway((b) => (b.temperature > 1 ? err(400, 'temperature must be between 0 and 1') : sse(text('ок'), 'data: [DONE]\n\n')));
  await turn({ temperature: 1.3 }).catch(() => {});
  sent.length = 0;
  await turn({ temperature: 0.8 });
  expect(sent[0].temperature).toBe(0.8);
});

it('max_completion_tokens запоминается, поток не теряется', async () => {
  gateway((b) => ('max_tokens' in b ? err(400, "Use 'max_completion_tokens' instead of 'max_tokens'") : sse(text('ок'), 'data: [DONE]\n\n')));
  await turn();
  await turn();
  expect(sent.map((b) => !!b.stream)).toEqual([true, true, true]);
  expect(sent[2].max_completion_tokens).toBe(100);
});

it('неверный ключ — один запрос, без переигрывания', async () => {
  gateway(() => err(401, 'bad key'));
  await expect(turn()).rejects.toThrow('401');
  expect(sent.length).toBe(1);
});

it('ошибка внутри потока видна игроку, а не «поток закрылся»', async () => {
  gateway((b) => (b.stream ? sse(frame({ error: { message: 'model overloaded' } }), '') : err(400, 'model overloaded')));
  await expect(turn()).rejects.toThrow('model overloaded');
});

it('отмена срабатывает и во время паузы перед повтором', async () => {
  gateway(() => err(503, 'busy', { 'retry-after': '5' }));
  const c = new AbortController();
  const t0 = Date.now();
  setTimeout(() => c.abort(), 50);
  await expect(turn({ signal: c.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(Date.now() - t0).toBeLessThan(600);
  expect(sent.length).toBe(1);
});

it('размышление съело потолок: один запрос, понятная ошибка, ступень остаётся выбранной', async () => {
  for (const model of ['gemini-4-neon', 'glm-5.2']) {
    useConnection.getState().setConnection({ provider: 'openai-compatible', baseUrl: 'https://gw.test/v1', model });
    sent.length = 0;
    gateway(() => err(400, 'The output token limit was exhausted by model reasoning before an answer was produced. Increase max_tokens or use a lower reasoning setting. This model usually needs max_tokens of at least 9728.'));
    await expect(turn({ reasoningEffort: 'low' })).rejects.toThrow(/Потолок ответа/);
    await expect(turn({ reasoningEffort: 'low', onDelta: undefined })).rejects.toThrow(/Потолок ответа/);
    expect(sent.map((b) => b.reasoning_effort)).toEqual(['low', 'low']);
  }
});

it('потолок ассистента: свой, старые сохранения получают запас', async () => {
  const load = async (v: object) => {
    localStorage.setItem('nf_preset', JSON.stringify(v));
    vi.resetModules();
    return (await import('../src/ai/presetSettings')).getPresetSettings();
  };
  expect((await load({ maxOutputTokens: 4000 })).assistantMaxTokens).toBe(16000);
  expect(await load({ assistantMaxTokens: 24000, maxOutputTokens: 4000 })).toMatchObject({ assistantMaxTokens: 24000, maxOutputTokens: 4000 });
  expect((await load({ assistantMaxTokens: 'x' })).assistantMaxTokens).toBe(16000);
  localStorage.removeItem('nf_preset');
});
