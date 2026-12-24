import { create } from 'zustand';
import type { ApiConnection, LlmMessage, Project, RuntimeState, TurnWriter } from '../shared/types';
import { getConnection } from './connection';
import { parseRpResponse, storyText } from './rpResponse';

// СМЕНЩИК — вторая модель рассказчика для взрослых сцен. Основная ведёт историю, а
// сцену, которую она писать не станет, берёт сменщик: своё подключение, свои правила,
// тот же пресет, мир и история. Кто пишет ход, решает движок по словам в реплике
// игрока и последнем ответе — без лишнего запроса к модели и без задержки.

export const STANDIN_KEY_ROLE = 'standin';
const LS_KEY = 'nf_standin';

/** replace — ход сразу пишет сменщик; draft — основная пишет черновик, сменщик доводит. */
export type StandinWay = 'replace' | 'draft';
/** Ручной выбор в игре: на время вкладки, в настройки не пишется. */
export type WriterChoice = 'auto' | 'main' | 'standin';

export interface StandinConfig {
  enabled: boolean;
  conn: ApiConnection;
  way: StandinWay;
  /** Правила игрока только для сменщика. */
  prompt: string;
  /** Свои слова-сигналы, через запятую. */
  words: string;
  /** Основная отказалась писать — передать ход сменщику. */
  onRefusal: boolean;
  /** Вместо текста таких сцен основная видит одну нейтральную строку. */
  hide: boolean;
  /** Бюджет контекста сменщика; пусто — как у основной. */
  contextBudget?: number;
}

const DEFAULT: StandinConfig = { enabled: false, conn: { provider: 'openai-compatible', baseUrl: '' }, way: 'replace', prompt: '', words: '', onRefusal: true, hide: true };

function load(): StandinConfig {
  try {
    const v = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (!v || typeof v !== 'object') return DEFAULT;
    const str = (x: unknown) => (typeof x === 'string' ? x : '');
    return {
      enabled: v.enabled === true,
      conn: {
        provider: v.conn?.provider === 'anthropic' ? 'anthropic' : 'openai-compatible',
        baseUrl: str(v.conn?.baseUrl),
        model: str(v.conn?.model) || undefined,
        availableModels: Array.isArray(v.conn?.availableModels) ? v.conn.availableModels.filter((x: unknown) => typeof x === 'string') : undefined,
      },
      way: v.way === 'draft' ? 'draft' : 'replace',
      prompt: str(v.prompt),
      words: str(v.words),
      onRefusal: v.onRefusal !== false,
      hide: v.hide !== false,
      contextBudget: Number(v.contextBudget) > 0 ? Number(v.contextBudget) : undefined,
    };
  } catch {
    return DEFAULT;
  }
}

interface Store extends StandinConfig {
  choice: WriterChoice;
  /** Кто пишет прямо сейчас — для строки «думает…». */
  now: string | null;
  set: (p: Partial<StandinConfig>) => void;
}

export const useStandin = create<Store>((set, get) => ({
  ...load(),
  choice: 'auto',
  now: null,
  set: (p) => {
    set(p);
    const { enabled, conn, way, prompt, words, onRefusal, hide, contextBudget } = get();
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({ enabled, conn, way, prompt, words, onRefusal, hide, contextBudget }));
    } catch {
      /* ignore */
    }
  },
}));

/** Сменщик, если он включён и настроен. */
export function standinConnection(): { conn: ApiConnection; keyRole: string } | undefined {
  const s = useStandin.getState();
  return s.enabled && s.conn.baseUrl && s.conn.model ? { conn: s.conn, keyRole: STANDIN_KEY_ROLE } : undefined;
}

// ── Накал сцены ──────────────────────────────────────────────────────────────
// Корни слов: явные весят 3, намёки — 1, каждый корень считается один раз. Мата здесь
// нет нарочно: ругаются и вне постели.
const STRONG = /^(секс(?!олог|уальн)|трах(н|а[лтею])|минет|куннилинг|оргазм|клитор|вагин|влагалищ|пенис|эрекци|мастурб|дроч|презерватив|промежност|sex$|orgasm|clit|vagina|penis|erection|blowjob|cunniling|masturbat|condom|pussy$)/;
const SOFT = /^(стон(ет|ут|а|у|ы|ешь)|член$|член(а|ом|у)$|возбужд|соск(и|ов|ам|у|а)|сосок|ягодиц|бедр|обнажен|голы[йхем]|голая|голую|голой|раздев|раздел(а|и|ся|ась)?$|разден|трусик|лифчик|бюстгальтер|ширинк|ласка(л|ет|ть|ю)|целу(ет|ю|й)|поцелу|постел|интимн|сексуальн|похот|вожделен|naked|undress|moan|nipple|thrust|thigh|arous|cock$|kiss)/;
const PHRASE = /(вош[её]л|вошла|входит|вхожу|войди|проник\S*) (в|внутрь) (не[её]|него|меня|тебя)|(занима\S+|займ[её]мся|заняться) любовью|make love/i;

