import type { AiTurn, Choice, RuntimeState, WorldStateUpdate } from '../shared/types';
import { worldStateSchema } from './schema';
import { extractThinking } from './responseParser';
import { RP_STATE_CLOSE, RP_STATE_OPEN } from './rpPreset';
import { logEvent } from '../shared/logStore';

// РАЗБОР ОТВЕТА В РЕЖИМЕ ТЕКСТОВОГО РП.
//
// В новелле ответ — один JSON-объект по схеме, и «не разобрался» значит «ход
// потерян». Здесь наоборот: разбирать почти нечего, ответ И ЕСТЬ текст истории.
// Единственное, что вырезается, — служебный блок <state> со сводкой мира: он
// нужен движку (память, досье, часы), но игроку его показывать незачем.
//
// Принцип, отличающий этот путь от новеллы: НИЧТО ЗДЕСЬ НЕ МОЖЕТ УРОНИТЬ ХОД.
// Кривой JSON в <state> — сводка просто не применяется, а проза доезжает целиком.

// Тег состояния может приехать обёрнутым в markdown-заборчик (```json … ```) —
// модели любят так делать, и без этого блок не парсился бы ни разу.
//
// Блоков бывает НЕСКОЛЬКО: битая сводка модели, а следом — добранная движком. Тело
// не может содержать второй открывающий тег, иначе оборванный блок склеился бы с
// добранным и пропали бы оба.
const STATE_RE = new RegExp(
  `${RP_STATE_OPEN}\\s*(?:\`\`\`(?:json)?\\s*)?((?:(?!${RP_STATE_OPEN})[\\s\\S])*?)(?:\\s*\`\`\`)?\\s*${RP_STATE_CLOSE}`,
  'gi'
);
// Сводка, оборванная потолком ответа: тег открыт, дальше JSON до самого конца.
const STATE_CUT_RE = new RegExp(`${RP_STATE_OPEN}\\s*(?:\`\`\`(?:json)?\\s*)?(?:\\{[\\s\\S]*)?$`, 'i');

// Блок вариантов (режим выбора): после прозы, до сводки. Строки «1. …», «- …»;
// платный вариант оканчивается на « | cost: <statId> <число>». Как и сводка, в
// историю истории не входит: вырезается и при показе, и при сборке контекста.
const CHOICES_RE = /<choices>([\s\S]*?)<\/choices>/i;

export interface RawChoice {
  text: string;
  cost?: { statId: string; amount: number };
}

export function parseChoicesBlock(raw: string): RawChoice[] {
  const m = CHOICES_RE.exec(raw);
  if (!m) return [];
  const out: RawChoice[] = [];
  for (const line of m[1].split('\n')) {
    let t = line.trim().replace(/^(?:\d+[.)]|[-*•])\s*/, '').trim();
    if (!t) continue;
    let cost: RawChoice['cost'];
    const c = /\s*\|\s*cost\s*:\s*([\w:.-]+)\s+(\d+)\s*$/i.exec(t);
    if (c) {
      cost = { statId: c[1], amount: Number(c[2]) };
      t = t.slice(0, c.index).trim();
    }
    // Кавычки вокруг ВСЕГО варианта — разметка, а не текст. Снимаем только парой:
    // у «Пойдём» — сказать тихо кавычки свои, и половина их терялась.
    t = (/^"([^"]*)"$/.exec(t) || /^«([^«»]*)»$/.exec(t))?.[1].trim() ?? t;
    if (t) out.push(cost ? { text: t, cost } : { text: t });
  }
  return out;
}

export interface RpResponse {
  /** Текст истории — то, что видит игрок. */
  prose: string;
  /** Варианты из <choices> (режим выбора); проверяет их уже движок. */
  choices: RawChoice[];
  /** Сводка мира из <state>, если она была и разобралась. */
  worldState?: WorldStateUpdate;
  /** План из <thinking>, если было управляемое размышление. */
  plan: string;
}

