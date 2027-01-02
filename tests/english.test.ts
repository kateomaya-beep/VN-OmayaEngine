import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildRequest } from '../src/ai/promptBuilder';
import { defaultOpenWorldPreset } from '../src/ai/openWorldPreset';
import { defaultRpPreset } from '../src/ai/rpPreset';
import { defaultLocalPreset } from '../src/ai/localPreset';
import { composeThinkingPlan } from '../src/ai/thinkingPlan';
import { normalizeAltPresets } from '../src/ai/altPresets';
import { usePresetSettings } from '../src/ai/presetSettings';
import { useConnection } from '../src/ai/connection';
import { setApiKey } from '../src/ai/keys';
import { englishBlocks, RUSSIAN_PHRASES, storyLanguage, toEnglishRules } from '../src/ai/storyLanguage';
import { checkEnglish, findEntry, LANG_KEY_ROLE, lookup, sentenceAround, useLangConnection, wordAt } from '../src/ai/langHelp';
import { keepWords, keptWords, mergeWords } from '../src/storage/dictionary';
import { exportProjectZip } from '../src/storage/zip';
import { mentionsMinor } from '../src/ai/standin';
import { createEmptyProject, initialRuntimeState, normalizeProject } from '../src/shared/factory';
import JSZip from 'jszip';

vi.mock('../src/storage/db', async (orig) => ({ ...(await orig<typeof import('../src/storage/db')>()), listSaves: async () => [] }));