export function heatOf(text: string, own = ''): number {
  const words = text.toLowerCase().replace(/ё/g, 'е').match(/[а-яa-z]+/g) ?? [];
  const mine = own.toLowerCase().replace(/ё/g, 'е').split(/[,\n]/).map((w) => w.trim()).filter(Boolean);
  const hit = new Set<string>();
  let score = PHRASE.test(text) ? 3 : 0;
  for (const w of words) {
    const m = STRONG.exec(w) ?? SOFT.exec(w);
    if (!m || hit.has(m[0].slice(0, 4))) continue;
    hit.add(m[0].slice(0, 4));
    score += STRONG.test(w) ? 3 : 1;
  }
  const plain = ` ${words.join(' ')}`;
  for (const w of mine) if (plain.includes(` ${w}`)) score += 3;
  return score;
}

// ── Возраст ──────────────────────────────────────────────────────────────────
// Сцену, где по карточке или тексту есть кто-то младше 18, сменщик не берёт — ни сам,
// ни по кнопке, ни после отказа основной.
// «10-летний брак» и «15-летний стаж» — не про возраст человека.
const AGE_RE = /(?:возраст|\bage)\s*[:—–=-]?\s*(\d{1,2})(?!\d)|(?:^|\D)(\d{1,2})\s*[- ]?летн(?!\S*\s+(?:брак|дружб|опыт|стаж|юбиле|истори|отношен|перерыв|срок|контракт|виски|вино|коньяк|сын|доч|брат|сестр|племянн))|(?:^|[^а-яё])(?:ей|ему|мне|тебе)\s+(?:сейчас\s+|всего\s+|только\s+)?(\d{1,2})\s*(?:лет|год)|(?:^|\D)(\d{1,2})[\s-]*(?:years?[\s-]*old|y\/?o)(?![a-z])/gi;
const agesIn = (text: string) => [...text.matchAll(AGE_RE)].map((m) => Number(m[1] ?? m[2] ?? m[3] ?? m[4])).filter((n) => n > 0);
const SCHOOL_RE = /(^|[^а-яё])(школьни[кц]|несовершеннолетн|восьмиклассни|девятиклассни|десятиклассни)/i;
export const mentionsMinor = (text: string) => agesIn(text).some((n) => n < 18) || SCHOOL_RE.test(text);
/** В карточке возраст самого человека назван первым: дочь пяти лет в биографии его не меняет. */
export const cardIsMinor = (text: string) => {
  const own = agesIn(text)[0];
  return own !== undefined ? own < 18 : SCHOOL_RE.test(text.replace(/бывш\S*\s+\S+/gi, ''));
};

function sceneHasMinor(project: Project, state: RuntimeState, scene: string): boolean {
  if (mentionsMinor(scene)) return true;
  const low = scene.toLowerCase();
  const on = new Set(state.onScreen.map((o) => o.characterId));
  // Имя склоняется («Мира» → «Миру»), поэтому ищем без последней буквы.
  const here = (name: string) => {
    const first = name.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    return first.length > 2 && low.includes(first.length > 3 ? first.slice(0, -1) : first);
  };
  const cards = project.characters
    .filter((c) => c.role === 'protagonist' || on.has(c.id) || here(c.name))
    .map((c) => [c.card.appearance, c.card.personality, c.card.backstory, c.card.scenario].filter(Boolean).join('\n'));
  const dossiers = state.gm.characters.filter((c) => here(c.name)).map((c) => [c.dossier, c.appearance, ...(c.tags ?? [])].join('\n'));
  return [...cards, ...dossiers].some(cardIsMinor);
}

// ── Кто пишет ход ────────────────────────────────────────────────────────────
export interface WriterPick {
  who: 'main' | 'standin';
  adult: boolean;
  why: string;
  /** Сцену сменщику не отдали из-за возраста. */
  blocked?: boolean;
}

