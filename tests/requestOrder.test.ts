import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { buildRequest } from '../src/ai/promptBuilder';
import { previewTurn } from '../src/ai/gameEngine';
import { importOwnPreset } from '../src/ai/presetTransfer';
import { normalizeAltPresets } from '../src/ai/altPresets';
import { defaultOpenWorldPreset, isOpenWorldV1, isUntouchedV1, openWorldBlockContent } from '../src/ai/openWorldPreset';
import { defaultRpPreset } from '../src/ai/rpPreset';
import { moveInFlow, placeBlocks, activeGenres, genreName, swapGenres, toggleGenre, toneName, toggleBlock } from '../src/ai/presetLayout';
import { usePresetSettings } from '../src/ai/presetSettings';
import { useModelControl } from '../src/ai/modelControl';
import { useRequestTrace } from '../src/ai/requestTrace';
import { connTarget, forgetLearnedModelQuirks, learnedAbout, runCompletion } from '../src/ai/providers';
import { setCachePrompt, useConnection } from '../src/ai/connection';
import { createEmptyProject, initialRuntimeState } from '../src/shared/factory';

const patch = (p: any) => usePresetSettings.getState().patch(p);
const conn = { provider: 'openai-compatible' as const, baseUrl: 'https://gw.test/v1', model: 'some-model' };
beforeEach(() => {
  forgetLearnedModelQuirks();
  useModelControl.setState({ strict: false, rules: {} });
  useConnection.getState().setConnection(conn);
  setCachePrompt(false);
  patch({ rpPreset: defaultRpPreset(), engineOff: undefined, prefill: undefined, guidedThinking: false, advancedBlocks: [], banWords: undefined });
});
afterEach(() => vi.unstubAllGlobals());

function game() {
  const project = createEmptyProject();
  project.mode = 'rp';
  const state = initialRuntimeState(project);
  state.history = [
    { role: 'user', content: 'ход1' },
    { role: 'assistant', content: 'ответ1' },
    { role: 'user', content: 'ход2' },
    { role: 'assistant', content: 'ответ2' },
  ];
  return { project, state };
}
const labels = async (g = game()) => (await buildRequest(g.project, g.state, 'мой ход')).trace.segments;
const block = (name: string, extra = {}) => ({ id: name, name, enabled: true, content: `текст ${name}`, ...extra });

it('глубина считается по переписке, записка OOC её не сдвигает и стоит вплотную к ходу', async () => {
  const g = game();
  g.state.oocNote = 'записка';
  g.state.authorNotes = [{ id: 'a', text: 'в хвост' }, { id: 'b', text: 'вглубь', depth: 2 }];
  const rp = defaultRpPreset();
  patch({ rpPreset: { ...rp, blocks: [...rp.blocks, block('D0', { injectDepth: 0 }), block('D1', { injectDepth: 1 }), block('D3', { injectDepth: 3 })] } });
  const req = await buildRequest(g.project, g.state, 'мой ход');
  const order = req.messages.map((m) => ['текст D0', 'текст D1', 'текст D3', 'вглубь', 'ход1', 'ответ1', 'ход2', 'ответ2', 'мой ход', 'записка', 'в хвост'].find((x) => m.content.includes(x))).filter(Boolean);
  expect(order).toEqual(['ход1', 'ответ1', 'текст D3', 'ход2', 'вглубь', 'ответ2', 'текст D1', 'записка', 'мой ход', 'текст D0', 'в хвост']);
});

it('карта запроса содержит ровно то, что уходит', async () => {
  const g = game();
  const req = await buildRequest(g.project, g.state, 'мой ход');
  const sent = [req.system, ...req.messages.map((m) => m.content)].join('\n');
  for (const s of req.trace.segments) expect(sent).toContain(s.content);
  expect(req.trace.segments.filter((s) => s.label === 'История').length).toBe(4);
});

it('порядок списка соблюдается и для ролей: system ниже user остаётся ниже', async () => {
  const rp = defaultRpPreset();
  const hist = rp.blocks.findIndex((b) => b.dynamic === 'history');
  const blocks = [...rp.blocks];
  blocks.splice(hist, 0, block('U', { role: 'user' }), block('S'));
  patch({ rpPreset: { ...rp, blocks } });
  const segs = await labels();
  const i = (l: string) => segs.findIndex((s) => s.label === l);
  expect(i('S')).toBe(i('U') + 1);
  expect(segs[i('S')].zone).toBe('before');
  expect(placeBlocks(blocks, false).get('S')).toBe('before');
});