// Убирает служебный блок состояния из текста. Используется и при показе, и при
// сборке контекста: пересылать модели её собственную сводку в истории незачем —
// актуальная версия и так приезжает динамическим блоком Game Master.
// Служебные блоки ответа — для всего, что едет обратно модели (контекст, память,
// главы, реролл). Метки иллюстраций тоже служебные: картинка уже стоит в ленте, а
// модели незачем видеть свои прошлые метки — она стала бы ставить их по образцу.
export function stripStateBlock(raw: string): string {
  return stripIllustrationMarks(stripServiceBlocks(raw));
}

/** Без сводки и вариантов, но с метками иллюстраций — для показа в ленте. */
function stripServiceBlocks(raw: string): string {
  return raw.replace(STATE_RE, '').replace(STATE_CUT_RE, '').replace(CHOICES_RE, '').trim();
}

/**
 * ТЕКСТ ИСТОРИИ из сырого ответа — для всего, что уходит модели: контекст, свёртка,
 * главы, поиск по прошлому. Без сводки, вариантов, меток картинок И БЕЗ РАЗМЫШЛЕНИЯ:
 * план из <thinking> хранится в истории вместе с ответом, и в памяти он становился
 * «событием», хотя это лишь намерения модели.
 */
export function storyText(raw: string): string {
  let t = stripThinkingBlocks(raw);
  const open = /<think(?:ing)?>/i.exec(t);
  // Тег забыли закрыть: пункты плана вон, сцена внутри него остаётся.
  if (open) t = t.slice(0, open.index) + splitUnclosedPlan(t.slice(open.index + open[0].length)).prose;
  return stripStateBlock(t);
}

export const ILLUSTRATION_RE = /<illustration>\s*([\s\S]*?)\s*<\/illustration>/gi;

/** Метки иллюстраций вон, включая недописанную на конце (поток). */
export function stripIllustrationMarks(text: string): string {
  return text.replace(ILLUSTRATION_RE, '').replace(/<illustration>[\s\S]*$/i, '').replace(/\n{3,}/g, '\n\n').trim();
}

export { repairChunkBreaks } from './chunkSeams';

/** Без закрытых блоков размышления (<thinking>, <think>) — для истории в промпте. */
export function stripThinkingBlocks(raw: string): string {
  return raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').trim();
}

// Убирает префилл из начала текста. Префилл — это НАШИ слова, вписанные в уста
// модели, чтобы она начала ответ нужным образом; провайдер приклеивает их обратно
// к результату, иначе ответ был бы обрезан с головы.
//
// Показывать их игроку нужно не всегда: «затравка» для джейлбрейка — чистая
// техника и в истории смотрится инородно, а вот префилл-стабилизатор формата
// (одинокая «*», открывающая курсив) убирать нельзя — разметка останется
// незакрытой. Отличить одно от другого может только автор, поэтому решает
// настройка, а здесь только механика.
/** Видимая часть префилла: хвост с тегом размышления вырежет разбор плана. */
export function visiblePrefill(prefill?: string): string | undefined {
  return prefill?.split(/<think/i)[0];
}
export function dropPrefill(text: string, prefill?: string): string {
  const p = prefill?.trim();
  if (!p) return text;
  const t = text.trimStart();
  return t.startsWith(p) ? t.slice(p.length).trimStart() : text;
}