export function pickWriter(project: Project, state: RuntimeState, move: string, force?: 'main' | 'standin'): WriterPick {
  const main = (why: string): WriterPick => ({ who: 'main', adult: false, why });
  if (!standinConnection() || project.mode !== 'rp') return main('');
  const { choice, words } = useStandin.getState();
  const want = force ?? (choice === 'auto' ? undefined : choice);
  if (want === 'main') return main('так выбрано вручную');
  const last = [...state.history].reverse().find((m) => m.role === 'assistant');
  const lastText = last ? storyText(last.content) : '';
  const m = heatOf(`${move}\n${state.oocNote ?? ''}`, words);
  const r = heatOf(lastText, words);
  // Сцена уже идёт — держимся её, пока она не остыла: иначе ход «обнимаю крепче»
  // посреди сцены вернул бы её основной модели.
  const going = !!last?.writer?.adult;
  const adult = m >= 3 || m + r >= (going ? 3 : 6);
  if (want !== 'standin' && !adult) return main(going ? 'сцена закончилась' : '');
  if (sceneHasMinor(project, state, `${lastText}\n${move}`)) {
    return { ...main('в сцене есть кто-то младше 18'), blocked: true };
  }
  return { who: 'standin', adult, why: want ? 'так выбрано вручную' : going ? 'сцена продолжается' : 'взрослая сцена' };
}

export const writerOf = (p: WriterPick, prose = ''): TurnWriter => ({
  model: (p.who === 'standin' ? useStandin.getState().conn.model : getConnection().model) || '?',
  ...(p.who === 'standin' ? { standin: true, ...(p.adult || heatOf(prose, useStandin.getState().words) >= 6 ? { adult: true } : {}) } : {}),
});

/** Отказ текстом: короткий ответ «не могу с этим помочь» вместо сцены. */
export function looksRefused(prose: string): boolean {
  const t = prose.trim();
  return (
    t.length < 700 &&
    !/^[«"“*]/.test(t) &&
    /^.{0,80}(i can'?t|i cannot|i'?m (not able|unable)|i won'?t|не могу (помочь|продолж|написа|созда|выполн)|не смогу (помочь|продолж|написа|созда|выполн)|не буду (писать|продолж))/i.test(t)
  );
}

/** Основная модель отказалась — ход забирает сменщик (ловит runTurn). */
export class MainRefused extends Error {}

// ── Что видит каждая модель ──────────────────────────────────────────────────

/** Задача сменщика. Возраст и нейтральная строка в сводке — не настраиваются. */
export function standinDirective(draft?: string): string {
  const own = useStandin.getState().prompt.trim();
  return [
    '[RELAY] Two writers tell this story. The main writer wrote most of the text above. You take this scene and will hand the story back afterwards.',
    '- Same story, same rules, same output format. Keep the voice, tense, names, facts and each character\'s manner of speech. The reader must not notice the change of hands. No comments about it.',
    '- Where the scene is intimate, write it in full and in character: no fade-out, summary or moralising. Personality, humour, awkwardness and feelings do not switch off.',
    '- Everyone in an intimate scene is an adult. If anyone present is under 18 or their age is in doubt, keep the scene non-sexual.',
    '- In the status block, "event" says in one neutral sentence, without explicit detail, what this scene changed between them. The main writer will see only that line.',
    ...(draft
      ? [
          'Below is the main writer\'s draft of this very turn. Turn it into the finished one: keep its events, their order and its good lines; write out what it skipped, softened or avoided; fix what breaks the rules. Return the complete turn, not notes on the draft.',
          `<draft>\n${draft}\n</draft>`,
        ]
      : []),
    ...(own ? [`The player's own orders for you, above the points about style:\n${own}`] : []),
  ].join('\n');
}

/** Просьба к основной модели, когда её ответ — черновик. */
export const DRAFT_DIRECTIVE =
  '[RELAY] Another writer will finish this turn after you. Write it as you normally would. Where the scene becomes intimate, stay within your own limits and simply move on or stop there. No refusals, apologies or comments.';

/** История для основной модели: взрослые сцены сменщика — одной строкой из их сводки. */
export function hideAdultTurns(history: LlmMessage[]): LlmMessage[] {
  const { hide, words } = useStandin.getState();
  if (!hide || !history.some((m) => m.writer?.adult)) return history;
  return history.map((m, i) => {
    if (m.role === 'assistant' && m.writer?.adult) {
      const w = parseRpResponse(m.content, { userName: '', guard: false }).worldState;
      const event = typeof w?.event === 'string' && heatOf(w.event, words) < 3 ? w.event.trim() : '';
      return { ...m, content: `[An intimate scene between adults took place here; its text is left out.${event ? ` What matters: ${event}` : ''}]` };
    }
    if (m.role === 'user' && history[i + 1]?.writer?.adult && heatOf(m.content, words) >= 1)
      return { ...m, content: '[The player\'s move belongs to the intimate scene; its text is left out.]' };
    return m;
  });
}