const patch = (p: any) => usePresetSettings.getState().patch(p);
beforeEach(() => {
  useConnection.getState().setConnection({ provider: 'openai-compatible', baseUrl: 'https://gw.test/v1', model: 'some-model' });
  patch({ narrativeLanguage: 'ru', newStoryLanguage: undefined, rpPreset: defaultRpPreset(), altRpPresets: [], activeRpPreset: '', guidedThinking: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function game(lang?: 'ru' | 'en') {
  const project = createEmptyProject('Ролка');
  project.mode = 'rp';
  project.storyLanguage = lang;
  const state = initialRuntimeState(project);
  state.history = [{ role: 'user', content: 'ход' }, { role: 'assistant', content: 'ответ' }];
  return { project, state };
}
const openWorld = (edit = (b: any) => b) => {
  const preset = defaultOpenWorldPreset();
  preset.blocks = preset.blocks.map(edit);
  patch({ altRpPresets: normalizeAltPresets([{ id: 'ow', name: 'OW', source: 'omaya', mode: 'rp', preset }]), activeRpPreset: 'ow' });
};
const send = async (g: ReturnType<typeof game>) => {
  // В запросе есть бросок кубика («пульс»): иначе два одинаковых запроса различались бы.
  let n = 0;
  const dice = vi.spyOn(Math, 'random').mockImplementation(() => (n = (n * 16807 + 11) % 2147483647) / 2147483647);
  const r = await buildRequest(g.project, g.state, 'мой ход');
  dice.mockRestore();
  return [r.system, ...r.messages.map((m) => m.content)].join('\n\n');
};

it('язык свой у каждой истории: новый выбор не трогает начатые', async () => {
  openWorld();
  const old = game();
  const before = await send(old);
  patch({ newStoryLanguage: 'en' });
  expect(storyLanguage(old.project)).toBe('ru');
  expect(await send(old)).toBe(before);
  expect(await send(game('ru'))).toBe(before);
  // Кто играл по-английски через прежнюю общую настройку, так и остаётся на английском.
  patch({ narrativeLanguage: 'en' });
  expect(storyLanguage(old.project)).toBe('en');
  expect(storyLanguage(game('ru').project)).toBe('ru');
  expect(normalizeProject({ ...old.project, storyLanguage: 'en' }).storyLanguage).toBe('en');
  expect(normalizeProject({ ...old.project, storyLanguage: 'xx' }).storyLanguage).toBeUndefined();
});

it('русский запрос: блоки уходят дословно, английских правил нет', async () => {
  openWorld();
  const all = await send(game('ru'));
  const sent = all.replace(/\s+/g, ' ');
  for (const b of defaultOpenWorldPreset().blocks.filter((x) => x.enabled && x.content && !x.dynamic && x.builtinKey !== 'rp_ow_relay' && x.builtinKey !== 'rp_thinking_plan')) {
    const text = b.content.split('\n').filter((l) => !/^CHECK/.test(l) && !/\{\{/.test(l));
    for (const line of text) expect(sent).toContain(line.trim().replace(/\s+/g, ' '));
  }
  expect(all).toContain('all story text in Russian (русский)');
  for (const s of ['contemporary English fiction', 'ENGLISH STYLE', 'whole reply in natural English']) expect(all).not.toContain(s);
});

it('английский запрос: к русскому ничто не тянет, правки блоков целы', async () => {
  openWorld((b) => (b.builtinKey === 'rp_anti_slop' ? { ...b, content: b.content + '\nМОЯ ПРАВКА' } : { ...b, enabled: b.builtinKey === 'rp_ow_relay' ? b.enabled : true }));
  const all = await send(game('en'));
  for (const s of ['all story text in English', 'contemporary English fiction', 'whole reply in natural English', 'МОЯ ПРАВКА']) expect(all).toContain(s);
  for (const s of ['fiction in Russian', 'contemporary Russian', 'RUSSIAN STYLE', 'Виктор', 'ты не такая', 'in Russian, "']) expect(all).not.toContain(s);
  expect(all).not.toMatch(/\b(A1|A2|B1|B2|C1|C2|beginner|intermediate|simple English|language level|learner)\b/i);
  // Сам пресет не изменился.
  expect(usePresetSettings.getState().settings.altRpPresets[0].preset.blocks.find((b) => b.builtinKey === 'rp_language')!.content).toContain('natural contemporary Russian');
  // Блок «Язык» правлен автором: остаётся его текст, английские правила добавляет движок.
  openWorld((b) => (b.builtinKey === 'rp_language' ? { ...b, content: 'Пиши сочно.' } : b));
  const own = await send(game('en'));
  expect(own).toContain('Пиши сочно.');
  expect(own).toContain('ENGLISH STYLE');
});

it('стандартный пресет тоже пишет по-английски; фразы для замены не устарели', async () => {
  const all = await send(game('en'));
  expect(all).toContain('ENGLISH STYLE');
  expect(all).not.toMatch(/in Russian, "|FORMAT: «»/);
  const src = [...defaultOpenWorldPreset().blocks, ...defaultRpPreset().blocks, ...defaultLocalPreset().blocks].map((b) => b.content).join('\n') +
    composeThinkingPlan({ mode: 'rp', profile: 'universal', blocks: defaultRpPreset().blocks, banWords: true, compact: true } as any);
  // «…не такая, как все» само по себе стоит только в напоминании у хода.
  for (const p of RUSSIAN_PHRASES) expect(src).toContain(p);
  // «Жанр: …» — имя блока, не текст истории.
  expect(toEnglishRules(src).replace(/«Жанр: …»/g, '')).not.toMatch(/[А-Яа-яё]{3,}.*»/);
});

it('пары eng. / rus. чужого пресета переключаются только в запросе', () => {
  const b = (name: string, enabled: boolean) => ({ id: name, name, enabled, content: name });
  const list = [b('⚖︎ eng.', false), b('⚖︎ rus.', true), b('другое', true), b('стоп rus.', true)];
  expect(englishBlocks(list).map((x) => x.enabled)).toEqual([true, false, true, true]);
  expect(list[1].enabled).toBe(true);
});

it('слово и предложение находятся по месту нажатия', () => {
  const t = 'Mr. Hale shrugged. "I can\'t—don\'t ask," she said, half-asleep. Дальше.';
  const at = (s: string, d = 1) => wordAt(t, t.indexOf(s) + d)?.word;
  expect([at('Hale'), at("can't", 4), at("don't"), at('half-asleep', 6)]).toEqual(['Hale', "can't", "don't", 'half-asleep']);
  expect(at('Дальше', 3)).toBeUndefined();
  const w = wordAt(t, t.indexOf('Hale'))!;
  expect(sentenceAround(t, w.start, w.end)).toBe('Mr. Hale shrugged.');
  const s = wordAt(t, t.indexOf('she'))!;
  expect(sentenceAround(t, s.start, s.end)).toContain('"I can\'t—don\'t ask," she said, half-asleep.');
});

const gateway = (answer: unknown) => {
  const sent: any[] = [];
  vi.stubGlobal('fetch', async (url: string, init: any) => {
    if (!init?.body) return new Response('', { status: 404 });
    sent.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    return new Response(JSON.stringify({ choices: [{ message: { content: '```json\n' + JSON.stringify(answer) + '\n```' } }] }), { status: 200 });
  });
  return sent;
};

it('перевод идёт своей моделью и ключом, повтор в той же фразе без запроса', async () => {
  useLangConnection.getState().set({ enabled: true, conn: { provider: 'openai-compatible', baseUrl: 'https://cheap.test/v1', model: 'cheap' } });
  setApiKey(LANG_KEY_ROLE, 'k2');
  const sent = gateway({ ipa: '/left/', translation: 'ушла', base: 'leave', note: '' });
  const q = { kind: 'word' as const, text: 'left', sentence: 'She left.', context: 'She left.' };
  const [a, b] = await Promise.all([lookup(q), lookup(q)]);
  expect(a).toBe(b);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ body: { model: 'cheap' }, auth: 'Bearer k2' });
  expect(sent[0].url).toContain('cheap.test');
  expect(a).toMatchObject({ text: 'left', ipa: '/left/', translation: 'ушла', base: 'leave', sentence: 'She left.' });
  expect(findEntry([a], { ...q, text: 'Left' })).toBe(a);
  expect(findEntry([a], { ...q, sentence: 'Turn left.' })).toBeUndefined();
  useLangConnection.getState().set({ enabled: false });
});

it('проверка: команда возвращается на место, в запрос рассказчика ничего не попадает', async () => {
  const sent = gateway({ corrected: 'I went home.', notes: ['go → went: прошедшее время'] });
  const r = await checkEnglish('/ooc I go home yesterday.', 'Where were you?');
  expect(r).toMatchObject({ corrected: '/ooc I went home.', notes: ['go → went: прошедшее время'] });
  expect(JSON.stringify(sent[0].body)).not.toContain('/ooc');
  vi.unstubAllGlobals();
  const g = game('en');
  const clean = await send(g);
  g.project.dictionary = [{ id: 'w1', kind: 'word', text: 'zzword', sentence: 'zzsentence', translation: 'ззперевод', at: 1 }];
  expect(await send(g)).toBe(clean);
});

it('словарик: нормализация, архив с прогрессом, слова удалённой истории', async () => {
  const w = { id: 'w1', kind: 'word', text: 'left', sentence: 'She left.', translation: 'ушла', ipa: '/left/', at: 5 } as const;
  const p = normalizeProject({ ...createEmptyProject('А'), dictionary: [w, { id: 'x' }, null] });
  expect(p.dictionary).toEqual([w]);
  const inZip = async (includeProgress: boolean) => {
    const blob = await exportProjectZip(p, { includeProgress });
    return JSON.parse(await (await JSZip.loadAsync(await blob.arrayBuffer())).file('project.json')!.async('string')).dictionary;
  };
  expect(await inZip(false)).toBeUndefined();
  expect(await inZip(true)).toEqual([w]);
  keepWords(p);
  keepWords(p);
  expect(keptWords()).toEqual([{ ...w, story: 'А' }]);
  expect(mergeWords([{ ...w, story: 'Копия' }], keptWords())).toHaveLength(1);
});

it('возраст в английских карточках и сценах виден сменщику', () => {
  for (const s of ['She is seventeen.', "He's 16, maybe.", 'a seventeen-year-old', 'a high school student', 'two schoolgirls']) expect(mentionsMinor(s)).toBe(true);
  for (const s of ["She's 5 minutes late.", 'He is 27.', 'They went to high school together.', 'twenty-one-year-old']) expect(mentionsMinor(s)).toBe(false);
});