it('стрелка перешагивает вставки «на глубине»', () => {
  const list = [block('a'), block('x', { injectDepth: 2 }), block('b')];
  expect(moveInFlow(list, 'a', 1).map((b) => b.id)).toEqual(['x', 'b', 'a']);
  expect(moveInFlow(list, 'b', 1)).toBe(list);
});

it('выключенное в списке не уходит', async () => {
  const g = game();
  g.state.oocNote = 'записка';
  g.state.authorNotes = [{ id: 'a', text: 'заметка' }];
  patch({ engineOff: ['ooc', 'notes', 'banwords', 'length', 'language', 'order', 'now', 'reminders'] });
  const text = JSON.stringify(await buildRequest(g.project, g.state, 'мой ход'));
  for (const s of ['записка', 'заметка', 'BANNED PHRASES', 'TURN LENGTH', 'Length:', 'LANGUAGE (auth', 'CONTEXT ORDER', 'STATE RIGHT NOW']) expect(text).not.toContain(s);
  expect(text).toContain('Reply with the story only');
});

it('план размышления не затирает свой префилл', async () => {
  const g = game();
  patch({ guidedThinking: true });
  expect((await buildRequest(g.project, g.state, 'х')).prefill).toBe('<thinking>\n');
  patch({ prefill: 'Хорошо:' });
  let req = await buildRequest(g.project, g.state, 'х');
  expect(req.prefill).toBe('Хорошо:');
  expect(req.trace.notes.some((n) => /План размышления/.test(n.what))).toBe(true);
  patch({ prefill: 'Хорошо:\n<thinking>' });
  req = await buildRequest(g.project, g.state, 'х');
  expect(req.prefill).toBe('Хорошо:\n<thinking>');
  expect(JSON.stringify(req.messages)).toContain('start the reply with one <thinking>');
});

it('кэш прижимает глубину к ходу и говорит об этом', async () => {
  const rp = defaultRpPreset();
  patch({ rpPreset: { ...rp, blocks: [...rp.blocks, block('D3', { injectDepth: 3 })] } });
  setCachePrompt(true);
  const g = game();
  expect((await buildRequest(g.project, g.state, 'х')).trace.notes.some((n) => n.what.includes('«D3» 3 → 1'))).toBe(true);
});

