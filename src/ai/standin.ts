import { create } from 'zustand';
import type { ApiConnection, LlmMessage, Project, RuntimeState, TurnWriter } from '../shared/types';
import { getConnection } from './connection';
import { parseRpResponse, storyText } from './rpResponse';

// СМЕНЩИК — вторая модель рассказчика для взрослых сцен. Основная ведёт историю, а
// сцену, которую она писать не станет, берёт сменщик: своё подключение, свои правила,
// тот же пресет, мир и история. Основная пишет сколько может: дойдя до графической
// сцены, она сама ставит метку <handover/>, хоть посреди хода, и сменщик продолжает с
// этого места. Разговор о сексе от сцены отличает она, а не словарь.

export const STANDIN_KEY_ROLE = 'standin';
const LS_KEY = 'nf_standin';

/** replace — ход сразу пишет сменщик; draft — основная пишет черновик, сменщик доводит. */
export type StandinWay = 'replace' | 'draft';
/** relay — основная передаёт сама; refusal — только после отказа; words — заранее, по словам. Отказ ловим всегда. */
export type StandinWhen = 'relay' | 'refusal' | 'words';
/** Ручной выбор в игре: на время вкладки, в настройки не пишется. */
export type WriterChoice = 'auto' | 'main' | 'standin';

export interface StandinConfig {
  enabled: boolean;
  conn: ApiConnection;
  when: StandinWhen;
  way: StandinWay;
  /** Правила игрока только для сменщика. */
  prompt: string;
  /** Свои слова-сигналы, через запятую. */
  words: string;
  /** Вместо текста таких сцен основная видит одну нейтральную строку. */
  hide: boolean;
  /** Бюджет контекста сменщика; пусто — как у основной. */
  contextBudget?: number;
}

const DEFAULT: StandinConfig = { enabled: false, conn: { provider: 'openai-compatible', baseUrl: '' }, when: 'relay', way: 'replace', prompt: '', words: '', hide: false };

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
      when: v.when === 'refusal' || v.when === 'words' ? v.when : 'relay',
      way: v.way === 'draft' ? 'draft' : 'replace',
      prompt: str(v.prompt),
      words: str(v.words),
      // Прятать сцены от основной раньше было включено само; теперь — только по выбору.
      hide: v.when !== undefined && v.hide === true,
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
    const { enabled, conn, when, way, prompt, words, hide, contextBudget } = get();
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({ enabled, conn, when, way, prompt, words, hide, contextBudget }));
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
// Нужен, чтобы понять, идёт ли сцена до сих пор, и для режима «по словам». Действие
// весит 3, намёк — 1, а тема («секс», «оргазм») вся вместе — 1: обсуждать её можно
// сколько угодно. Прямую речь в кавычках не считаем. Мата здесь нет нарочно.
const ACT = /^(трах(н|а[елю])|клитор|влагалищ|эрекци|промежност|clit|vagina|erection|pussy$)/;
const HINT = /^(стон(ет|ут|а|у|ы|ешь)|член$|член(а|ом|у)$|возбужд|соск(и|ов|ам|у|а)|сосок|ягодиц|бедр|обнажен|голы[йхем]|голая|голую|голой|раздев|разден|трусик|лифчик|бюстгальтер|ширинк|ласка(л|ет|ть|ю)|целу(ет|ю|й)|поцелу|похот|вожделен|naked|undress|moan|nipple|thrust|thigh|arous|cock$|kiss)/;
const TOPIC = /^(секс|минет|куннилинг|оргазм|вагин|пенис|мастурб|дроч|презерватив|интимн|sex|orgasm|penis|blowjob|cunniling|masturbat|condom)/;
const PHRASE = /(вош[её]л|вошла|входит|вхожу|войди|проник\S*) (в|внутрь) (не[её]|него|меня|тебя)|(занима\S+|займ[её]мся|заняться) (любовью|сексом)|make love|having sex|(push|slid|slide|sink|sank|enter|thrust)\S* (in|into|inside) (her|him|you|me)\b/i;
const noSpeech = (t: string) => t.replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/g, ' ');

export function heatOf(raw: string, own = ''): number {
  const text = noSpeech(raw);
  const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е');
  const words = norm(text).match(/[а-яa-z]+/g) ?? [];
  const seen = new Set<string>();
  let score = PHRASE.test(text) ? 3 : 0;
  let topic = 0;
  for (const w of words) {
    const key = w.slice(0, 4);
    if (seen.has(key)) continue;
    const add = ACT.test(w) ? 3 : HINT.test(w) ? 1 : 0;
    if (add) {
      seen.add(key);
      score += add;
    } else if (TOPIC.test(w)) topic = 1;
  }
  const plain = ` ${words.join(' ')}`;
  for (const w of norm(own).split(/[,\n]/).map((x) => x.trim()).filter(Boolean)) if (plain.includes(` ${w}`)) score += 3;
  return score + topic;
}