// Хвост ответа, в котором модель начала писать за игрока. Стоп-строки провайдера
// ловят это на генерации, но не все шлюзы их поддерживают, поэтому подстраховываемся
// и на разборе: всё начиная со строки «Имя героя:» отрезается.
export function trimImpersonation(prose: string, userName: string): string {
  const name = userName.trim();
  if (!name) return prose;
  const re = new RegExp(`\\n\\s*(?:\\*\\*|__|\\*)?${escapeRe(name)}(?:\\*\\*|__|\\*)?\\s*:`, 'i');
  const at = prose.search(re);
  if (at === -1) return prose;
  const cut = prose.slice(0, at).trim();
  // Обрезать ВЕСЬ ответ нельзя: если модель начала прямо с реплики героя, лучше
  // отдать как есть и дать игроку удалить сообщение, чем показать пустой экран.
  if (!cut) return prose;
  logEvent('warn', 'turn', 'Модель начала писать за игрока — хвост ответа обрезан');
  return cut;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Текст для показа ПОКА ОТВЕТ ЕЩЁ ИДЁТ. Отличается от разбора готового ответа
// тем, что теги здесь заведомо недописаны: <thinking> ещё не закрыт, <state> начат
// на середине. Показывать игроку служебные потроха нельзя ни секунды, поэтому всё
// от незакрытого тега и до конца просто отрезается.
export function streamingProse(raw: string): string {
  let t = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  // Незакрытая думалка. Обычно это значит, что план ещё пишется и прозы нет, —
  // но не всегда: модель могла забыть закрыть тег и уже писать сцену внутри него.
  // Показываем ту часть, которая перестала быть списком (см. splitUnclosedPlan);
  // пока идут пункты плана, она пуста, и на экране честно ничего.
  const tail = afterUnclosedOpen(t);
  if (tail !== null) {
    const prose = splitUnclosedPlan(tail).prose;
    if (!prose) return '';
    t = prose;
  }
  // Та же вытекшая форма, но на потоке. Пока она не дописана до конца (нет пустой
  // строки после), абзац один — и показывать нечего: это правильно, лучше пусто,
  // чем служебные ключи в ленте.
  t = dropLeakedPlan(t, { streaming: true }).prose;
  t = t.replace(STATE_RE, '');
  // Сводка или варианты начались — история на этом закончилась, дальше служебное.
  t = t.replace(CHOICES_RE, '');
  const at = t.search(new RegExp(RP_STATE_OPEN.replace(/[<>]/g, (c) => '\\' + c), 'i'));
  if (at !== -1) t = t.slice(0, at);
  const atC = t.search(/<choices>/i);
  if (atC !== -1) t = t.slice(0, atC);
  // Хвост вида «<sta» — начало тега, приехавшее по кусочкам.
  t = t.replace(/<[a-z]*$/i, '');
  return t.trimStart();
}

// ЧЕК-ЛИСТ, ВЫТЕКШИЙ В ОТВЕТ.
//
// У моделей, которым нельзя послать префилл (семейство Gemini на
// OpenAI-совместимой ручке), открыть <thinking> за модель мы не можем, и чек-лист
// уходит к ним просьбой «пройди его в своём размышлении, в ответ не пиши». Просьбу
// исполняют не все: Gemini 3.x регулярно отвечает на неё ЗАПОЛНЕННОЙ ФОРМОЙ —
// JSON-объектом с нашими же заголовками шагов, — и он оказывается прямо в сцене,
// перед прозой. Вырезать его было нечем: тегов нет, на список он не похож.
//
// Опознаём по своим же меткам в виде JSON-ключей ("who knows what":, "ban list":).
// Признак намеренно узкий: в живой прозе кавычка-двоеточие с нашим заголовком не
// встречается, а двух совпадений в одном абзаце не бывает и подавно. Поэтому режем
// только ведущие абзацы, где таких ключей минимум два, — всё остальное трогать
// нельзя, это уже текст истории.
const PLAN_KEY_RE =
  /"(scene|wants|said\s*vs\s*thought|public\s*vs\s*private|who\s*knows\s*what|my\s*last\s*reply|echo|ban\s*list|friction|the\s*turn|format|opening|shape|who\s*acts|state|choice)"\s*:/gi;

function planKeyCount(chunk: string): number {
  const seen = new Set<string>();
  for (const m of chunk.matchAll(PLAN_KEY_RE)) seen.add(m[1].toLowerCase().replace(/\s+/g, ' '));
  return seen.size;
}

export function dropLeakedPlan(
  body: string,
  opts?: { streaming?: boolean }
): { plan: string; prose: string } {
  const parts = body.split(/\n\s*\n/);
  let i = 0;
  while (i < parts.length && planKeyCount(parts[i]) >= 2) i++;
  if (i === 0) return { plan: '', prose: body };
  const prose = parts.slice(i).join('\n\n').trim();
  const plan = parts.slice(0, i).join('\n\n').trim();
  // Прозы не осталось — и дальше два РАЗНЫХ правильных ответа.
  //
  // На потоке форма ещё дописывается, проза просто не начиналась: показываем
  // пустоту, как и для незакрытого <thinking>. Пусть лучше на секунду ничего, чем
  // служебные ключи в ленте.
  //
  // В готовом ответе пустая проза означала бы потерянный ход, а мы не можем быть
  // уверены на 100%, что это форма, а не текст. Отдаём как есть: пусть движок
  // переспросит или игрок увидит хоть что-то и удалит сам.
  if (!prose) return opts?.streaming ? { plan, prose: '' } : { plan: '', prose: body };
  return { plan, prose };
}

// НЕЗАКРЫТЫЙ <thinking>. Случай частый и коварный: префилл открывает тег за
// модель, а закрыть его должна она сама — и иногда просто забывает, уезжая писать
// сцену прямо внутри блока. Особенно у моделей, чья родная думалка живёт отдельным
// каналом (Sonnet): наш тег для них лишняя формальность, и они её роняют.
//
// Раньше это стоило игроку ВСЕГО ХОДА: разбор считал незакрытый блок обрывком
// плана и вырезал всё до конца ответа, а показ намертво замирал на «размышляет»,
// хотя готовая сцена уже пришла. Здесь блок делится по единственному надёжному
// признаку: наш шаблон плана — это СПИСОК, каждая строка начинается с маркера.
// Ведущие строки-пункты — план; первая строка без маркера означает, что модель
// перешла к прозе, и всё оттуда — уже сцена.
//
// Если маркеры так и не кончились, прозы нет вовсе — значит ответ и правда
// оборвался на середине плана. Тогда prose пустой, и движок переспросит: это
// ровно то поведение, ради которого вырезание задумывалось.
export function splitUnclosedPlan(body: string): { plan: string; prose: string } {
  const lines = body.split('\n');
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue; // пустая строка внутри плана его не заканчивает
    if (/^([-*•–—]|\d+[.)])\s/.test(l)) continue;
    break;
  }
  return {
    plan: lines.slice(0, i).join('\n').trim(),
    prose: lines.slice(i).join('\n').trim(),
  };
}

