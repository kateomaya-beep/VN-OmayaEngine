import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { previewTurn, runTurn } from '../src/ai/gameEngine';
import { useConnection } from '../src/ai/connection';
import { setApiKey } from '../src/ai/keys';
import { forgetLearnedModelQuirks } from '../src/ai/providers';
import { cardIsMinor, heatOf, looksRefused, mentionsMinor, pickWriter, STANDIN_KEY_ROLE, useStandin } from '../src/ai/standin';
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
  useStandin.getState().set({ enabled: true, conn: { provider: 'openai-compatible', baseUrl: 'https://glm.test/v1', model: 'glm' }, way: 'replace', prompt: 'МОИ ПРАВИЛА', words: '', onRefusal: true, hide: true, contextBudget: undefined });
  useStandin.setState({ choice: 'auto' });
  reply = (s) => ok((s.model === 'glm' ? 'Ночь длилась долго.' : 'Обычный ответ.') + STATE('Они стали ближе'));
  vi.stubGlobal('fetch', async (u: string, init: any) => {
    if (!init?.body) return new Response('', { status: 404 });
    const b = JSON.parse(init.body);
    const h = new Headers(init.headers);
    const s = { model: b.model, key: `${h.get('authorization') ?? ''}`, text: JSON.stringify(b.messages) };
    expect(String(u) + (h.get('x-target-url') ?? h.get('x-proxy-target') ?? '')).toContain(b.model === 'glm' ? 'glm.test' : 'main.test');
    sent.push(s);
    return reply(s);
  });
});
afterEach(() => vi.unstubAllGlobals());

it('накал: явная сцена, быт, ругань и свои слова', () => {
  expect(heatOf('Она стонет, я снимаю с неё трусики, секс')).toBeGreaterThanOrEqual(5);
  expect(heatOf('Блядь, деньги кончились, член команды опоздал')).toBeLessThan(3);
  expect(heatOf('Готовим ужин, она целует меня в щёку')).toBeLessThan(3);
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
  useStandin.getState().set({ onRefusal: false });
  reply = () => new Response(JSON.stringify({ error: { message: 'PROHIBITED_CONTENT' } }), { status: 400 });
  await expect(runTurn(g.project, g.state, 'Обнимаю её')).rejects.toThrow();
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