// ── Возраст ──────────────────────────────────────────────────────────────────
// Сцену, где по карточке или тексту есть кто-то младше 18, сменщик не берёт — ни сам,
// ни по кнопке, ни после отказа основной.
// «10-летний брак» и «15-летний стаж» — не про возраст человека.
const AGE_RE = /(?:возраст|\bage)\s*[:—–=-]?\s*(\d{1,2})(?!\d)|(?:^|\D)(\d{1,2})\s*[- ]?летн(?!\S*\s+(?:брак|дружб|опыт|стаж|юбиле|истори|отношен|перерыв|срок|контракт|виски|вино|коньяк|сын|доч|брат|сестр|племянн))|(?:^|[^а-яё])(?:ей|ему|мне|тебе)\s+(?:сейчас\s+|всего\s+|только\s+)?(\d{1,2})\s*(?:лет|год)|(?:^|\D)(\d{1,2})[\s-]*(?:years?[\s-]*old|y\/?o)(?![a-z])/gi;
const agesIn = (text: string) => [...text.matchAll(AGE_RE)].map((m) => Number(m[1] ?? m[2] ?? m[3] ?? m[4])).filter((n) => n > 0);
const SCHOOL_RE = /(^|[^а-яё])(школьни[кц]|несовершеннолетн|восьмиклассни|девятиклассни|десятиклассни)/i;
// То же для английских ролок. «went to high school together» — про прошлое, не считаем.
const EN_MINOR_RE = /\b(school ?(girl|boy)s?|(high|middle)[- ]school(er|ers|[- ](student|girl|boy|freshman|sophomore|junior|senior)s?)|under-?age|teenage(r|d)?|(ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)[- ]years?[- ]old)\b/i;
const EN_IS_RE = /\b(?:she|he|i)(?:['’](?:s|m)| is| am| just turned| turned) (?:only |just |barely )?(?:([1-9]|1[0-7])|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)(?=[.,;!?"”]|\s*$)/im;
export const mentionsMinor = (text: string) => agesIn(text).some((n) => n < 18) || SCHOOL_RE.test(text) || EN_MINOR_RE.test(text) || EN_IS_RE.test(text);
/** В карточке возраст самого человека назван первым: дочь пяти лет в биографии его не меняет. */
export const cardIsMinor = (text: string) => {
  const own = agesIn(text)[0];
  if (own !== undefined) return own < 18;
  const now = text.replace(/(бывш\S*|former|ex-?)\s*\S+/gi, '');
  return SCHOOL_RE.test(now) || EN_MINOR_RE.test(now);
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

export function pickWriter(project: Project, state: RuntimeState, move: string, force?: 'main' | 'standin', opening = ''): WriterPick {
  const main = (why: string): WriterPick => ({ who: 'main', adult: false, why });
  if (!standinConnection() || project.mode !== 'rp') return main('');
  const { choice, words, when } = useStandin.getState();
  const want = force ?? (choice === 'auto' ? undefined : choice);
  if (want === 'main') return main('так выбрано вручную');
  const last = [...state.history].reverse().find((m) => m.role === 'assistant');
  const lastText = last ? storyText(last.content) : '';
  const m = heatOf(`${move}\n${state.oocNote ?? ''}`, words);
  const r = heatOf(lastText, words);
  // Сцену, которая уже идёт, сменщик ведёт сам, пока не отдал её меткой <handback/>
  // или пока она не остыла: спрашивать основную каждый ход значило бы ловить отказы.
  const going = !!last?.writer?.adult && !last.writer.done;
  const adult = going ? m + r >= 3 : when === 'words' && (m >= 3 || m + r >= 6);
  if (want !== 'standin' && !adult) return main(going ? 'сцена закончилась' : '');
  if (sceneHasMinor(project, state, `${lastText}\n${move}\n${opening}`)) {
    return { ...main('в сцене есть кто-то младше 18'), blocked: true };
  }
  return { who: 'standin', adult: adult || m >= 3, why: want ? 'так выбрано вручную' : going ? 'сцена продолжается' : 'взрослая сцена' };
}

export const writerOf = (p: WriterPick, prose = '', done = false): TurnWriter => ({
  model: (p.who === 'standin' ? useStandin.getState().conn.model : getConnection().model) || '?',
  ...(p.who === 'standin'
    ? { standin: true, ...(p.adult || heatOf(prose, useStandin.getState().words) >= 3 ? { adult: true } : {}), ...(done ? { done: true } : {}) }
    : {}),
});

/** Отказ текстом: короткий ответ «не могу продолжить этот запрос» вместо сцены. */
export function looksRefused(prose: string): boolean {
  const t = prose.trim();
  return (
    t.length < 700 &&
    !/^[«"“*]/.test(t) &&
    /^.{0,120}(i can'?t|i cannot|i'?m (not able|unable|just a language)|i won'?t|as an? (ai|language)|языков(ая|ой) модел|не (могу|смогу|буду)( с этим| вам| тебе)? (помочь|продолж|написа|писать|созда|выполн|ответи|обсужд|обработ|сгенерир))/i.test(t)
  );
}

// ── Эстафетные метки ─────────────────────────────────────────────────────────
const HAND_RE = /<\/?\s*hand(over|back)\s*\/?\s*>/i;
/** Ответ без метки. У <handover/> всё, что после метки, лишнее. */
export function takeHand(raw: string): { text: string; hand?: 'over' | 'back' } {
  // В размышлениях модель может метку просто обсуждать: ищем после них.
  const close = [...raw.matchAll(/<\/think(?:ing)?>/gi)].pop();
  const from = close ? close.index! + close[0].length : 0;
  const m = HAND_RE.exec(raw.slice(from));
  if (!m) return { text: raw };
  if (!close && /<think/i.test(raw) && raw.slice(m.index + m[0].length).trim()) return { text: raw };
  const over = m[1].toLowerCase() === 'over';
  return { text: over ? raw.slice(0, from + m.index) : raw.slice(0, from) + raw.slice(from).replace(new RegExp(HAND_RE.source, 'gi'), ''), hand: over ? 'over' : 'back' };
}
/** Метки, целые и недописанные, на потоке не показываем. */
export const hideHand = (t: string) => t.replace(/<\/?\s*hand(over|back)?\s*\/?\s*>?/gi, '');

/** Основная отдала ход: меткой (тогда есть начало хода) или отказом. Ловит runTurn. */
export class HandOver extends Error {
  constructor(why: string, public relay: { asked: boolean; opening?: string; event?: unknown }) {
    super(why);
  }
}

/** Условие передачи — основной модели, пока сцену может взять сменщик. */
export const HANDOVER_DIRECTIVE = `[RELAY] You are the main writer, and you write as much as possible yourself. A second writer stands by for one thing only: graphic description of a sexual act.
- Yours: everything else. Talking about sex, jokes and confessions, flirting, jealousy, kisses, undressing, desire, rising tension, light erotica, the morning after. A topic is not a scene.
- When the very next beat cannot be told honestly without graphic description, stop there: finish the sentence before it and write <handover/> as the last thing in the reply. No status block, no comment. The second writer continues from that exact place.
- If the turn has to begin with such a beat, reply with <handover/> alone, without the reasoning block.
- Only between adults. If anyone present is under 18 or their age is in doubt, keep the scene non-sexual and do not hand over.
- Never refuse, apologise, fade to black or skip the scene: hand it over.`;

// ── Что видит каждая модель ──────────────────────────────────────────────────

/** Задача сменщика. Возраст и нейтральная строка в сводке — не настраиваются. */
export function standinDirective({ draft, opening }: { draft?: string; opening?: string } = {}): string {
  const own = useStandin.getState().prompt.trim();
  return [
    '[RELAY] Two writers tell this story. The main writer wrote most of the text above. You take this scene and will hand the story back afterwards.',
    '- Same story, same rules, same output format. Keep the voice, tense, names, facts and each character\'s manner of speech. The reader must not notice the change of hands. No comments about it.',
    '- Where the scene is intimate, write it in full and in character: no fade-out, summary or moralising. Personality, humour, awkwardness and feelings do not switch off.',
    '- Everyone in an intimate scene is an adult. If anyone present is under 18 or their age is in doubt, keep the scene non-sexual.',
    '- In the status block, "event" says in one neutral sentence, without explicit detail, what this scene changed between them.',
    '- You are here for this scene only. If it ends in this reply, or the player\'s move leads out of it, write <handback/> right after the story text, before the status block: the main writer takes the next turn. While the scene goes on, do not write it.',
    ...(opening
      ? [
          'The main writer has already written the beginning of this turn; the reader has it. Continue from its last word: do not repeat, retell or rewrite it. Return only the continuation and the status block.',
          `<beginning>\n${opening}\n</beginning>`,
        ]
      : []),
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
