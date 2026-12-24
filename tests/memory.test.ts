import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { liveHistoryTokens, maybeCompress, resetFoldBackoff } from '../src/ai/memoryEngine';
import { createEmptyProject, initialRuntimeState } from '../src/shared/factory';
import { buildRequest } from '../src/ai/promptBuilder';
import { useConnection } from '../src/ai/connection';

const sent: any[] = [];
let reply = '';
beforeEach(() => {
  sent.length = 0;
  resetFoldBackoff();
  useConnection.getState().setConnection({ provider: 'openai-compatible', baseUrl: 'https://x.test/v1', model: 'm' });
  vi.stubGlobal('fetch', async (_u: string, init: any) => {
    if (!init?.body) return new Response('', { status: 404 });
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

function game(id: string, turns: number) {
  const project = createEmptyProject();
  project.id = id;
  project.mode = 'rp';
  const state = initialRuntimeState(project);
  state.turnCount = turns;
  state.history = [];
  for (let i = 1; i <= turns; i++) {
    state.history.push({ role: 'user', content: `Ход игрока ${i}` });
    state.history.push({
      role: 'assistant',
      content: `<thinking>\nСЕКРЕТНЫЙ ПЛАН ${i}\n</thinking>\nСцена номер ${i}.\n<state>{"clock":{"location":"Маяк"}}</state>`,
    });
  }
  return { project, state };
}
const EPISODE = '=== EPISODE ===\nTITLE: Глава\nГероиня пришла в дом, поговорила со всеми и осталась ночевать.\n=== STORY STATE ===\nВсё спокойно, все дома, ночь.';

it('план размышления не попадает в свёртку и в архив', async () => {
  reply = EPISODE;
  const { project, state } = game('a', 12);
  const next = await maybeCompress(project, state, true);
  expect(next.history.length).toBeLessThan(state.history.length);
  expect(JSON.stringify(sent)).toContain('Сцена номер 1');
  expect(JSON.stringify(sent)).not.toContain('СЕКРЕТНЫЙ ПЛАН');
  expect(JSON.stringify(next.memory.rawArchive)).not.toContain('СЕКРЕТНЫЙ ПЛАН');
});

it('живая история считается без плана', () => {
  const { project, state } = game('a', 3);
  const clean = { ...state, history: state.history.map((m) => ({ ...m, content: m.content.replace(/<thinking>[\s\S]*<\/thinking>\n|\n<state>.*/g, '') })) };
  expect(liveHistoryTokens(project, state)).toBe(liveHistoryTokens(project, clean));
});

it('неудача в одной истории не запрещает свёртку в другой', async () => {
  reply = '';
  const a = game('a', 40);
  expect((await maybeCompress(a.project, a.state, true)).history.length).toBe(80);
  reply = EPISODE;
  const b = game('b', 12);
  expect((await maybeCompress(b.project, b.state, true)).history.length).toBeLessThan(24);
});

it('в свёртку идут сообщения телефона только своего периода и с именами', async () => {
  reply = EPISODE;
  const { project, state } = game('a', 24);
  project.characters.push({ ...project.characters[0], id: 'char_x', name: 'Мира', role: 'npc' } as any);
  const msg = (turn: number, text: string) => ({ id: text, from: 'contact', senderId: 'char_x', text, turn, at: 0 });
  state.phone = { ...(state.phone as any), chats: [{ id: 'c', kind: 'direct', participantIds: ['char_x'], messages: [msg(2, 'смс-раннее'), msg(24, 'смс-свежее')] }] } as any;
  const next = await maybeCompress(project, state, true);
  const first = JSON.stringify(sent);
  expect(first.split('смс-раннее').length - 1).toBe(1);
  expect(first).toContain('Мира: смс-раннее');
  expect(first).not.toContain('смс-свежее');
  expect(next.memory.rawArchive.length).toBeGreaterThan(1);
});

it('лорбук не срабатывает на скрытый план и находит текущее место', async () => {
  const { project, state } = game('a', 3);
  const entry = (title: string, key: string) => ({ id: title, title, keys: [key], content: `ТЕЛО-${title}`, alwaysActive: false, priority: 0 });
  project.lorebook = [entry('plan', 'секретный'), entry('place', 'маяк')];
  state.gm.clock.location = 'Маяк';
  const req = await buildRequest(project, state, 'Иду дальше', { skipVector: true, preview: true });
  const all = req.system + JSON.stringify(req.messages);
  expect(all).not.toContain('ТЕЛО-plan');
  expect(all).toContain('ТЕЛО-place');
});
