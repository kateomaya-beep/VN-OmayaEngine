import type { DynamicSource, PromptBlock } from './promptPreset';

// КУДА ВСТАНЕТ БЛОК ПРЕСЕТА. Одно правило на двоих: по нему сборщик собирает
// запрос, а панель рисует порядок. Пока у каждого было своё представление, панель
// обещала одно, а модели уходило другое.

/**
 * system  — в системную часть, самое начало запроса;
 * before  — отдельным сообщением перед историей;
 * history — сама переписка;
 * below   — отдельным сообщением после истории, перед ходом;
 * live    — в «живой блок» перед ходом (режим кэша);
 * depth   — внутрь переписки, на глубину injectDepth;
 * plan    — план размышления: в самый конец, к формату ответа.
 */
export type BlockPlace = 'system' | 'before' | 'history' | 'below' | 'live' | 'depth' | 'plan';

// ПЛАН РАЗМЫШЛЕНИЯ — БЛОКОМ ПРЕСЕТА. Есть такой блок — он и решает, думает ли модель
// по плану: включён — думает по его тексту, выключен — нет. Общая настройка
// «Управляемое размышление» работает для пресетов без него.
export const PLAN_BLOCK_KEY = 'rp_thinking_plan';
export const isPlanBlock = (b: PromptBlock) => b.builtinKey === PLAN_BLOCK_KEY;
export const planBlockOf = (blocks: PromptBlock[]) => blocks.find(isPlanBlock);

// Динамические блоки, меняющиеся каждый ход: в режиме кэша им не место в начале.
const LIVE_DYNAMICS = new Set<DynamicSource>(['lorebook', 'state', 'gamemaster', 'voice']);
export const isLiveDynamic = (d: DynamicSource) => LIVE_DYNAMICS.has(d);

