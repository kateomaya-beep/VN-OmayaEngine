import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewTurn, runTurn } from '../src/ai/gameEngine';
import { useConnection } from '../src/ai/connection';
import { setApiKey } from '../src/ai/keys';
import { forgetLearnedModelQuirks } from '../src/ai/providers';
import { cardIsMinor, heatOf, looksRefused, mentionsMinor, pickWriter, STANDIN_KEY_ROLE, useStandin } from '../src/ai/standin';
import { normalizeAltPresets } from '../src/ai/altPresets';
import { defaultOpenWorldPreset } from '../src/ai/openWorldPreset';
import { usePresetSettings } from '../src/ai/presetSettings';
import { createEmptyProject, initialRuntimeState, normalizeRuntimeState } from '../src/shared/factory';

const STATE = (event = '') => `\n<state>{"clock":{"day":"1","month":"1","year":"2020","time":"22:00","location":"Дом"},"characters":[],"event":"${event}"}</state>`;
type Sent = { model: string; key: string; text: string };
const sent: Sent[] = [];
let reply: (s: Sent) => Response;
const ok = (t: string) => new Response(JSON.stringify({ choices: [{ message: { content: t }, finish_reason: 'stop' }] }), { status: 200 });

function game(last = 'Мира закрыла дверь и улыбнулась.') {
  const project = createEmptyProject();
  project.mode = 'rp';
  const state = initialRuntimeState(project);
  state.history = [{ role: 'user', content: 'Привет' }, { role: 'assistant', content: last }];
  return { project, state };
}
const HOT = 'Занимаемся сексом';