// Тело после открывающего <thinking>, если тег так и не закрыт. Пусто — тег либо
// закрыт, либо его нет вовсе.
function afterUnclosedOpen(raw: string): string | null {
  const stripped = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  const open = /<think(?:ing)?>/i.exec(stripped);
  return open ? stripped.slice(open.index + open[0].length) : null;
}

// Текст ДУМАЛКИ по мере набора — то, что модель пишет внутри <thinking>, пока блок
// ещё не закрыт. Нужен ровно для одного: показать, что модель уже работает.
//
// Без него управляемое размышление выглядит как зависание: прозы ещё нет (она
// начнётся только после закрытия блока), думалка не видна — и отличить думающую
// модель от намертво вставшей невозможно. На моделях, которые размышляют минутами,
// это разница между «идёт работа» и «всё сломалось».
export function streamingThinking(raw: string): string {
  const open = /<think(?:ing)?>/i.exec(raw);
  if (!open) return '';
  const after = raw.slice(open.index + open[0].length);
  const close = /<\/think(?:ing)?>/i.exec(after);
  // Хвост вида «</thin» — закрывающий тег, приехавший по кусочкам.
  const body = (close ? after.slice(0, close.index) : after).replace(/<\/?[a-z]*$/i, '');
  // Тег не закрыт — берём только пункты плана. Проза, которую модель написала
  // внутри незакрытого блока, уходит в ответ, а не дублируется в панель.
  return (close ? body : splitUnclosedPlan(body).plan).trim();
}