// ── Контроль модели ──
const sent: any[] = [];
function gateway(refuse: (b: any) => string | undefined) {
  sent.length = 0;
  vi.stubGlobal('fetch', async (_u: string, init: any) => {
    if (!init?.body) return new Response('', { status: 404 });
    const b = JSON.parse(init.body);
    sent.push(b);
    const why = refuse(b);
    if (why) return new Response(JSON.stringify({ error: { message: why } }), { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ок' } }] }), { status: 200 });
  });
}
const ask = (extra = {}) => runCompletion({ system: 's', messages: [{ role: 'user', content: 'u' }], temperature: 0.9, prefill: 'Хорошо:', trace: { segments: [], notes: [] }, ...extra });
const noPrefill = (b: any) => (b.messages.at(-1).role === 'assistant' ? 'Requests ending with a model turn are not supported' : undefined);
const last = () => useRequestTrace.getState().last!;

it('Gemini отказалась от префилла: он уходит просьбой, это видно в отчёте', async () => {
  gateway(noPrefill);
  expect(await ask()).toBe('ок');
  expect(sent.length).toBe(2);
  expect(sent[1].messages.at(-1).content).toContain('Хорошо:');
  expect(last().outcome).toBe('ok');
  expect(last().attempts.length).toBe(2);
  expect(last().sentNotes[0].what).toContain('просьбой');
  await ask();
  expect(sent.length).toBe(3);
});

it('отказ от префилла не поднимает ступень размышления', async () => {
  useConnection.getState().setConnection({ ...conn, model: 'glm-5.3' });
  gateway(noPrefill);
  await ask({ reasoningEffort: 'low' });
  await ask({ reasoningEffort: 'low' });
  expect(sent.map((b) => b.reasoning_effort)).toEqual(['low', 'low', 'low']);
});

it('«не менять мои настройки»: отказ виден, ничего не подменяется и не выучивается', async () => {
  useModelControl.setState({ strict: true, rules: {} });
  gateway((b) => ('temperature' in b ? "Unsupported parameter: 'temperature'" : undefined));
  await expect(ask()).rejects.toThrow(/Unsupported parameter/);
  expect(sent.length).toBe(1);
  await expect(ask({ onDelta: () => {} })).rejects.toThrow(/менять его движку запрещено/);
  expect(sent.length).toBe(2);
  expect(learnedAbout(connTarget(conn)).sampling).toBe(false);
  expect(last().outcome).toBe('error');
});

it('правило модели важнее выученного', async () => {
  gateway(() => undefined);
  useModelControl.getState().setRule(connTarget(conn), { prefill: 'never', sampling: 'never', effort: 'never' });
  await ask({ reasoningEffort: 'high' });
  expect(sent[0].messages.at(-1).role).toBe('user');
  expect('temperature' in sent[0] || 'reasoning_effort' in sent[0]).toBe(false);
  useModelControl.getState().setRule(connTarget(conn), { prefill: 'text', sampling: undefined, effort: 'always' });
  await ask({ reasoningEffort: 'none' });
  expect(sent[1].messages.at(-1).content).toContain('Begin your reply');
  expect(sent[1].temperature).toBe(0.9);
  expect(sent[1].reasoning_effort).toBe('none');
});

it('предпросмотр совпадает с тем, что уходит, и ничего не шлёт', async () => {
  gateway(() => undefined);
  const g = game();
  patch({ prefill: 'Хорошо:' });
  const p = await previewTurn(g.project, g.state, 'мой ход');
  expect(sent.length).toBe(0);
  expect(p.body.messages.at(-1)).toEqual({ role: 'assistant', content: 'Хорошо:' });
  expect(p.notes).toEqual([]);
});

it('свой пресет из файла переживает перезагрузку без чужих блоков', () => {
  const own = { id: 'p', name: 'Мой', blocks: [block('роль', { builtinKey: 'rp_identity' }), block('своё')] };
  const [back] = normalizeAltPresets(JSON.parse(JSON.stringify([importOwnPreset(own, 'rp')])));
  expect(back.preset.blocks.map((b) => b.name)).toEqual(['роль', 'своё']);
});

it('отказ от префилла в потоке чинится одним повтором, поток остаётся', async () => {
  sent.length = 0;
  vi.stubGlobal('fetch', async (_u: string, init: any) => {
    if (!init?.body) return new Response('', { status: 404 });
    const b = JSON.parse(init.body);
    sent.push(b);
    if (noPrefill(b)) return new Response(JSON.stringify({ error: { message: noPrefill(b) } }), { status: 400 });
    return new Response('data: {"choices":[{"delta":{"content":"ок"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  expect(await ask({ onDelta: () => {} })).toBe('ок');
  expect(sent.map((b) => b.stream)).toEqual([true, true]);
  expect(sent[1].messages.at(-1).content).toContain('Хорошо:');
});

it('в РП не уходит список ассетов новеллы; недостающий блок выключается галочкой', async () => {
  const g = game();
  const rp = defaultRpPreset();
  patch({ rpPreset: { ...rp, blocks: rp.blocks.filter((b) => b.dynamic !== 'state') } });
  let req = await buildRequest(g.project, g.state, 'х');
  expect(req.system).not.toContain('ASSET MANIFEST');
  expect(req.trace.notes.find((n) => n.what.startsWith('Добавлены блоки'))?.what).toContain('Статы и сцена');
  patch({ rpPreset: { ...rp, blocks: rp.blocks.map((b) => (b.dynamic === 'state' ? { ...b, enabled: false } : b)) } });
  req = await buildRequest(g.project, g.state, 'х');
  expect(req.trace.notes.some((n) => n.what.startsWith('Добавлены блоки'))).toBe(false);
});

// ── План размышления блоком пресета ──
const useOpenWorld = (edit: (b: any) => any = (b) => b) => {
  const preset = defaultOpenWorldPreset();
  preset.blocks = preset.blocks.map(edit);
  patch({ altRpPresets: normalizeAltPresets([{ id: 'ow', name: 'OW', source: 'omaya', mode: 'rp', preset }]), activeRpPreset: 'ow' });
};
const endOf = (r: any) => r.messages.at(-1).content as string;

it('план из пресета уходит в тегах даже думающей Gemini и собирает CHECK включённых блоков', async () => {
  useConnection.getState().setConnection({ ...conn, model: 'gemini-4-neon' });
  const g = game();
  useOpenWorld();
  let req = await buildRequest(g.project, g.state, 'х');
  expect(req.prefill).toBe('<thinking>\n');
  expect(endOf(req)).toMatch(/3\. BLIND SPOTS:[\s\S]*4\. ECHO:[\s\S]*KNOWLEDGE:[\s\S]*CLOSENESS:[\s\S]*DESIRE:[\s\S]*20\. CONFLICT:/);
  expect(endOf(req)).not.toMatch(/\{\{/);
  expect(req.system).not.toContain('CHECK:');
  expect(req.system).not.toContain('KNOWLEDGE: each fact');
  useOpenWorld((b) => (b.builtinKey === 'rp_ow_romance' ? { ...b, enabled: false } : b));
  req = await buildRequest(g.project, g.state, 'х');
  expect(endOf(req)).not.toContain('CLOSENESS');
  expect(endOf(req)).toContain('19. CONFLICT:');
  // Выключенный блок плана важнее общей настройки.
  patch({ guidedThinking: true });
  useOpenWorld((b) => (b.builtinKey === 'rp_thinking_plan' ? { ...b, enabled: false } : b));
  req = await buildRequest(g.project, g.state, 'х');
  expect(req.prefill).toBeUndefined();
  expect(endOf(req)).not.toContain('CONFLICT');
  patch({ activeRpPreset: '', altRpPresets: [] });
});

it('модель без префилла просят начать с <thinking> последней строкой запроса', async () => {
  gateway(() => undefined);
  useModelControl.getState().setRule(connTarget(conn), { prefill: 'text' });
  await ask({ prefill: '<thinking>\n' });
  expect(sent[0].messages.at(-1).role).toBe('user');
  expect(sent[0].messages.at(-1).content).toMatch(/first characters of your reply are <thinking>[^\n]*$/);
});

it('CHECK своего блока попадает и в план, собранный движком', async () => {
  const rp = defaultRpPreset();
  patch({ guidedThinking: true, rpPreset: { ...rp, blocks: [block('мой', { content: 'Правило.\nCHECK: MINE: проверь' }), ...rp.blocks] } });
  const g = game();
  const req = await buildRequest(g.project, g.state, 'х');
  expect(endOf(req)).toMatch(/\d+\. MINE: проверь/);
  expect(req.system).toContain('Правило.');
  expect(req.system).not.toContain('MINE');
});

it('правленая первая версия «Открытого мира» остаётся как была', () => {
  const v1 = { id: 'p', name: 'Открытый мир (реал-лайф)', blocks: [block('core', { builtinKey: 'rp_ow_core', content: 'моя правка' })] };
  expect(isOpenWorldV1(v1) && !isUntouchedV1(v1)).toBe(true);
  const [back] = normalizeAltPresets([{ id: 'a', name: v1.name, source: 'omaya', mode: 'rp', preset: v1 }]);
  expect(back.preset.blocks.map((b) => b.content)).toEqual(['моя правка']);
  expect(back.name).toContain('прежний');
});

it('«Сюжет не ждёт игрока»: ничто в запросе не просит паузы под ход; старые тексты обновляются', async () => {
  const g = game();
  useOpenWorld();
  let all = JSON.stringify(await buildRequest(g.project, g.state, 'х'));
  for (const s of ['room to respond', 'Stop at their move', 'can answer.']) expect(all).not.toContain(s);
  expect(all).toContain('do not wait for the player');
  useOpenWorld((b) => (b.builtinKey === 'rp_ow_drive' ? { ...b, enabled: false } : b));
  all = JSON.stringify(await buildRequest(g.project, g.state, 'х'));
  expect(all).toContain('Stop at their move');
  expect(all).not.toContain('ENDING:');
  // Сохранённый пресет прошлой сборки: блоков нет, один текст прежний, другой правлен.
  const p = defaultOpenWorldPreset();
  const was = (openWorldBlockContent('rp_no_impersonation') ?? '').replace(/^- Do not append choices.*$/m, '- End at a natural beat with room to respond. Do not append choices, player questions, recaps, or prompts for the next move. In-character questions are fine when natural.');
  p.blocks = p.blocks
    .filter((b) => b.builtinKey !== 'rp_ow_drive' && b.builtinKey !== 'rp_ow_psyche')
    .map((b) => (b.builtinKey === 'rp_no_impersonation' ? { ...b, content: was } : b.builtinKey === 'rp_ow_dialogue' ? { ...b, content: 'моё' } : b));
  const [back] = normalizeAltPresets([{ id: 'a', name: p.name, source: 'omaya', mode: 'rp', preset: p }]);
  const want = defaultOpenWorldPreset().blocks.map((b) => (b.builtinKey === 'rp_ow_dialogue' ? 'моё' : b.content));
  expect(back.preset.blocks.map((b) => b.content)).toEqual(want);
  patch({ activeRpPreset: '', altRpPresets: [] });
});

it('выдумка управляется галочками: выключены лор и НПС — о них нет ни слова', async () => {
  const g = game();
  useOpenWorld((b) => (['rp_ow_worldgen', 'rp_ow_npc'].includes(b.builtinKey) ? { ...b, enabled: false } : b));
  const all = JSON.stringify(await buildRequest(g.project, g.state, 'х'));
  for (const s of ['LORE:', 'NEW FACE', 'of your own invention', 'every new person', 'World building', 'New people.']) expect(all).not.toContain(s);
  patch({ activeRpPreset: '', altRpPresets: [] });
});

it('отношения: реалистично или легко, вместе не бывают, без обоих правил о темпе нет; режим не трогают', async () => {
  const g = game();
  const fresh = defaultOpenWorldPreset().blocks;
  const id = (k: string) => fresh.find((b) => b.builtinKey === k)!.id;
  const on = (bs: typeof fresh) => ['rp_ow_romance', 'rp_ow_romance_easy', 'rp_ow_real'].map((k) => bs.find((b) => b.builtinKey === k)!.enabled);
  const text = async (bs: typeof fresh) => {
    useOpenWorld((b) => ({ ...b, enabled: bs.find((x) => x.builtinKey === b.builtinKey)!.enabled }));
    return JSON.stringify(await buildRequest(g.project, g.state, 'х'));
  };
  expect(on(fresh)).toEqual([true, false, true]);
  const easy = toggleBlock(fresh, id('rp_ow_romance_easy'), true);
  expect(on(easy)).toEqual([false, true, true]);
  const none = toggleBlock(easy, id('rp_ow_romance_easy'), false);
  expect(on(none)).toEqual([false, false, true]);
  expect(on(toggleBlock(easy, id('rp_ow_chill'), true))).toEqual([false, true, false]);
  const marks = { real: ['RELATIONSHIPS: REALISTIC', '. CLOSENESS:', 'never frozen'], easy: ['RELATIONSHIPS: EASY', '. SPARK:', 'coldness as a test, worship'] };
  let all = await text(fresh);
  for (const s of marks.real) expect(all).toContain(s);
  for (const s of marks.easy) expect(all).not.toContain(s);
  expect(all).toContain('. LEAD:');
  all = await text(easy);
  for (const s of marks.easy) expect(all).toContain(s);
  for (const s of marks.real) expect(all).not.toContain(s);
  all = await text(none);
  for (const s of [...marks.real, ...marks.easy]) expect(all).not.toContain(s);
  patch({ activeRpPreset: '', altRpPresets: [] });
});

it('графичные описания: выключены по умолчанию, включается отдельно от режима и отношений', async () => {
  const g = game();
  const marks = ['Graphic description.', '. GRAPHIC:', 'lists of organs'];
  useOpenWorld();
  let all = JSON.stringify(await buildRequest(g.project, g.state, 'х'));
  for (const s of marks) expect(all).not.toContain(s);
  const fresh = defaultOpenWorldPreset().blocks;
  const id = (k: string) => fresh.find((b) => b.builtinKey === k)!.id;
  const mix = toggleBlock(toggleBlock(fresh, id('rp_ow_gore'), true), id('rp_ow_romance_easy'), true);
  useOpenWorld((b) => ({ ...b, enabled: mix.find((x) => x.builtinKey === b.builtinKey)!.enabled }));
  all = JSON.stringify(await buildRequest(g.project, g.state, 'х'));
  for (const s of [...marks, 'WORLD TONE: REALISM', 'RELATIONSHIPS: EASY']) expect(all).toContain(s);
  patch({ activeRpPreset: '', altRpPresets: [] });
});

it('знания: слепые зоны проверяются до реплик, граница — последнее напоминание, записи движка подписаны', async () => {
  const g = game();
  g.state.gm.events = [{ id: 'e', turn: 1, summary: 'Мира призналась Лене', chars: ['Мира', 'Лена'], level: 'key' } as any];
  useOpenWorld();
  const req = await buildRequest(g.project, g.state, 'х');
  const end = endOf(req);
  expect(req.system).toContain('THEY DO NOT KNOW IT');
  expect(req.system).not.toMatch(/CHECK( FIRST)?:/);
  expect(end.indexOf('BLIND SPOTS:')).toBeLessThan(end.indexOf('VOICE:'));
  expect(end.indexOf('Knowledge, above all of these')).toBeGreaterThan(end.indexOf("The story runs through the player's character"));
  const all = JSON.stringify(req);
  expect(all).toMatch(/others know of it only if told\):\\+n- [^\n]*Мира призналась Лене \(Мира, Лена\)/);
  expect(all).toContain('nobody in the story has read them');
  useOpenWorld((b) => (b.builtinKey === 'rp_info_hygiene' ? { ...b, enabled: false } : b));
  const off = JSON.stringify(await buildRequest(g.project, g.state, 'х'));
  for (const s of ['BLIND SPOTS', 'Knowledge, above all']) expect(off).not.toContain(s);
  patch({ activeRpPreset: '', altRpPresets: [] });
});

const keyed = (bs: any[], k: string) => bs.find((b) => b.builtinKey === k)!;
const flip = (bs: any[], k: string, on = true) => toggleBlock(bs, keyed(bs, k).id, on);
const sentWith = async (bs: any[]) => {
  const g = game();
  patch({ altRpPresets: normalizeAltPresets([{ id: 'ow', name: 'OW', source: 'omaya', mode: 'rp', preset: { id: 'p', name: 'OW', blocks: bs } }]), activeRpPreset: 'ow' });
  const req = await buildRequest(g.project, g.state, 'х');
  patch({ activeRpPreset: '', altRpPresets: [] });
  return { end: endOf(req), all: JSON.stringify(req) };
};
const active = (bs: any[]) => ({ tone: bs.filter((b) => b.enabled && toneName(b)).map((b) => b.builtinKey ?? b.id), genres: activeGenres(bs).map((b) => b.builtinKey ?? b.id) });

it('тон один, жанров до двух, и всё это уходит вместе', async () => {
  let bs: any[] = defaultOpenWorldPreset().blocks;
  expect(active(bs)).toEqual({ tone: ['rp_ow_real'], genres: [] });
  bs = flip(flip(flip(bs, 'rp_ow_grey'), 'rp_ow_g_comedy'), 'rp_ow_smut');
  expect(active(bs)).toEqual({ tone: ['rp_ow_grey'], genres: ['rp_ow_g_comedy', 'rp_ow_smut'] });
  let r = await sentWith(bs);
  expect(r.end).toContain('ON now: WORLD TONE: CRUEL WORLD; GENRE: COMEDY (main), SMUT (second)');
  for (const s of ['. EDGE:', '. FUNNY:', '. HEAT:', '. CLOSENESS:', 'black humour']) expect(r.all).toContain(s);
  for (const s of ['. ODDS:', '. EASE:', 'WORLD TONE: REALISM']) expect(r.all).not.toContain(s);
  bs = swapGenres(bs);
  expect(active(bs).genres).toEqual(['rp_ow_smut', 'rp_ow_g_comedy']);
  // Третий встаёт на место второго; выключили главный — второй становится главным.
  bs = flip(bs, 'rp_ow_g_thriller');
  expect(active(bs).genres).toEqual(['rp_ow_smut', 'rp_ow_g_thriller']);
  bs = flip(bs, 'rp_ow_smut', false);
  expect((await sentWith(bs)).end).toContain('GENRE: THRILLER.');
  expect(active(toggleGenre(bs, null)).genres).toEqual([]);
  // Лишний жанр, включённый в файле руками, модели не уходит.
  const three = bs.map((b) => (['rp_ow_g_comedy', 'rp_ow_g_drama', 'rp_ow_g_horror'].includes(b.builtinKey) ? { ...b, enabled: true, second: undefined } : b));
  r = await sentWith(three);
  expect(new Set(r.all.match(/GENRE: [A-Z ]+ — ON/g))).toEqual(new Set(['GENRE: DRAMA — ON', 'GENRE: COMEDY — ON']));
});

it('в каждом жанре сказано, каким он бывает при каждом тоне; свой тон и жанр узнаются', async () => {
  const genres = defaultOpenWorldPreset().blocks.filter((b) => genreName(b));
  expect(genres).toHaveLength(11);
  for (const b of genres) expect(b.content).toMatch(/- Tone: CHILL [\s\S]*REALISM[\s\S]*CRUEL WORLD[\s\S]*\nCHECK: /);
  const own = [
    { id: 'noir', name: 'Нуар', enabled: false, content: 'SIMULATION MODE: NOIR\nSIMULATE: дождь.' },
    { id: 'heist', name: 'Ограбление', enabled: false, content: 'GENRE: HEIST — ON.\nSIMULATE: план.' },
    { id: 'alien', name: 'Чужой', enabled: true, content: 'Genre: fantasy' },
  ];
  const bs = toggleBlock(toggleBlock([...defaultOpenWorldPreset().blocks, ...own], 'noir', true), 'heist', true);
  expect(active(bs)).toEqual({ tone: ['noir'], genres: ['heist'] });
  expect((await sentWith(bs)).end).toContain('WORLD TONE: NOIR; GENRE: HEIST');
});

it('старые режимы переходят в тон и жанр один раз, правки текста целы', () => {
  const load = (blocks: any[]) => normalizeAltPresets([{ id: 'a', name: 'OW', source: 'omaya', mode: 'rp', preset: { id: 'p', name: 'OW', blocks } }])[0].preset.blocks;
  const before = (mode: string | null, edit = (b: any) => b) =>
    defaultOpenWorldPreset()
      .blocks.filter((b) => !b.builtinKey?.startsWith('rp_ow_g_'))
      .map((b) => (toneName(b) || genreName(b) ? { ...b, enabled: b.builtinKey === mode } : b))
      .map(edit);
  const easy = (bs: any[]) => [keyed(bs, 'rp_ow_romance').enabled, keyed(bs, 'rp_ow_romance_easy').enabled];
  const want: [string | null, string, string[], boolean[]][] = [
    ['rp_ow_grey', 'rp_ow_grey', [], [true, false]],
    ['rp_ow_real', 'rp_ow_real', [], [true, false]],
    ['rp_ow_light', 'rp_ow_real', ['rp_ow_light'], [true, false]],
    ['rp_ow_smut', 'rp_ow_chill', ['rp_ow_smut'], [false, true]],
    ['rp_ow_chill', 'rp_ow_chill', [], [false, true]],
    [null, 'rp_ow_real', [], [true, false]],
  ];
  for (const [mode, tone, genres, pace] of want) {
    const bs = load(before(mode));
    expect(active(bs)).toEqual({ tone: [tone], genres });
    expect(easy(bs)).toEqual(pace);
  }
  const mine = 'SIMULATION MODE: SMUT — ON.\nмоя правка';
  let bs = load(before('rp_ow_smut', (b) => (b.builtinKey === 'rp_ow_smut' ? { ...b, content: mine } : b)));
  expect(keyed(bs, 'rp_ow_smut').content).toBe(mine);
  expect(active(bs).genres).toEqual(['rp_ow_smut']);
  // Второй раз переход не случается: выбор автора, в том числе второй жанр, остаётся.
  bs = flip(flip(flip(bs, 'rp_ow_grey'), 'rp_ow_g_horror'), 'rp_ow_romance');
  const again = load(JSON.parse(JSON.stringify(swapGenres(bs))));
  expect(active(again)).toEqual({ tone: ['rp_ow_grey'], genres: ['rp_ow_g_horror', 'rp_ow_smut'] });
  expect(easy(again)).toEqual([true, false]);
});