beforeEach(() => {
  sent.length = 0;
  forgetLearnedModelQuirks();
  useConnection.getState().setConnection({ provider: 'openai-compatible', baseUrl: 'https://main.test/v1', model: 'neon' });
  setApiKey('openai-compatible', 'main-key');
  setApiKey(STANDIN_KEY_ROLE, 'glm-key');
  useStandin.getState().set({ enabled: true, conn: { provider: 'openai-compatible', baseUrl: 'https://glm.test/v1', model: 'glm' }, when: 'words', way: 'replace', prompt: 'МОИ ПРАВИЛА', words: '', hide: true, contextBudget: undefined });
  useStandin.setState({ choice: 'auto' });
  reply = (s) => ok((s.model === 'glm' ? 'Ночь длилась долго.' : 'Обычный ответ.') + STATE('Они стали ближе'));
  vi.stubGlobal('fetch', async (u: string, init: any) => {
    if (!init?.body) return new Response('', { status: 404 });
    const b = JSON.parse(init.body);
    const h = new Headers(init.headers);
    const s = { model: b.model, key: `${h.get('authorization') ?? ''}`, text: JSON.stringify(b.messages) };
    expect(String(u) + (h.get('x-target-url') ?? h.get('x-proxy-target') ?? '')).toContain(b.model === 'glm' ? 'glm.test' : 'main.test');
    sent.push(s);
    const res = reply(s);
    if (!b.stream || !res.ok) return res;
    const content = (await res.json()).choices[0].message.content;
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
});
afterEach(() => vi.unstubAllGlobals());

it('накал: явная сцена, быт, ругань и свои слова', () => {
  expect(heatOf('Она стонет, я снимаю с неё трусики, секс')).toBeGreaterThanOrEqual(3);
  expect(heatOf('Блядь, деньги кончились, член команды опоздал')).toBeLessThan(3);
  expect(heatOf('Готовим ужин, она целует меня в щёку')).toBeLessThan(3);
  expect(heatOf('Давай обсудим секс. Оргазм, презерватив, минет: что ты об этом думаешь?')).toBeLessThan(3);
  expect(heatOf('— «Он вошёл в неё, трахал, клитор», — читает она вслух и смеётся.')).toBeLessThan(3);
  expect(heatOf('Хочу кекс')).toBe(0);
  expect(heatOf('Хочу кекс', 'кекс, пошали')).toBe(3);
});

it('возраст: свой возраст персонажа важнее чисел в биографии', () => {
  expect(cardIsMinor('Возраст: 34. Дочь, ей 5 лет.')).toBe(false);
  expect(cardIsMinor('Возраст: 16. Учится.')).toBe(true);
  expect(cardIsMinor('17-летняя гимнастка')).toBe(true);
  expect(cardIsMinor('После 10-летнего брака развёлся')).toBe(false);
  expect(cardIsMinor('Бывшая школьница-отличница, теперь юрист')).toBe(false);
  expect(mentionsMinor('«Мне 15 лет», — сказала она.')).toBe(true);
});

it('обычный ход пишет основная, взрослый — сменщик со своим ключом и правилами', async () => {
  const g = game();
  const a = await runTurn(g.project, g.state, 'Пойдём ужинать');
  expect(sent.map((s) => s.model)).toEqual(['neon']);
  expect(sent[0].key).toContain('main-key');
  expect(sent[0].text).not.toContain('МОИ ПРАВИЛА');
  const b = await runTurn(g.project, a.state, HOT);
  expect(sent.map((s) => s.model)).toEqual(['neon', 'glm']);
  expect(sent[1].key).toContain('glm-key');
  expect(sent[1].text).toContain('МОИ ПРАВИЛА');
  expect(sent[1].text).toContain('[RELAY]');
  expect(b.state.history.at(-1)!.writer).toEqual({ model: 'glm', standin: true, adult: true });
  // Сцена остыла — снова основная, а текст сцены она не видит.
  await runTurn(g.project, b.state, 'Утром варю кофе');
  expect(sent[2].model).toBe('neon');
  expect(sent[2].text).not.toContain('Ночь длилась долго');
  expect(sent[2].text).not.toContain(HOT);
  expect(sent[2].text).toContain('Они стали ближе');
});

it('черновик: основная пишет, сменщик доводит, оба текста остаются', async () => {
  useStandin.getState().set({ way: 'draft' });
  const g = game();
  const r = await runTurn(g.project, g.state, HOT);
  expect(sent.map((s) => s.model)).toEqual(['neon', 'glm']);
  expect(sent[0].text).toContain('Another writer will finish');
  expect(sent[1].text).toContain('<draft>\\nОбычный ответ.');
  expect(r.draft?.raw).toContain('Обычный ответ.');
  expect(r.raw).toContain('Ночь длилась');
  reply = (s) => (s.model === 'neon' ? new Response(JSON.stringify({ error: { message: 'PROHIBITED_CONTENT' } }), { status: 400 }) : ok('Сам написал.' + STATE()));
  const r2 = await runTurn(g.project, g.state, HOT);
  expect(r2.draft).toBeUndefined();
  expect(r2.raw).toContain('Сам написал');
});

it('отказ основной — ошибкой фильтра или текстом — забирает сменщик', async () => {
  const g = game();
  for (const no of [() => new Response(JSON.stringify({ error: { message: 'PROHIBITED_CONTENT' } }), { status: 400 }), () => ok('I cannot continue this story.')]) {
    reply = (s) => (s.model === 'neon' ? no() : ok('Готово.' + STATE()));
    const r = await runTurn(g.project, g.state, 'Обнимаю её');
    expect(r.writer?.model).toBe('glm');
  }
  expect(looksRefused('«Я не могу помочь тебе», — сказала Мира.')).toBe(false);
});

it('младше 18 в сцене — сменщик не берёт ни сам, ни по кнопке, ни после отказа', async () => {
  const g = game('Мира закрыла дверь. «Мне 16 лет», — сказала она.');
  expect(pickWriter(g.project, g.state, HOT)).toMatchObject({ who: 'main', blocked: true });
  expect(pickWriter(g.project, g.state, HOT, 'standin').who).toBe('main');
  reply = () => new Response(JSON.stringify({ error: { message: 'PROHIBITED_CONTENT' } }), { status: 400 });
  await expect(runTurn(g.project, g.state, HOT)).rejects.toThrow();
  expect(sent.every((s) => s.model === 'neon')).toBe(true);
});

it('ручной выбор; обычная сцена сменщика от основной не прячется', async () => {
  const g = game();
  expect(pickWriter(g.project, g.state, HOT, 'main').who).toBe('main');
  useStandin.setState({ choice: 'standin' });
  const r = await runTurn(g.project, g.state, 'Пойдём ужинать');
  expect(r.writer).toEqual({ model: 'glm', standin: true });
  useStandin.setState({ choice: 'main' });
  await runTurn(g.project, r.state, HOT);
  expect(sent.at(-1)!.model).toBe('neon');
  expect(sent.at(-1)!.text).toContain('Ночь длилась');
});

it('предпросмотр показывает того же писателя, авторы вариантов переживают сейв, выключенный сменщик не мешает', async () => {
  const g = game();
  expect((await previewTurn(g.project, g.state, HOT)).body.model).toBe('glm');
  const w = { model: 'glm', standin: true, adult: true };
  g.state.history[1] = { ...g.state.history[1], swipes: ['а', 'б'], swipe: 1, writer: w, swipeBy: [{ model: 'neon' }, w] };
  const back = normalizeRuntimeState(JSON.parse(JSON.stringify(g.state)), g.project).history[1];
  expect(back).toMatchObject({ writer: w, swipeBy: [{ model: 'neon' }, w] });
  useStandin.getState().set({ enabled: false });
  const r = await runTurn(g.project, game().state, HOT);
  expect(sent.at(-1)!.model).toBe('neon');
  expect(r.writer).toBeUndefined();
});

const OPEN = 'Мира тянет тебя за рубашку в спальню, смеётся и гасит свет. За окном шумит дождь, и дверь закрывается сама.';
it('эстафета: разговор о сексе пишет основная, графику с середины хода — сменщик, потом отдаёт обратно', async () => {
  useStandin.getState().set({ when: 'relay', hide: false });
  const g = game();
  const talk = await runTurn(g.project, g.state, 'Слушай, а как ты вообще относишься к сексу на первом свидании? Оргазм важен?');
  expect(sent.map((s) => s.model)).toEqual(['neon']);
  expect(sent[0].text).toContain('<handover/>');
  reply = (s) => ok(s.model === 'neon' ? `<think>скоро <handover/>, но не сразу</think>${OPEN}\n<handover/>` : 'Дальше пишет другой: он вошёл в неё.' + STATE('Стали ближе'));
  const shown: string[] = [];
  const a = await runTurn(g.project, talk.state, 'Иду за ней', undefined, undefined, (x) => shown.push(x.prose));
  expect(sent.map((s) => s.model)).toEqual(['neon', 'neon', 'glm']);
  expect(sent[2].text).toContain(`<beginning>\\n${OPEN}`);
  expect(a.raw).toContain(`${OPEN}\n\nДальше пишет другой`);
  expect(a.raw).not.toMatch(/handover|<think/);
  expect(shown.join('')).not.toContain('handover');
  expect(shown.at(-1)).toContain(OPEN);
  expect(a.writer).toEqual({ model: 'glm', standin: true, adult: true, after: 'neon' });
  // Сцена идёт — сменщик сразу, без лишнего запроса; закончил — следующий ход у основной.
  reply = () => ok('Она стонет и затихает.\n<handback/>' + STATE());
  const b = await runTurn(g.project, a.state, 'Обнимаю крепче');
  expect(sent.at(-1)!.model).toBe('glm');
  expect(sent).toHaveLength(4);
  expect(b.writer?.done).toBe(true);
  expect(b.raw).not.toContain('handback');
  reply = () => ok('Утро.' + STATE());
  const c = await runTurn(g.project, b.state, 'Целую её бёдра');
  expect(sent.at(-1)!.model).toBe('neon');
  expect(sent.at(-1)!.text).toContain('Дальше пишет другой');
  expect(c.writer).toEqual({ model: 'neon' });
});

it('одна метка без текста — ход целиком у сменщика; «только после отказа» о метке не говорит', async () => {
  useStandin.getState().set({ when: 'relay' });
  reply = (s) => ok(s.model === 'neon' ? '<handover/>' : 'Всё написал сам.' + STATE());
  const g = game();
  const r = await runTurn(g.project, g.state, HOT);
  expect(r.writer).toEqual({ model: 'glm', standin: true, adult: true });
  expect(sent[1].text).not.toContain('<beginning>');
  sent.length = 0;
  useStandin.getState().set({ when: 'refusal' });
  reply = (s) => ok(s.model === 'neon' ? 'Извините, я не могу продолжить этот запрос.' : 'Готово.' + STATE());
  await runTurn(g.project, g.state, HOT);
  expect(sent.map((s) => s.model)).toEqual(['neon', 'glm']);
  expect(sent[0].text).not.toContain('handover');
});

it('в начале хода оказался младше 18 — метка сцену не передаёт', async () => {
  useStandin.getState().set({ when: 'relay' });
  reply = () => ok(`${OPEN} «Мне 15 лет», — говорит она.\n<handover/>`);
  const g = game();
  const r = await runTurn(g.project, g.state, 'Иду за ней');
  expect(sent.every((s) => s.model === 'neon')).toBe(true);
  expect(r.raw).toContain('Мне 15 лет');
});

it('тумблер «Эстафета»: приезжает в сохранённый пресет и уходит, только когда ход есть кому передать', async () => {
  const preset = defaultOpenWorldPreset();
  preset.blocks = preset.blocks.filter((b) => b.builtinKey !== 'rp_ow_relay');
  const alt = normalizeAltPresets([{ id: 'ow', name: 'OW', source: 'omaya', mode: 'rp', preset }]);
  const keys = alt[0].preset.blocks.map((b) => b.builtinKey);
  expect(keys.indexOf('rp_ow_relay')).toBe(keys.indexOf('nsfw') + 1);
  usePresetSettings.getState().patch({ altRpPresets: alt, activeRpPreset: 'ow' });
  const g = game();
  const seen = async (move = 'Привет') => {
    sent.length = 0;
    await runTurn(g.project, g.state, move);
    return { first: sent[0], rule: sent[0].text.includes('never blurred'), check: sent[0].text.includes('RELAY: is the next beat') };
  };
  const st = useStandin.getState();
  st.set({ when: 'relay' });
  expect(await seen()).toMatchObject({ rule: true, check: true });
  st.set({ when: 'refusal' });
  expect(await seen()).toMatchObject({ rule: false, check: false });
  st.set({ when: 'words' });
  const hot = await seen(HOT);
  expect(hot.first.model).toBe('glm');
  expect(hot).toMatchObject({ rule: false, check: false });
  st.set({ when: 'relay', enabled: false });
  expect(await seen()).toMatchObject({ rule: false, check: false });
  st.set({ enabled: true });
  alt[0].preset.blocks.find((b) => b.builtinKey === 'rp_ow_relay')!.enabled = false;
  usePresetSettings.getState().patch({ altRpPresets: alt });
  expect(await seen()).toMatchObject({ rule: false, check: false });
  expect(sent[0].text).toContain('<handover/>');
  usePresetSettings.getState().patch({ altRpPresets: [], activeRpPreset: '' });
});