// Макросы, чьё значение меняется каждый ход.
const VOLATILE_MACRO =
  /\{\{\s*(scene|location|date|time|turn|realdate|realtime|lastmessage|lastusermessage|stat\s*:|random\s*:|roll\s*:|getvar|setvar|addvar|incvar|decvar)/i;

export function placeBlocks(blocks: PromptBlock[], cacheMode: boolean): Map<string, BlockPlace> {
  const out = new Map<string, BlockPlace>();
  let below = false;
  let messagesStarted = false;
  for (const b of blocks) {
    if (b.dynamic === 'history') {
      out.set(b.id, 'history');
      if (b.enabled) below = true;
      continue;
    }
    if (isPlanBlock(b)) out.set(b.id, 'plan');
    else if (b.injectDepth !== undefined) out.set(b.id, 'depth');
    else if (cacheMode && b.dynamic && isLiveDynamic(b.dynamic)) out.set(b.id, 'live');
    else if (cacheMode && !b.dynamic && !below && VOLATILE_MACRO.test(b.content)) out.set(b.id, 'live');
    else if (below) out.set(b.id, 'below');
    else if ((b.role || 'system') !== 'system') {
      out.set(b.id, 'before');
      if (b.enabled) messagesStarted = true;
    }
    // Порядок списка — закон: system-блок, стоящий НИЖЕ сообщения user/assistant,
    // остаётся ниже него, а не перепрыгивает в системную часть. С кэшем — как
    // раньше, наверх: там сообщения system превращаются в user и сменили бы роль.
    else out.set(b.id, messagesStarted && !cacheMode ? 'before' : 'system');
  }
  return out;
}

/** Сдвинуть блок на шаг среди соседей по потоку: вставки «на глубине» порядок списка не занимают. */
export function moveInFlow(blocks: PromptBlock[], id: string, delta: -1 | 1): PromptBlock[] {
  const from = blocks.findIndex((b) => b.id === id);
  if (from < 0) return blocks;
  let to = from + delta;
  while (blocks[to] && (blocks[to].injectDepth !== undefined || isPlanBlock(blocks[to]))) to += delta;
  if (!blocks[to]) return blocks;
  const next = [...blocks];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export const DYN_LABEL: Record<DynamicSource, string> = {
  world: 'Мир и правила',
  plot: 'Сюжетная арка',
  lorebook: 'Лорбук',
  characters: 'Персонажи',
  manifest: 'Ассеты (фоны, музыка)',
  state: 'Статы и сцена',
  memory: 'Память (главы, снапшот)',
  memorybook: 'Меморибук',
  gamemaster: 'Game Master',
  voice: 'Образцы речи',
  history: 'История',
};

/**
 * Блоки, которые движок добавляет сам, если в пресете их НЕТ (импорт из Таверны):
 * без них модель не увидит мира и памяти. Выключенный галочкой блок не возвращается.
 * Списка ассетов в РП нет: «выбери backgroundId» — поле новеллы, в ответе-прозе его
 * некуда писать, и он только сбивал формат.
 */
export function requiredDynamics(mode: 'rp' | 'vn'): DynamicSource[] {
  const all: DynamicSource[] = ['world', 'plot', 'lorebook', 'characters', 'manifest', 'state', 'gamemaster', 'memory', 'memorybook'];
  return mode === 'rp' ? all.filter((k) => k !== 'manifest') : all;
}

/** Каких обязательных блоков в пресете нет — их движок подставит в конец системной части. */
export function missingDynamics(blocks: PromptBlock[], mode: 'rp' | 'vn'): DynamicSource[] {
  return requiredDynamics(mode).filter((k) => !blocks.some((b) => b.dynamic === k));
}

// ── Тон, жанры, отношения ──
// Тон мира решает, какие люди и чем кончается, поэтому он один. Жанр решает, что
// происходит: один главный и, если нужно, второй; с тремя модель мечется. Узнаём блоки по
// первой строке, так что свой тон или жанр автор добавляет обычным блоком.
// «SIMULATION MODE» — прежний заголовок, когда режим был один на всё.
const OLD_MODE = /^\s*SIMULATION MODE:\s*([^\n]+)/i;
const OLD_GENRES = ['rp_ow_light', 'rp_ow_smut'];
const clean = (s?: string) => s?.replace(/\s*[—–-]\s*ON\b.*$/i, '').replace(/[.\s]+$/, '');
const isOldGenre = (b: PromptBlock) => OLD_GENRES.includes(b.builtinKey ?? '');

/** Имя тона для модели («CRUEL WORLD») или undefined, если блок не тон. */
export const toneName = (b: PromptBlock): string | undefined =>
  clean(/^\s*WORLD TONE:\s*([^\n]+)/i.exec(b.content)?.[1] ?? (isOldGenre(b) ? undefined : OLD_MODE.exec(b.content)?.[1]));

/** Имя жанра. «— ON» обязательно: с «Genre: …» начинаются и чужие блоки. */
export const genreName = (b: PromptBlock): string | undefined =>
  clean(/^\s*GENRE:\s*([^\n]+?\s*[—–-]\s*ON\b)/i.exec(b.content)?.[1] ?? (isOldGenre(b) ? OLD_MODE.exec(b.content)?.[1] : undefined));

/** Темп отношений: первая строка «RELATIONSHIPS: ИМЯ». */
export const paceName = (b: PromptBlock): string | undefined => /^\s*RELATIONSHIPS:\s*([^\n—–]+)/i.exec(b.content)?.[1].trim();

/** Включить один блок группы (тон или темп) и погасить остальные; null — выключить все. */
export function pickOne(blocks: PromptBlock[], id: string | null, group: (b: PromptBlock) => string | undefined): PromptBlock[] {
  return blocks.map((b) => (group(b) !== undefined && b.enabled !== (b.id === id) ? { ...b, enabled: b.id === id } : b));
}

/** Включённые жанры: главный и второй. Лишние (ручная правка, импорт) не считаются. */
export function activeGenres(blocks: PromptBlock[]): PromptBlock[] {
  const on = blocks.filter((b) => b.enabled && genreName(b) !== undefined);
  const main = on.find((b) => !b.second) ?? on[0];
  return main ? [main, ...on.filter((b) => b !== main).slice(0, 1)] : [];
}

function setGenres(blocks: PromptBlock[], ids: string[]): PromptBlock[] {
  return blocks.map((b) => {
    if (genreName(b) === undefined) return b;
    const { second: _s, ...rest } = b;
    return { ...rest, enabled: ids.includes(b.id), ...(ids[1] === b.id ? { second: true } : {}) };
  });
}

/** Первый выбранный жанр главный, следующий — второй; третий встаёт на место второго. */
export function toggleGenre(blocks: PromptBlock[], id: string | null, enabled?: boolean): PromptBlock[] {
  const ids = activeGenres(blocks).map((b) => b.id);
  if (id === null) return setGenres(blocks, []);
  const has = ids.includes(id);
  if (enabled ?? !has) return has ? blocks : setGenres(blocks, [...ids.slice(0, 1), id]);
  return setGenres(blocks, ids.filter((x) => x !== id));
}

/** Поменять главный и второй жанр местами. */
export const swapGenres = (blocks: PromptBlock[]) => setGenres(blocks, activeGenres(blocks).map((b) => b.id).reverse());

export function toggleBlock(blocks: PromptBlock[], id: string, enabled: boolean): PromptBlock[] {
  const me = blocks.find((b) => b.id === id);
  if (me && genreName(me) !== undefined) return toggleGenre(blocks, id, enabled);
  const group = me && [toneName, paceName].find((g) => g(me) !== undefined);
  if (enabled && group) return pickOne(blocks, id, group);
  return blocks.map((b) => (b.id === id ? { ...b, enabled } : b));
}
