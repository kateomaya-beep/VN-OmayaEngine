import type { Project, PromptBlockLike } from '../shared/types';
import { getPresetSettings, type PresetSettings } from './presetSettings';
import { openWorldBlockContent } from './openWorldPreset';

// ЯЗЫК ИСТОРИИ. Раньше он был один на всё приложение: включил английский для новой
// ролки, и на него переезжали все идущие. Теперь язык записан в самой истории. У старых
// записи нет, для них по-прежнему действует прежняя общая настройка, и меняться ей
// больше негде: переключатель правит открытую историю или язык НОВЫХ.

export type StoryLanguage = 'ru' | 'en';

export const storyLanguage = (project?: Pick<Project, 'storyLanguage'> | null, ps: PresetSettings = getPresetSettings()): StoryLanguage =>
  project?.storyLanguage ?? (ps.narrativeLanguage === 'en' ? 'en' : 'ru');

/** Настройки с языком этой истории — для мест, которые читают его из настроек. */
export function withStoryLanguage(ps: PresetSettings, project?: Pick<Project, 'storyLanguage'> | null): PresetSettings {
  const narrativeLanguage = storyLanguage(project, ps);
  return narrativeLanguage === ps.narrativeLanguage ? ps : { ...ps, narrativeLanguage };
}

// ── Английские правила ──
// Пресет остаётся один, русский. При сборке английского запроса в нём меняются только
// места, привязанные к русскому. Замена по фразам, а не целыми блоками: правленый автором
// блок сохраняет правки. Уровень языка нигде не упоминается: пишем как для носителя.

export const ENGLISH_PROSE = `SIMULATE: contemporary English fiction by a native author, never a translation from Russian. Idiomatic syntax, strong plain verbs, phrasal verbs and idioms where people really use them. Contractions in speech and, where it suits the voice, in narration. In dialogue each speaker's age, background, region, job, mood and own voice: fragments, slang, swearing, half-finished lines. "Said", or an action, or no tag at all. One steady tense, register and variety of English (British or American, by setting).
AVOID: Russian word order and calques, missing or stray articles, patronymics and forms of address that English has no use for; florid description, stacked adjectives and adverbs, participle openings in a row, constant commentary on emotions. Stock English lines: "a breath they didn't know they were holding", "couldn't help but", "sent shivers down", "eyes darkened", "voice barely above a whisper", "something shifted", "a mix of X and Y", "a testament to".`;

const PHRASES: [string, string][] = [
  ['contemporary, grounded fiction in Russian unless the world says otherwise', 'contemporary, grounded fiction in English'],
  ['natural contemporary Russian (or the established story language), with the words and syntax people really use', 'natural contemporary English, with the words and syntax people really use'],
  ['AVOID: literal English calques, florid', 'AVOID: calques from Russian, florid'],
  ['Виктор, Марк, Алекс, Елена, Алина, Кросс, Блэквуд, Стерлинг, Воронов, Волков, Соколов, доктор Чен; Victor', 'Victor'],
  ['«…» in Russian, "…" in English', '"…", double quotes'],
  ['(«…«…»…»)', '("…"…"…")'],
  ['«страшное зрелище»', '"a horrible sight"'],
  ['«Ну, что будем делать?», «Что скажешь?», «Ты идёшь?»', '"So, what do we do?", "What do you say?", "You coming?"'],
  ['(«хочешь, я…?», «скажи, если что»)', '("want me to…?", "let me know if you need anything")'],
  ['«ты не такая, как все», «только ты меня поняла», «с тобой я настоящий», «ты меня изменила», «я никогда такого не чувствовал»', '"you\'re not like the others", "you\'re the only one who gets me", "I can be myself with you", "you changed me", "I\'ve never felt this way"'],
  ['«ты не такая, как все», «только ты меня поняла»', '"you\'re not like the others", "you\'re the only one who gets me"'],
  ['«ты не такая, как все»', '"you\'re not like the others"'],
  ['FORMAT: «» quotes', 'FORMAT: "double quotes"'],
];
/** Для теста: каждая фраза должна находиться в исходных текстах, иначе замена устарела. */
export const RUSSIAN_PHRASES = PHRASES.map(([ru]) => ru);

export function toEnglishRules(text: string): string {
  let t = text;
  for (const [ru, en] of PHRASES) if (t.includes(ru)) t = t.split(ru).join(en);
  return t;
}

/** Блоки пресета для английской истории. swap — пары «eng.» / «rus.» чужих пресетов. */
export function englishBlocks<T extends PromptBlockLike>(blocks: T[]): T[] {
  const key = (name: string) => name.replace(/\b(eng|rus)\.\s*$/i, '').replace(/[.:]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const isRu = (b: T) => /\brus\.\s*$/i.test(b.name);
  const isEn = (b: T) => /\beng\.\s*$/i.test(b.name);
  const pairs = new Set(blocks.filter((b) => isRu(b) && b.enabled && blocks.some((x) => isEn(x) && key(x.name) === key(b.name))).map((b) => key(b.name)));
  return blocks.map((b) => {
    const enabled = pairs.has(key(b.name)) ? (isRu(b) ? false : isEn(b) ? true : b.enabled) : b.enabled;
    const content = ownsEnglishProse(b) ? `Language.\n${ENGLISH_PROSE}` : toEnglishRules(b.content);
    return enabled === b.enabled && content === b.content ? b : { ...b, enabled, content };
  });
}

/** Нетронутый блок «Язык» «Открытого мира»: для английского он заменяется целиком. */
export const ownsEnglishProse = (b: PromptBlockLike) => b.builtinKey === 'rp_language' && b.content === openWorldBlockContent('rp_language');

export const ENGLISH_LANGUAGE_RULE =
  ' Earlier scenes, cards, memory and the player\'s move may be in Russian: take the facts from them and write on in English. ' +
  'A name given in Cyrillic is written in Latin letters in the story, always spelled the same way; in service data keep the name exactly as the cards have it.';