export function parseRpResponse(
  raw: string,
  opts?: { userName?: string; guard?: boolean; prefill?: string }
): RpResponse {
  let plan = extractThinking(raw);
  // Блок размышления вырезаем тем же способом, что и в новелле, чтобы план не
  // оказался в тексте истории. Тег может быть и <think> (так его называют часть
  // reasoning-моделей), и <thinking> (так его открывает наш префилл).
  let body = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').trim();
  // Незакрытый тег. Раньше здесь вырезалось ВСЁ до конца ответа — из соображения
  // «сырой план на экране хуже пустого хода». Но чаще случается другое: модель
  // забыла закрыть тег и написала внутри него готовую сцену, и вырезание съедало
  // её целиком. Делим по маркерам списка: пункты плана — в план, остальное — в
  // ответ. Оборвавшийся на середине плана ход по-прежнему даёт пустую прозу, и
  // движок переспросит.
  const tail = afterUnclosedOpen(body);
  if (tail !== null) {
    const split = splitUnclosedPlan(tail);
    if (split.prose) {
      logEvent(
        'warn',
        'turn',
        'Модель не закрыла </thinking> и продолжила сценой внутри блока — ' +
          'план отделён от прозы по разметке списка, ход не потерян.'
      );
    }
    body = split.prose;
    // extractThinking на незакрытом теге отдаёт пустоту — план брать неоткуда,
    // кроме как отсюда. Без этого он бесследно пропадал бы из журнала.
    if (!plan) plan = split.plan;
  }

  // Форма, вытекшая в ответ (см. dropLeakedPlan) — до разбора сводки: она может
  // стоять и перед ней.
  const leaked = dropLeakedPlan(body);
  if (leaked.plan) {
    logEvent(
      'warn',
      'turn',
      'Модель написала чек-лист прямо в ответе вместо своего размышления — вырезан, ход не потерян.'
    );
    body = leaked.prose;
    if (!plan) plan = leaked.plan;
  }

  let worldState: WorldStateUpdate | undefined;
  // Последняя разобравшаяся: добранная сводка стоит после битой.
  for (const m of [...body.matchAll(STATE_RE)].reverse()) {
    worldState = safeParseState(m[1]);
    if (worldState) break;
  }

  let prose = dropPrefill(stripServiceBlocks(body), opts?.prefill);
  if (opts?.guard !== false) prose = trimImpersonation(prose, opts?.userName || '');

  return { prose, worldState, plan, choices: parseChoicesBlock(body) };
}

// Лишняя запятая перед скобкой — самая частая порча JSON у моделей. Чинить её
// дешевле, чем добирать сводку отдельным запросом.
function parseLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.replace(/,(\s*[}\]])/g, '$1'));
  }
}

function safeParseState(text: string): WorldStateUpdate | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  let obj: unknown;
  try {
    obj = parseLoose(trimmed);
  } catch {
    logEvent('warn', 'turn', 'Служебный блок состояния пришёл невалидным JSON — сводка мира за этот ход не применена');
    return undefined;
  }
  const res = worldStateSchema.safeParse(obj);
  if (!res.success) {
    logEvent('warn', 'turn', 'Служебный блок состояния не по схеме: ' + res.error.issues[0]?.message);
    return undefined;
  }
  return (res.data as WorldStateUpdate) ?? undefined;
}

// Ход в терминах движка: одна narration-бита со всей прозой. Так весь конвейер
// новеллы (applyTurn → история → память → свёртка → Game Master) работает без
// единой правки, а разница между режимами остаётся ровно там, где она есть, —
// в промпте и в показе.
export function rpTurn(state: RuntimeState, prose: string, worldState?: WorldStateUpdate, choices: Choice[] = []): AiTurn {
  return {
    scene: {
      backgroundId: state.currentBackgroundId,
      musicMood: state.currentMusicMood,
      sfxId: null,
      cutsceneCgId: null,
    },
    beats: prose ? [{ type: 'narration', text: prose }] : [],
    statChanges: [],
    choices,
    chapterEvent: null,
    worldState,
  };
}
