import { probePrefix } from '../cacheProbe';
import { noteSpend, type SentSize } from '../spendLog';
import { countTokens } from '../tokenCount';
import { repairChunkBreaks } from '../chunkSeams';
import { noteActiveModel, parseUsage, recordUsage, takeLastUsage } from '../tokenCalibration';
import type { LlmMessage, ApiConnection } from '../../shared/types';
import { postProcessPrompt, type PromptNames } from '../promptPostProcess';
import { getPresetSettings } from '../presetSettings';
import { getApiKey } from '../keys';
import { getConnection } from '../connection';
import { logEvent } from '../../shared/logStore';
import { pushToast } from '../../shared/toast';
import { estimateTokens } from '../../shared/utils';
import { isBlocked, mayAdapt, ruleFor, strictMode } from '../modelControl';
import { beginTrace, updateTrace, type Attempt, type EngineNote, type RequestTrace, type TraceHandle } from '../requestTrace';
import { ContextOverflowError, gatewayKey, isProxyErrorReply, learnOverflow, overflowMessage, parseContextOverflow } from '../gatewayLimit';

export interface CompletionRequest {
  system: string;
  messages: LlmMessage[];
  // Своё подключение вместо основного (ассистент на другой, например более дешёвой
  // модели). keyRole — под каким именем лежит его ключ. Всё остальное — поток,
  // починки капризов шлюзов, журнал — работает так же, как у основного.
  connection?: { conn: ApiConnection; keyRole: string };
  model?: string;
  temperature: number;
  // Опциональный префилл: начало ответа ассистента (напр. '{"scene":') для
  // стабилизации чистого JSON. Провайдер добавляет его как хвостовой assistant-
  // message и ПРЕПЕНДИТ обратно к результату, чтобы вернуть полный текст.
  prefill?: string;
  // Потолок токенов ответа. Без него многие шлюзы режут ответ по своему низкому
  // дефолту (512/1024) — отсюда «всегда короткий ход». Считаем от длины хода.
  maxTokens?: number;
  // Ход рассказчика: если ответ обрежется по потолку, сказать игроку прямо (тостом),
  // а не только в журнале. У служебных запросов (саммари, сводка) свои сообщения.
  reportCut?: boolean;
  // Карта запроса от сборщика — для панели «Что уходит модели». Есть только у хода.
  trace?: RequestTrace;
  traceHandle?: TraceHandle;
  // На что запрос — для журнала расхода («Ход», «Свёртка памяти», «Game Master»…).
  purpose?: string;
  // Глубина размышления reasoning-моделей → reasoning_effort. Меньше = быстрее.
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'max';
  // Ядерная выборка и штрафы за повтор (−2…2). Уходят, только если заданы:
  // молчание тут значит «решай сам», а не «ноль».
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  // Погасить РОДНУЮ думалку модели. У DeepSeek это делается своим полем
  // thinking:{type:'disabled'} — и без него ни температура, ни штрафы за повтор
  // не действуют вовсе. Шлём ТОЛЬКО тем, кто это поле понимает (см. ниже).
  disableNativeThinking?: boolean;
  // Картинки к ПОСЛЕДНЕМУ ходу игрока (vision): фото, которое герой отправил в
  // мессенджере. Модель без поддержки картинок отвечает 400 — тогда провайдер
  // повторяет запрос без вложений, и переписка продолжается по текстовой пометке.
  attachments?: { mime: string; b64: string }[];
  // Стоп-строки: генерация обрывается, как только модель их написала. В текстовом
  // РП это вторая линия обороны от «модель пишет за игрока» — промпт первая.
  stop?: string[];
  // Имена героя и главного собеседника. Нужны методу обработки промпта «одним
  // сообщением»: там роли схлопываются, и реплики приходится подписывать.
  names?: PromptNames;
  // Потоковый вывод: движок отдаёт колбэк, провайдер зовёт его на каждый кусок
  // текста. Отсутствует — обычная генерация одним ответом.
  onDelta?: (chunk: string) => void;
  // Куски СКРЫТОГО РАЗМЫШЛЕНИЯ модели. Reasoning-модели (GLM, DeepSeek, o-серия
  // через шлюзы) шлют его ОТДЕЛЬНЫМ полем дельты — reasoning_content или reasoning,
  // — а не в content. Пока идёт размышление, в content не приходит НИ БАЙТА: у
  // моделей, думающих минуту-две, экран всё это время выглядел мёртвым, хотя поток
  // исправно шёл. Этот колбэк и есть доказательство жизни для игрока.
  onReasoning?: (chunk: string) => void;
  // Отмена генерации: сигнал прерывания fetch (кнопка «Отменить» в игре).
  signal?: AbortSignal;
}

export interface Provider {
  complete(conn: ApiConnection, apiKey: string, req: CompletionRequest): Promise<string>;
  // Потоковая генерация. НАМЕРЕННО отдельным методом, а не флагом внутри complete:
  // там живут все починки капризов шлюзов (400 на reasoning_effort, на префилл, на
  // картинки), и вплетать в них поток значило бы рисковать рабочим путём ради
  // необязательной фичи. Здесь — только счастливый путь; на любой ошибке ДО первого
  // куска текста движок откатывается на обычный complete со всеми его починками.
  completeStream?(
    conn: ApiConnection,
    apiKey: string,
    req: CompletionRequest,
    onDelta: (chunk: string) => void
  ): Promise<string>;
  listModels(conn: ApiConnection, apiKey: string): Promise<string[]>;
}

// Ошибка потока, случившаяся ДО первого куска текста: можно молча переиграть
// обычным запросом. После первого куска откат уже виден игроку, и мы его не делаем.
export class StreamNotStarted extends Error {}

// Поток ОТКРЫЛСЯ, но замолчал. Отдельный класс, и это принципиально: обычный
// StreamNotStarted означает «шлюз так не умеет» и лечится переигрыванием без
// потока. Молчание — совсем другое: соединение живо, просто модель долго думает.
// Переигрывать его обычным запросом — значит заново ждать столько же, но уже
// вслепую; честнее сказать правду и дать нажать «Повторить».
export class StreamStalled extends Error {}

// Читает SSE-поток построчно. Кадры разделяются пустой строкой; нас интересуют
// только строки data:. \r\n нормализуем — их шлют некоторые шлюзы, и без этого
// разделитель кадра не находится вовсе.
//
// СТОРОЖЕВОЙ ТАЙМЕР: если провайдер молчит дольше staleMs между кусками (включая
// самый первый), считаем соединение зависшим и обрываем его сами — иначе намертво
// вставший запрос ничем не отличим от работающего, и ждать пришлось бы бесконечно.
// Уже пришедший текст при этом не теряется: обрыв ПОСЛЕ первого куска отдаёт то,
// что успело прийти.
//
// Порог считаем от худшего ЧЕСТНОГО случая, а не от среднего. Прежние 45 с вредили
// ровно тем, кого должны были спасать: GLM-5.x, Kimi K3 и прочие «всегда думающие»
// молчат по полторы-две минуты, пока размышляют, — и сторож убивал живой поток на
// середине работы, а ход уходил на нестриминговый путь, где ждать столько же, но
// уже вслепую. Лучше подождать лишнюю минуту, чем оборвать почти готовый ответ.
async function readSse(
  res: Response,
  onData: (data: string) => void,
  staleMs = 180000
): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) throw new StreamNotStarted('Поток недоступен: у ответа нет тела');
  const dec = new TextDecoder();
  let buf = '';
  const emitFrame = (frame: string) => {
    for (const line of frame.split('\n')) {
      const t = line.trimStart();
      if (t.startsWith('data:')) onData(t.slice(5).trim());
    }
  };
  for (;;) {
    let settled = false;
    let timer!: ReturnType<typeof setTimeout>;
    const chunk = await new Promise<{ done: boolean; value?: Uint8Array }>((resolve, reject) => {
      timer = setTimeout(() => {
        settled = true;
        reject(
          new StreamStalled(
            `Провайдер молчал дольше ${Math.round(staleMs / 1000)} с — соединение оборвано с нашей стороны. ` +
              'Нажмите «Повторить»; если повторяется — модель слишком медленная для такого контекста.'
          )
        );
      }, staleMs);
      reader.read().then(
        (r) => {
          clearTimeout(timer);
          if (!settled) resolve(r);
        },
        (e) => {
          clearTimeout(timer);
          if (!settled) reject(e);
        }
      );
    }).catch((e) => {
      reader.cancel().catch(() => {});
      throw e;
    });
    const { done, value } = chunk;
    if (done) break;
    buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, '\n');
    let at: number;
    while ((at = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, at);
      buf = buf.slice(at + 2);
      emitFrame(frame);
    }
  }
  // Часть шлюзов закрывает поток без завершающей пустой строки — последний кадр
  // (конец фразы, счёт токенов) оставался в буфере и пропадал.
  buf = (buf + dec.decode()).replace(/\r\n/g, '\n');
  if (buf.trim()) emitFrame(buf);
}

// Текст ответа: строка ИЛИ массив частей ([{type:'text',text:'…'}]) — так отдают
// некоторые шлюзы (особенно для reasoning-моделей). null = поля вообще нет.
function normalizeContent(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    return v
      .map((p) => (typeof p === 'string' ? p : typeof (p as any)?.text === 'string' ? (p as any).text : ''))
      .join('');
  }
  return null;
}

const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1';
const DEFAULT_ANTHROPIC_BASE = 'https://api.anthropic.com/v1';

// Локальный прокси лаунчера (launcher/serve.mjs). Если приложение открыто через наш
// сервер, гоним запросы к провайдеру через /__proxy — это server-side запрос, CORS
// на него не действует (как в SillyTavern). Если прокси нет (чистая статика) —
// напрямую из браузера (тогда возможен CORS). Детект один раз.
let proxyState: 'unknown' | 'on' | 'off' = 'unknown';
let proxyProbe: Promise<void> | null = null;
let proxyCheckedAt = 0;
// Ответ «прокси нет» ПЕРЕПРОВЕРЯЕМ. Раньше он запоминался на весь сеанс вкладки, и
// это било дважды: страница, открытая в момент, когда сервер лежал (а он умел
// падать — см. launcher/serve.mjs), навсегда переключалась на прямые запросы из
// браузера, то есть на CORS-отказы у половины провайдеров; и наоборот, «прокси
// есть» держалось, даже когда сервера уже не было. Перепроверка редкая: здоровье
// локального сервера не меняется по десять раз в минуту.
const PROXY_RECHECK_MS = 15_000;

async function ensureProxy(): Promise<void> {
  if (proxyState === 'on') return;
  if (proxyState === 'off' && Date.now() - proxyCheckedAt < PROXY_RECHECK_MS) return;
  if (!proxyProbe) {
    const was = proxyState;
    proxyProbe = (async () => {
      try {
        const r = await fetch('/__proxy/health', { method: 'GET', cache: 'no-store' });
        proxyState = r.ok && r.headers.get('x-vn-proxy') === '1' ? 'on' : 'off';
      } catch {
        proxyState = 'off';
      }
      proxyCheckedAt = Date.now();
      proxyProbe = null;
      // В журнал пишем только СМЕНУ состояния — иначе перепроверка каждые 15 секунд
      // засорила бы его одинаковыми строками.
      if (proxyState !== was) {
        logEvent(
          'info',
          'net',
          proxyState === 'on'
            ? 'Локальный прокси активен — запросы к ИИ идут через сервер (без CORS).'
            : 'Локального прокси нет — прямые запросы из браузера (возможен CORS).'
        );
      }
    })();
  }
  await proxyProbe;
}

// Универсальный fetch: через прокси, если он есть; иначе напрямую.
//
// cache:'no-store' здесь ОБЯЗАТЕЛЕН, а не «на всякий случай». Через прокси у ВСЕХ
// запросов один и тот же адрес (/__proxy), а настоящий адрес провайдера сидит в
// заголовке x-target-url — HTTP-кэш браузера ключуется по URL и заголовок не
// различает. Стоило провайдеру отдать на GET /models обычный для CDN
// «cache-control: max-age=…», и дальше браузер возвращал ЭТОТ ответ на любой
// следующий GET через прокси: новые модели у старого провайдера не появлялись
// никогда, а только что добавленный провайдер получал чужой список (или пустоту).
// Прямые запросы (без прокси) кэшировались так же, просто по своему адресу.
export async function netFetch(url: string, init: RequestInit): Promise<Response> {
  await ensureProxy();
  if (proxyState === 'on' && /^https?:\/\//i.test(url)) {
    const headers = { ...((init.headers as Record<string, string>) || {}), 'x-target-url': url };
    try {
      return await fetch('/__proxy', { cache: 'no-store', ...init, headers });
    } catch (e) {
      // Сетевой сбой на ЛОКАЛЬНОМ адресе означает ровно одно: сервера лаунчера
      // больше нет. Сбрасываем состояние, чтобы следующий запрос проверил заново
      // (и подхватил перезапущенный лаунчер), и не выдаём эту ошибку за проблему
      // с провайдером — она совсем про другое.
      if ((e as Error)?.name === 'AbortError') throw e;
      proxyState = 'unknown';
      proxyProbe = null;
      throw new Error(
        'Локальный сервер (лаунчер) не отвечает — запрос к ИИ через него не прошёл. ' +
          'Проверьте окно терминала, где запущен start-omaya.sh: если оно закрылось или ' +
          'показывает ошибку, запустите лаунчер заново и повторите ход.'
      );
    }
  }
  return fetch(url, { cache: 'no-store', ...init });
}

// Доступен ли прокси (для индикатора в UI). Гарантирует, что детект запущен.
export async function isProxyActive(): Promise<boolean> {
  await ensureProxy();
  return proxyState === 'on';
}

// Принудительная перепроверка — кнопкой из «Подключения к ИИ». Нужна, когда
// лаунчер подняли уже после открытия страницы: ждать очередной перепроверки
// вслепую хуже, чем нажать и увидеть ответ сразу.
export async function recheckProxy(): Promise<boolean> {
  proxyState = 'unknown';
  proxyProbe = null;
  proxyCheckedAt = 0;
  await ensureProxy();
  return isProxyActive();
}

// Обёртка над fetch. Браузер НЕ раскрывает точную причину «Failed to fetch»
// (маскирует CORS/сеть/таймаут ради безопасности), поэтому не утверждаем, что это
// именно CORS — перечисляем реальные варианты и отдаём исходную ошибку как есть.
// Ретраев нет: решение повторить — за пользователем (кнопка «Повторить»).
async function apiFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await netFetch(url, init);
  } catch (e) {
    // Отмену пользователем пробрасываем как есть.
    if ((e as Error)?.name === 'AbortError') throw e;
    const detail = (e as Error)?.message || String(e);
    throw new Error(
      `Запрос к провайдеру не дошёл: «${detail}». Браузер не показывает точную причину — это одно из:\n` +
        `• CORS: провайдер не разрешает POST из браузера (тогда НЕ работает НИКОГДА на этом провайдере — модели-список грузится, а генерация нет). → шлюз с CORS (OpenRouter) или прокси.\n` +
        `• Сетевой сбой/таймаут: если ИНОГДА срабатывает — длинный запрос рвётся (у вас большой контекст). → уменьшите «Бюджет контекста» и возьмите модель побыстрее.\n` +
        `• Пресет: включённый префилл или «управляемое размышление» некоторые провайдеры не принимают. → попробуйте выключить их в пресете.\n` +
        `Точную причину видно в консоли браузера (там CORS помечен явно).`
    );
  }
}

// Автоповтор ПЕРВОГО запроса на явно транзиентных статусах (перегрузка/шлюз
// прилёг/лимит) — это НЕ починка капризов пресета (для того ниже своя логика на
// 400), а страховка от разовых сбоев шлюза/провайдера. Особенно заметно на менее
// обкатанных провайдерах (китайские шлюзы вроде z-ai/GLM чаще отдают 502 с
// «нечитаемым» телом — их гейтвей не всегда справляется с ответом бэкенда), но
// причина внешняя: наш запрос корректен, повторный тот же запрос обычно проходит.
//
// Просит шлюз подождать (Retry-After) — ждём сколько сказано, но не дольше
// MAX_RETRY_WAIT_MS: дольше честнее показать ошибку. Отмена прерывает и паузу.
const MAX_RETRY_WAIT_MS = 15_000;

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('Генерация отменена', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

async function withRetry(post: () => Promise<Response>, signal?: AbortSignal, maxRetries = 2): Promise<Response> {
  let res = await post();
  for (let i = 0; i < maxRetries && !res.ok && RETRYABLE.has(res.status); i++) {
    const asked = Number(res.headers.get('retry-after')) * 1000 || 0;
    if (asked > MAX_RETRY_WAIT_MS) break;
    const delay = Math.max(700 * (i + 1), asked);
    logEvent(
      'warn',
      'llm',
      `HTTP ${res.status} — похоже, временный сбой шлюза, а не наш запрос. Повтор ${i + 1}/${maxRetries} через ${delay} мс.`
    );
    await pause(delay, signal);
    res = await post();
  }
  return res;
}

// Поле гашения родной думалки понимают НЕ ВСЕ: у DeepSeek это thinking:{type},
// а для остальных лишнее поле в теле — риск получить 400 на ровном месте. Поэтому
// шлём его только тем, кто заведомо понимает, и запоминаем тех, кто не понял.
const NO_THINKING_FIELD_LS_KEY = 'nf_no_thinking_field';
const DEEPSEEK_RE = /deepseek/i;

// Параметры выборки, общие для обычного и потокового пути. Вынесены, чтобы пути
// не разъезжались: раньше каждый собирал тело сам, и добавленный в одном месте
// параметр молча не доезжал во втором.
function samplingFields(req: CompletionRequest, target: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (req.maxTokens) out[newMaxTokens.has(target) ? 'max_completion_tokens' : 'max_tokens'] = req.maxTokens;
  if (req.disableNativeThinking && DEEPSEEK_RE.test(target) && !noThinkingField.has(target)) {
    out.thinking = { type: 'disabled' };
  }
  if (isBlocked(target, 'sampling', noSampling.has(target))) return out;
  out.temperature = req.temperature;
  if (typeof req.topP === 'number') out.top_p = req.topP;
  if (typeof req.frequencyPenalty === 'number') out.frequency_penalty = req.frequencyPenalty;
  if (typeof req.presencePenalty === 'number') out.presence_penalty = req.presencePenalty;
  return out;
}

// ОТКАЗ ИЗ-ЗА ТЕМПЕРАТУРЫ ИЛИ ИМЕНИ ПОТОЛКА — запоминаем за моделью. Новые
// «думающие» (GPT-5, свежие Claude на шлюзах) не принимают температуру вовсе, и
// раньше это выяснялось КАЖДЫЙ ход заново: отказ потоку, отказ обычному запросу и
// лишь третий проходил — уже без потока, с пустым экраном до самого конца.
// Значение вне диапазона («must be between…») — не то же самое: не запоминаем.
const SAMPLING_KEYS = ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty'];
function learnParams(target: string, model: string, errText: string): boolean {
  let learned = false;
  if (/max_completion_tokens/i.test(errText) && !newMaxTokens.has(target)) {
    newMaxTokens.add(target);
    saveLsSet(NEW_MAX_TOKENS_LS_KEY, newMaxTokens);
    learned = true;
  }
  if (
    /temperature|top_p|(frequency|presence)_penalty/i.test(errText) &&
    /unsupported|not support|does ?n[o']t support|deprecated|not (allowed|permitted)|unknown|unrecognized|only the default/i.test(errText) &&
    mayAdapt(target, 'sampling') &&
    !noSampling.has(target)
  ) {
    noSampling.add(target);
    saveLsSet(NO_SAMPLING_LS_KEY, noSampling);
    learned = true;
    logEvent('warn', 'llm', `«${model}» не принимает температуру и штрафы — больше не шлём (ползунки выборки на неё не действуют).`);
  }
  return learned;
}

function requireModel(model: string | undefined): string {
  if (!model || !model.trim()) {
    throw new Error(
      'Не выбрана модель. Откройте «Подключение к ИИ» (🔌), нажмите ⟳ рядом с полем ' +
        '«Модель» и ВЫБЕРИТЕ модель вашего провайдера из списка (по умолчанию стоит ' +
        'gpt-4o-mini, которой у вашего провайдера может не быть).'
    );
  }
  return model;
}

// Человекочитаемая ошибка HTTP от провайдера. Тело часто — HTML-страница шлюза
// (nginx 504 и т.п.); её НЕ вываливаем сырьём, а даём короткое понятное объяснение
// по коду статуса. `bodyText` — уже прочитанный текст ответа (может быть пустым).
const HTTP_HINTS: Record<number, string> = {
  400: 'некорректный запрос — возможно, провайдер не принимает какие-то параметры (префилл/размышление в пресете) или имя модели.',
  401: 'неверный или отсутствующий API-ключ.',
  403: 'доступ запрещён (ключ, модель или регион недоступны).',
  404: 'не найдено — проверьте Base URL и имя модели.',
  408: 'таймаут запроса на стороне провайдера.',
  413: 'слишком большой запрос — уменьшите «Бюджет контекста».',
  429: 'слишком много запросов (rate limit) — подождите немного и повторите.',
  500: 'внутренняя ошибка сервера провайдера.',
  502: 'плохой шлюз (Bad Gateway) — временный сбой на стороне провайдера.',
  503: 'сервис недоступен (перегрузка/обслуживание) — попробуйте позже.',
  504: 'сервер провайдера не ответил вовремя (Gateway Time-out) — модель перегружена или слишком медленная.',
};
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

function htmlToText(s: string): string {
  const t = (s || '').trim();
  if (!t) return '';
  if (!/<[a-z!/]/i.test(t)) return t.slice(0, 300);
  const title = /<title[^>]*>([^<]+)<\/title>/i.exec(t)?.[1];
  if (title) return title.trim();
  return t
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

// Сообщение провайдера из тела ответа (JSON вида {error:{message}} у большинства
// OpenAI-совместимых шлюзов). Без него на 400 виден лишь наш общий хинт, а реальная
// причина («context length exceeded», «unknown model», «temperature not supported»)
// теряется — именно из-за этого «апи рабочий, а что не так — непонятно».
function providerMessage(bodyText: string): string {
  const t = (bodyText || '').trim();
  if (!t) return '';
  try {
    const j = JSON.parse(t);
    const m = j?.error?.message ?? j?.message ?? j?.error ?? j?.detail;
    if (typeof m === 'string' && m.trim()) return m.trim().slice(0, 300);
  } catch {
    /* не JSON — ниже разберём как текст/HTML */
  }
  return htmlToText(t);
}

// Отказ модели по фильтру безопасности. Приходит как обычный 400 (у Gemini —
// PROHIBITED_CONTENT/SAFETY), и общий хинт про «префилл/имя модели» тут прямо врёт:
// запрос корректный, модель просто отказалась работать с содержимым. Для 18+
// историй это штатная ситуация, и лечится она не параметрами, а другой моделью.
export function isContentFilterRefusal(bodyText: string): boolean {
  return /PROHIBITED_CONTENT|BLOCKLIST|SAFETY|blocked by .* API|content[_ ]filter|content[_ ]policy|responsible ?ai/i.test(
    bodyText || ''
  );
}

function providerHttpError(status: number, bodyText: string): Error {
  const detail = providerMessage(bodyText);
  if (isContentFilterRefusal(bodyText)) {
    return new Error(
      `Модель отказалась обрабатывать содержимое (фильтр безопасности провайдера, HTTP ${status}). ` +
        `Запрос корректный — дело в контенте истории. Что помогает: включить сменщика для таких сцен (🔌 → 🔞 Сменщик), выбрать другую модель ` +
        `(Game Master → Саммари → своё подключение для свёртки) или включить jailbreak-блок в пресете.` +
        (detail ? `\nОтвет провайдера: ${detail}` : '')
    );
  }
  const hint = HTTP_HINTS[status];
  if (hint) {
    const tail = RETRYABLE.has(status)
      ? ' Нажмите «Повторить»; если повторяется — возьмите модель побыстрее или уменьшите контекст.'
      : '';
    // Текст провайдера показываем ВСЕГДА, когда он есть: он точнее нашего хинта.
    return new Error(`Провайдер вернул ${status}: ${hint}${tail}${detail ? `\nОтвет провайдера: ${detail}` : ''}`);
  }
  return new Error(`Провайдер вернул ${status}${detail ? `: ${detail}` : ''}`);
}

// Размышление съело весь потолок, до текста не дошло. В тексте ошибки есть слово
// «reasoning», но ступень тут ни при чём: поднимать её — значит думать ещё дольше, а
// повторять с тем же потолком бесполезно. Говорим прямо, что поменять.
const isOutputExhausted = (errText: string) =>
  /(token limit|max_(completion_)?tokens)[^.]{0,40}exhausted|exhausted by[^.]{0,30}(reasoning|thinking)|increase max_(completion_|output_)?tokens/i.test(errText);
function outputExhausted(req: CompletionRequest, errText: string): Error {
  return new Error(
    `Модель потратила весь потолок ответа (${req.maxTokens ?? '?'} ток.) на размышление, на текст не осталось. ` +
      'Увеличьте «Потолок ответа» или уменьшите глубину размышления в пресете.' +
      `\nОтвет провайдера: ${providerMessage(errText)}`
  );
}

// Модель отказала, а менять запрос игрок запретил: называем причину и место, где
// это решается, вместо общей догадки «проверьте параметры».
function refusedAsSet(errText: string): Error {
  return new Error(
    `Модель не приняла запрос в таком виде, а менять его движку запрещено (☰ → «Что уходит модели» → «Контроль модели»).\n` +
      `Ответ шлюза: ${providerMessage(errText) || '400 без пояснения'}`
  );
}

// Пустые сообщения — частая причина 400 («content must not be empty») у Anthropic,
// Gemini и ряда шлюзов. В наш промпт они попасть не должны, но подстраховываемся
// централизованно, чтобы одна пустая заметка не роняла весь ход.
function sanitizeMessages(msgs: LlmMessage[]): LlmMessage[] {
  return msgs.filter((m) => typeof m.content === 'string' && m.content.trim().length > 0);
}

// Прикрепляет картинки к последнему сообщению игрока. Формат частей — общий для
// OpenAI-совместимых (image_url с data-URL); у Anthropic своя форма (см. ниже).
function attachImagesOpenAi(
  msgs: { role: string; content: unknown }[],
  attachments: { mime: string; b64: string }[]
): void {
  const idx = msgs.map((m) => m.role).lastIndexOf('user');
  if (idx < 0) return;
  const text = typeof msgs[idx].content === 'string' ? (msgs[idx].content as string) : '';
  msgs[idx] = {
    role: 'user',
    content: [
      { type: 'text', text },
      ...attachments.map((a) => ({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${a.b64}` } })),
    ],
  };
}

// Ограничение НЕ провайдерское, а МОДЕЛЬНОЕ: семейство Gemini на OpenAI-совместимой
// ручке отвечает «Requests ending with a model turn are not supported» — то есть
// запрос не может заканчиваться ходом ассистента, а именно так уходит префилл. На
// том же шлюзе GPT/Claude-модели префилл принимают, поэтому ключ — base + МОДЕЛЬ,
// а не провайдер целиком. Узнаём только по 400, поэтому запоминаем и сохраняем
// между перезагрузками: иначе после каждого F5 первый ход снова стоил бы двух
// запросов. Список чинится сам — если модель начнёт принимать префилл, достаточно
// очистить его в настройках браузера.
const NO_PREFILL_LS_KEY = 'nf_no_prefill_targets';
const targetKey = (base: string, model: string) => `${base}::${model}`;

// Модели, которые ДУМАЮТ ВСЕГДА и не принимают «выключить размышление». GLM-5.3 —
// характерный пример: на reasoning_effort:"none" отвечает 400 (код 1210) с текстом
// «This model always engages in thinking and cannot be disabled; please use low,
// high, or max»; допустимы ровно low | high | max, а значение по умолчанию — max.
//
// Почему это надо чинить отдельно, а не просто убирать параметр (как делает общая
// починка ниже): убрав его, мы получаем НЕ «без размышления», а самый тяжёлый
// режим max — модель уходит в глубокое обдумывание на десятки секунд, съедает им
// бюджет ответа, и на большом контексте шлюз успевает отвалиться по таймауту (502
// с нечитаемым телом). То есть «починка» делала ровно противоположное намерению.
// Поэтому здесь подменяем значение на 'low' — ближайшее к «не думай долго», —
// и запоминаем модель, чтобы следующие ходы уходили правильными с первого раза.
const ALWAYS_THINK_LS_KEY = 'nf_always_think_targets';

function loadLsSet(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    const v = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}
// ЗАБЫТЬ ВЫУЧЕННОЕ ПРО МОДЕЛЬ. Наборы ниже самообучаемы и живут в localStorage —
// это правильно (иначе каждый ход стоил бы лишнего круга запросов), но у этого
// есть обратная сторона: одна неудачная догадка залипает навсегда. Так и вышло с
// Gemini 3. Её 400 на reasoning_effort:'none' раньше не распознавался как «модель
// думает всегда», срабатывала общая ветка «параметр не понят» — и модель попадала
// в noEffortTargets. После этого ступень ей не слалась ВООБЩЕ, то есть она каждый
// ход брала свой дефолт (medium) и думала подолгу молча. Обновление кода само по
// себе такую запись не лечит: она уже лежит в браузере. Поэтому — разовая чистка.
const LEARNED_V_KEY = 'nf_learned_targets_v';
// v4: Gemini 4 (argon / carbon / hydrogen / neon) — на «none» отвечали 400, и
// общая ветка навсегда переставала слать им ступень: выбор глубины не действовал.
// v5: ошибка «размышление съело весь потолок» принималась за отказ от ступени, и
// low навсегда становился high. Выученные ступени забываем: верные выучатся заново.
const LEARNED_V = 5;

function forgetStaleLearned(): void {
  try {
    if (Number(localStorage.getItem(LEARNED_V_KEY) || 0) >= LEARNED_V) return;
    const raw = localStorage.getItem(NO_EFFORT_LS_KEY);
    if (raw) {
      // v2: Gemini. v3: GLM-5 и Kimi — «не шлём ступень» для них значило дефолт max,
      // самую долгую думалку; теперь им шлётся low (или выше, если low не примут).
      const kept = (JSON.parse(raw) as unknown[]).filter(
        (x) => typeof x === 'string' && !/gemini|glm|kimi/i.test(x)
      );
      localStorage.setItem(NO_EFFORT_LS_KEY, JSON.stringify(kept));
    }
    // Строками: сами константы объявлены ниже и здесь ещё не готовы.
    for (const k of ['nf_effort_floor', 'nf_effort_ceil']) localStorage.removeItem(k);
    localStorage.setItem(LEARNED_V_KEY, String(LEARNED_V));
  } catch {
    /* приватный режим — переживём */
  }
}

// Полный сброс выученного — руками из «Подключение к ИИ». Нужен, когда провайдер
// сменил поведение (или мы починили распознавание) и залипшая догадка мешает.
export function forgetLearnedModelQuirks(): void {
  for (const k of [
    NO_EFFORT_LS_KEY,
    ALWAYS_THINK_LS_KEY,
    NO_THINKING_FIELD_LS_KEY,
    NO_PREFILL_LS_KEY,
    THINK_OFF_OK_LS_KEY,
    THINK_OFF_NO_LS_KEY,
    EFFORT_FLOOR_LS_KEY,
    EFFORT_CEIL_LS_KEY,
    NO_SAMPLING_LS_KEY,
    NEW_MAX_TOKENS_LS_KEY,
    NO_STREAM_USAGE_LS_KEY,
  ]) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
    // Наборы уже загружены в память — чистим и их, иначе сброс подействовал бы
    // только после перезагрузки вкладки.
  }
  noEffortTargets.clear();
  alwaysThinkTargets.clear();
  thinkOffOk.clear();
  thinkOffNo.clear();
  effortFloor.clear();
  effortCeil.clear();
  noThinkingField.clear();
  noPrefillTargets.clear();
  noSampling.clear();
  newMaxTokens.clear();
  noStreamUsage.clear();
  logEvent('info', 'llm', 'Выученные особенности моделей сброшены — движок определит их заново.');
}

function saveLsSet(key: string, set: Set<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...set]));
  } catch {
    /* приватный режим — переживём, обойдёмся памятью сессии */
  }
}

// Семейства, про которые известно, что родную думалку у них не отключить. Это
// ЗАТРАВКА, а не истина: точный ответ даёт только отказ провайдера (см.
// rememberAlwaysThink), но ждать первого отказа — значит подарить пользователю
// один пыточно медленный ход на каждом новом браузере. Ошибка затравки дёшева:
// управляемое размышление просто уступит место родному, и ход всё равно пройдёт.
const ALWAYS_THINK_PATTERNS = /glm-?5|kimi-?k?[23]|deepseek-?(r1|reasoner)|minimax-?m[12]|gemini-?(?:[3-9]|\d{2})/i;

// GEMINI 3. Отдельный случай внутри «всегда думающих», и разница существенная.
//
// У Gemini 2.5 размышление выключалось (thinking_budget = 0), и наше 'none'
// доезжало как есть — модель отвечала сразу. У Gemini 3 выключить его НЕЛЬЗЯ:
// ступени low / medium / high, ПО УМОЛЧАНИЮ medium, а «none» такой ступени просто
// нет. Дальше происходило вот что: шлюз отвечал 400 (или молча игнорировал),
// общая починка убирала параметр, и модель брала свой дефолт — medium. То есть
// попытка сказать «не думай» приводила ровно к обратному: думает всегда и
// подолгу, а на OpenAI-совместимой ручке Google мысли наружу не отдаёт — на
// экране просто ничего не происходит минуту.
//
// Ступени тоже свои: 'max' у Gemini нет (потолок — high), а 'minimal' новые Flash
// (3.8) уже не принимают, поэтому самая низкая безопасная ступень — 'low'.
const GEMINI3_RE = /gemini-?(?:[3-9]|\d{2})/i;

// GEMINI 4 (gemini-4-argon / -carbon / -hydrogen / -neon, ноябрь 2026). Тоже
// думают всегда — выключить нельзя, «minimal» и thinking_budget дают 400.
// Ступени: Argon и Carbon — low / medium / high (по умолчанию medium); Hydrogen и
// Neon — ещё и xhigh (по умолчанию high). Источники: документация Gemini API
// (thinking, OpenAI compatibility) и разборы провайдеров — см. историю изменений.
const GEMINI4_XHIGH_RE = /gemini-?4[-_ .]?(hydrogen|neon)/i;

/** Ступень для Gemini 3+ из нашей шкалы: выкл → low, макс → xhigh (где есть) или high. */
function geminiLevel(target: string, e: string): string {
  if (e === 'none' || e === 'minimal') return 'low';
  if (e === 'max') return GEMINI4_XHIGH_RE.test(target) && !effortCeil.has(target) ? 'xhigh' : 'high';
  return e;
}

// Потолок: шлюз отказал в xhigh (не пропускает его или модель не та) — дальше high.
const EFFORT_CEIL_LS_KEY = 'nf_effort_ceil';
const effortCeil = loadLsSet(EFFORT_CEIL_LS_KEY);
function rememberNoXhigh(target: string): void {
  effortCeil.add(target);
  saveLsSet(EFFORT_CEIL_LS_KEY, effortCeil);
}

/** Отказ «параметр reasoning_effort неизвестен» — только тогда его можно перестать слать. */
function isUnknownEffortParam(text: string): boolean {
  return (
    /(unknown|unrecognized|unexpected|unsupported|extra|invalid)\s+(\w+\s+){0,2}(field|param(eter)?|argument|key|input)s?\b.{0,80}reasoning_effort/i.test(text) ||
    /reasoning_effort.{0,80}(unknown|unrecognized|not (a )?(valid|supported|permitted|allowed) (field|param(eter)?|argument)|extra (inputs?|fields?) (are )?not permitted)/i.test(text)
  );
}

const alwaysThinkTargets = loadLsSet(ALWAYS_THINK_LS_KEY);

// ЧТО РЕАЛЬНО УШЛО. Выбор глубины в пресете — намерение; модели уходит то, что
// из него получилось (подмена ступени, «не шлём», управляемое размышление). Без
// этой строки «настройка не влияет» и «модель её игнорирует» выглядели одинаково.
export interface SentEffort {
  model: string;
  requested?: string;
  sent?: string;
  at: number;
}
const SENT_EFFORT_LS_KEY = 'nf_last_effort';
export function noteSentEffort(model: string, requested: string | undefined, sent: string | undefined): void {
  try {
    localStorage.setItem(SENT_EFFORT_LS_KEY, JSON.stringify({ model, requested, sent, at: Date.now() }));
  } catch {
    /* ignore */
  }
}
export function lastSentEffort(): SentEffort | null {
  try {
    const v = JSON.parse(localStorage.getItem(SENT_EFFORT_LS_KEY) || 'null');
    return v && typeof v.model === 'string' ? v : null;
  } catch {
    return null;
  }
}
/** Выучено ли «этой модели ступень не слать» (для подсказки в пресете). */
export function effortSuppressed(baseUrl: string | undefined, model: string | undefined): boolean {
  const base = (baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, '');
  return !!model && noEffortTargets.has(targetKey(base, model)) && !alwaysThinks(targetKey(base, model));
}
function rememberAlwaysThink(key: string): void {
  alwaysThinkTargets.add(key);
  saveLsSet(ALWAYS_THINK_LS_KEY, alwaysThinkTargets);
}

// Модели, которые reasoning_effort не принимают ВООБЩЕ. Таких два сорта, и внешне
// они неразличимы: одни про параметр не слышали, другие знают, но принимают не
// все ступени (Kimi K3 на момент выхода понимал только "max"). Итог один — параметр
// слать нельзя, глубину размышления придётся оставить на усмотрение модели.
// Запоминаем, чтобы не платить лишним кругом запросов на каждом ходу.
const NO_EFFORT_LS_KEY = 'nf_no_effort_targets';
// Чистка ДО загрузки набора: иначе залипшая запись про Gemini доехала бы до
// памяти и продолжила действовать весь сеанс (см. forgetStaleLearned).
forgetStaleLearned();
const noEffortTargets = loadLsSet(NO_EFFORT_LS_KEY);

const noThinkingField = loadLsSet(NO_THINKING_FIELD_LS_KEY);
const NO_SAMPLING_LS_KEY = 'nf_no_sampling';
const noSampling = loadLsSet(NO_SAMPLING_LS_KEY);
const NEW_MAX_TOKENS_LS_KEY = 'nf_new_max_tokens';
const newMaxTokens = loadLsSet(NEW_MAX_TOKENS_LS_KEY);
function rememberNoThinkingField(key: string): void {
  noThinkingField.add(key);
  saveLsSet(NO_THINKING_FIELD_LS_KEY, noThinkingField);
}
function rememberNoEffort(key: string): void {
  noEffortTargets.add(key);
  saveLsSet(NO_EFFORT_LS_KEY, noEffortTargets);
}

// Отказ вида «эта модель всегда думает». Ловим и по коду 1210, и по тексту: коды
// у шлюзов-перепродавцов теряются, а формулировка довольно устойчивая.
function isThinkingRequiredError(text: string): boolean {
  return (
    /1210/.test(text) ||
    /always\s+(engages?\s+in\s+)?think/i.test(text) ||
    /think\w*.{0,40}can\s?not\s+be\s+disabled?/i.test(text) ||
    /use\s+low,?\s*high,?\s*(or\s*)?max/i.test(text) ||
    // Gemini 3: «thinking level minimal is not supported», «thinking_level must be
    // one of low, medium, high». Отдельные формулировки — потому что итог тот же:
    // параметр убирать нельзя, надо подменить ступень.
    /thinking[_ ]?level/i.test(text) ||
    /(minimal|none)\b.{0,40}not\s+supported/i.test(text)
  );
}

// Значение reasoning_effort, пригодное для конкретной модели. Для «всегда думающих»
// none/medium недопустимы: none → low (ближайшее по смыслу «думай поменьше»),
// medium → high (из доступных ступеней это следующая вверх).
function effortFor(target: string, effort: string | undefined): string | undefined {
  // «Всегда думающей» ступень не слать нельзя: без неё она берёт дефолт — max.
  // Слово игрока важнее догадок: «никогда» — не шлём, «всегда» — ровно выбранное.
  const rule = ruleFor(target, 'effort');
  if (rule === 'never') return undefined;
  if (rule === 'always' || strictMode()) return effort;
  if (noEffortTargets.has(target) && !alwaysThinks(target)) return undefined;
  if (!effort || !alwaysThinks(target)) return effort;
  // 'none' такая модель всё равно не примет, а МОЛЧАТЬ нельзя: без параметра она
  // берёт свой дефолт, который заведомо глубже. Берём самую низкую ступень.
  let e = effort === 'none' ? 'low' : effort;
  // Gemini 3+: low/medium/high (у Gemini 4 Hydrogen и Neon ещё xhigh).
  if (GEMINI3_RE.test(target)) return geminiLevel(target, effort);
  // GLM-5.x, Kimi и прочие: только low / high / max, medium они не понимают.
  if (e === 'medium') e = 'high';
  // Шлюз уже отказал в low — шлём самую низкую из принятых им.
  const floor = effortFloor.get(target);
  if (floor && EFFORT_ORDER.indexOf(floor) > EFFORT_ORDER.indexOf(e)) e = floor;
  return e;
}

// ВЫКЛЮЧИТЬ РОДНУЮ ДУМАЛКУ У «ВСЕГДА ДУМАЮЩИХ». На официальных API GLM-5.3 и
// Kimi K3 она обязательна, но игрок часто ходит через прокси и не знает, к кому:
// часть провайдеров (Together, сборки на vLLM/SGLang) открытые веса умеет
// запускать без размышления. Поэтому просим выключить всеми известными полями
// сразу и смотрим на ответ: размышления в нём нет — выключилась, запоминаем и
// отдаём ход нашему короткому плану; отказ или модель всё равно думала —
// запоминаем и дальше шлём только самую низкую ступень.
const THINK_OFF_OK_LS_KEY = 'nf_think_off_ok';
const THINK_OFF_NO_LS_KEY = 'nf_think_off_no';
const thinkOffOk = loadLsSet(THINK_OFF_OK_LS_KEY);
const thinkOffNo = loadLsSet(THINK_OFF_NO_LS_KEY);
const OFF_FIELD_KEYS = ['reasoning', 'thinking', 'chat_template_kwargs'] as const;

function offFields(target: string, effort: string | undefined): Record<string, unknown> {
  if (!mayAdapt(target, 'effort')) return {};
  if (effort !== 'none' || !ALWAYS_THINK_PATTERNS.test(target) && !alwaysThinkTargets.has(target)) return {};
  if (thinkOffNo.has(target) || GEMINI3_RE.test(target)) return {};
  return {
    reasoning: { enabled: false }, // OpenRouter, Together
    thinking: { type: 'disabled' }, // Z.ai, Moonshot, DeepSeek
    chat_template_kwargs: { thinking: false, enable_thinking: false }, // vLLM / SGLang
  };
}
function hasOffFields(b: Record<string, unknown>): boolean {
  return OFF_FIELD_KEYS.some((k) => k in b);
}
function dropOffFields(b: Record<string, unknown>): void {
  for (const k of OFF_FIELD_KEYS) delete b[k];
}

// Итог попытки выключить: thought — пришло ли размышление в ответе.
function settleThinkOff(target: string, model: string, thought: boolean): void {
  if (!thought) {
    if (thinkOffOk.has(target)) return;
    thinkOffOk.add(target);
    saveLsSet(THINK_OFF_OK_LS_KEY, thinkOffOk);
    logEvent('info', 'llm', `«${model}»: родная думалка выключилась через провайдера — дальше работает короткий план движка.`);
    pushToast('success', `«${model}»: думалку удалось выключить — ходы пойдут быстрее.`);
    return;
  }
  const wasOk = thinkOffOk.delete(target);
  if (wasOk) saveLsSet(THINK_OFF_OK_LS_KEY, thinkOffOk);
  if (thinkOffNo.has(target)) return;
  thinkOffNo.add(target);
  saveLsSet(THINK_OFF_NO_LS_KEY, thinkOffNo);
  logEvent(
    'info',
    'llm',
    `«${model}»: провайдер не выключает думалку — шлём самую низкую ступень (${effortFor(target, 'none') ?? 'low'}).`
  );
}
function rejectThinkOff(target: string, model: string): void {
  thinkOffNo.add(target);
  saveLsSet(THINK_OFF_NO_LS_KEY, thinkOffNo);
  logEvent('info', 'llm', `«${model}»: провайдер не принял выключение думалки — шлём самую низкую ступень.`);
}

// Самая низкая ступень, которую шлюз принял: low → high → max. «Не слать вовсе»
// для такой модели — это max, поэтому лестница, а не отказ от параметра.
const EFFORT_ORDER = ['low', 'high', 'max'];
const EFFORT_FLOOR_LS_KEY = 'nf_effort_floor';
const effortFloor: Map<string, string> = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(EFFORT_FLOOR_LS_KEY) || '{}');
    return new Map(Object.entries(v).filter((x): x is [string, string] => typeof x[1] === 'string'));
  } catch {
    return new Map();
  }
})();
function raiseEffortFloor(target: string, rejected: string | undefined): string | undefined {
  const next = EFFORT_ORDER[EFFORT_ORDER.indexOf(rejected ?? 'low') + 1];
  if (!next) return undefined;
  effortFloor.set(target, next);
  try {
    localStorage.setItem(EFFORT_FLOOR_LS_KEY, JSON.stringify(Object.fromEntries(effortFloor)));
  } catch {
    /* ignore */
  }
  return next;
}

function alwaysThinks(target: string): boolean {
  return alwaysThinkTargets.has(target) || ALWAYS_THINK_PATTERNS.test(target);
}

// Думает ли выбранная модель ВСЕГДА, без возможности это выключить. Спрашивает
// сборка промпта: управляемому размышлению на такой модели делать нечего — оно
// не заменяет родную думалку, а ДОБАВЛЯЕТСЯ к ней, и ход думается дважды.
// Дойдёт ли префилл до выбранной модели. Спрашивает движок: накопитель потока
// засевается префиллом (модель его «продолжает», а не повторяет), но у моделей из
// noPrefillTargets — Gemini на OpenAI-совместимой ручке первый в списке — провайдер
// его не шлёт и обратно не приклеивает. Засеять им накопитель значит показывать
// игроку текст с призрачным <thinking>, которого в готовом ответе нет: лента и
// история разъехались бы.
export function modelTakesPrefill(model?: string, conn = getConnection()): boolean {
  const base = (conn.baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, '');
  const name = model || conn.model || '';
  return !name || prefillRouteOf(targetKey(base, name)) === 'real';
}

/** Как префилл доедет до модели: ходом ассистента, просьбой в конце или никак. */
export type PrefillRoute = 'real' | 'text' | 'off';
function prefillRouteOf(target: string): PrefillRoute {
  const rule = ruleFor(target, 'prefill');
  if (rule === 'text' || rule === 'never') return rule === 'text' ? 'text' : 'off';
  return isBlocked(target, 'prefill', noPrefillTargets.has(target)) ? 'text' : 'real';
}
export function prefillRoute(conn = getConnection()): PrefillRoute {
  return prefillRouteOf(connTarget(conn));
}

/** Ключ модели в правилах и в выученном: адрес + имя. */
export function connTarget(conn: ApiConnection, model = conn.model): string {
  return targetKey((conn.baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, ''), model || '');
}

/** Что движок выучил про модель — для панели контроля. */
export function learnedAbout(target: string): { prefill: boolean; sampling: boolean; effort: boolean; alwaysThinks: boolean } {
  return {
    prefill: noPrefillTargets.has(target),
    sampling: noSampling.has(target),
    effort: noEffortTargets.has(target) && !alwaysThinks(target),
    alwaysThinks: alwaysThinks(target) && !thinkOffOk.has(target),
  };
}

// Отказ именно из-за хвостового хода ассистента (наш префилл).
function isPrefillRejection(errText: string): boolean {
  return /prefill|model turn|ending with (a |an )?(model|assistant)|last message.*(user|assistant)|must end with/i.test(errText);
}

// Префилл самого движка: открывающий тег. Просьбой его слать незачем — ту же
// инструкцию модель уже получила текстом.
const isEngineTag = (p = '') => /^\s*<(thinking|state)>\s*$/.test(p);

// Модель отвергла ход ассистента в конце: запоминаем и говорим об этом вслух.
function prefillRefused(target: string, model: string, prefill: string) {
  rememberNoPrefill(target);
  logEvent('warn', 'llm', `Модель «${model}» не поддерживает настоящий префилл (запрос не может заканчиваться ходом модели) — дальше он уходит ей просьбой в конце запроса.`);
  if (!isEngineTag(prefill)) {
    pushToast('info', `«${model}» не принимает настоящий префилл — он уходит просьбой в конце запроса. Изменить: ☰ → «Что уходит модели».`);
  }
}

// Сообщения запроса с учётом того, как слать префилл. Модели, которая не принимает
// ход ассистента в конце (Gemini), он уходит просьбой: слабее настоящего, но лучше,
// чем молча потерять. Отключается в «Контроле модели».
function openAiMessages(req: CompletionRequest, target: string): { messages: { role: string; content: unknown }[]; prefill: string } {
  // Пустая системная часть — законный случай: метод обработки «одним сообщением»
  // складывает её в первое user-сообщение. Слать пустой system нельзя, часть
  // шлюзов на нём отвечает 400 («content must not be empty»).
  const messages: { role: string; content: unknown }[] = [
    ...(req.system.trim() ? [{ role: 'system', content: req.system }] : []),
    ...sanitizeMessages(req.messages).map((m) => ({ role: m.role, content: m.content })),
  ];
  const route = req.prefill?.trim() ? prefillRouteOf(target) : 'off';
  // Открыть <thinking> за такую модель нельзя — просим начать с него последней строкой
  // запроса: сказанное раньше, среди прочих указаний, она пропускает.
  const opensPlan = /^\s*<thinking>\s*$/.test(req.prefill ?? '');
  if (route === 'text' && (opensPlan || !isEngineTag(req.prefill))) {
    const ask = opensPlan
      ? 'The very first characters of your reply are <thinking>. Write the steps listed above there, close </thinking>, then give the answer.'
      : `Begin your reply with exactly this text, then continue from it without any comment:\n${req.prefill}`;
    const last = messages[messages.length - 1];
    if (last?.role === 'user') last.content = `${last.content}\n\n${ask}`;
    else messages.push({ role: 'user', content: ask });
  }
  if (req.attachments?.length) attachImagesOpenAi(messages, req.attachments);
  const prefill = route === 'real' ? req.prefill! : '';
  if (prefill) messages.push({ role: 'assistant', content: prefill });
  return { messages, prefill };
}

/** Тело запроса, каким оно уйдёт с первой попытки (без модели и сообщений). */
function openAiParams(req: CompletionRequest, target: string, effort = effortFor(target, req.reasoningEffort), off = offFields(target, req.reasoningEffort)): Record<string, unknown> {
  return {
    ...(effort ? { reasoning_effort: effort } : {}),
    ...samplingFields(req, target),
    ...off,
    ...(req.stop?.length ? { stop: req.stop } : {}),
  };
}

// ЧЕМ ОТПРАВЛЕННОЕ ОТЛИЧАЕТСЯ ОТ НАСТРОЕННОГО. Сравниваем просьбу с телом, которое
// реально ушло, а не собираем заметки по веткам починок: так ни одна подстройка,
// в том числе будущая, не останется незамеченной.
export function describeChanges(req: CompletionRequest, body: Record<string, any>, target: string): EngineNote[] {
  const out: EngineNote[] = [];
  const by = (key: 'prefill' | 'sampling' | 'effort') =>
    ruleFor(target, key) ? 'Так вы выбрали в «Контроле модели».' : 'Модель отказалась это принимать, движок запомнил отказ.';
  const fix = 'Вкладка «Контроль модели»: там это можно включить обратно.';
  const last = body.messages?.[body.messages.length - 1];
  if (req.prefill?.trim() && !isEngineTag(req.prefill) && last?.role !== 'assistant') {
    const asText = prefillRouteOf(target) === 'text';
    out.push({ what: asText ? 'Префилл ушёл просьбой в конце запроса' : 'Префилл не отправлен', why: by('prefill'), fix });
  }
  const lost = (
    [
      ['температура', req.temperature, 'temperature'],
      ['top_p', req.topP, 'top_p'],
      ['штраф за частоту', req.frequencyPenalty, 'frequency_penalty'],
      ['штраф за присутствие', req.presencePenalty, 'presence_penalty'],
    ] as const
  ).filter(([, want, key]) => want !== undefined && !(key in body));
  if (lost.length) out.push({ what: `Не отправлено: ${lost.map(([n, v]) => `${n} ${v}`).join(', ')}`, why: by('sampling'), fix });
  if (req.reasoningEffort !== body.reasoning_effort && req.reasoningEffort) {
    out.push({
      what: `Глубина размышления: выбрано ${req.reasoningEffort}, ушло ${body.reasoning_effort ?? 'без параметра'}`,
      why: ruleFor(target, 'effort') ? by('effort') : 'Выбранную ступень эта модель, по данным движка, не принимает.',
      fix,
    });
  }
  if (hasOffFields(body) && !req.disableNativeThinking) {
    out.push({ what: 'Добавлены поля, выключающие размышление', why: 'Выбрано «Выкл», а модель из тех, что думают всегда.', fix });
  }
  if (req.disableNativeThinking && DEEPSEEK_RE.test(target) && !('thinking' in body)) {
    out.push({ what: 'Поле «выключить думалку» не отправлено', why: 'Шлюз его не принял.', fix: '«Забыть выученное» ниже — движок попробует снова.' });
  }
  if (req.onDelta && !body.stream) {
    out.push({ what: 'Ответ пришёл целиком, без стриминга', why: 'Потоковый запрос не удался, движок повторил его обычным.' });
  }
  if (req.attachments?.length && !body.messages?.some((m: any) => Array.isArray(m.content))) {
    out.push({ what: 'Картинка не отправлена', why: 'Модель не принимает изображения.' });
  }
  return out;
}

/** Черновик тела запроса — для предпросмотра. В сеть ничего не уходит. */
export function previewRequest(req: CompletionRequest): { body: Record<string, any>; notes: EngineNote[] } {
  const conn = req.connection?.conn ?? getConnection();
  const target = connTarget(conn);
  const shaped = postProcessPrompt(req.system, req.messages, getPresetSettings().promptProcessing, req.names || {});
  const r = { ...req, ...shaped };
  const body = { model: conn.model, messages: openAiMessages(r, target).messages, ...(req.onDelta ? { stream: true } : {}), ...openAiParams(r, target) };
  return { body, notes: describeChanges(r, body, target) };
}

// Каждая попытка — в карту запроса: тело как ушло, код ответа, текст отказа.
async function traced(req: CompletionRequest, target: string, body: Record<string, any>, send: () => Promise<Response>): Promise<Response> {
  const h = req.traceHandle;
  if (!h) return send();
  const attempt: Attempt = { body };
  updateTrace(h, { attempts: [...h.attempts, attempt] });
  const res = await send();
  attempt.status = res.status;
  if (!res.ok) attempt.error = providerMessage(await res.clone().text().catch(() => ''));
  updateTrace(h, { attempts: [...h.attempts], sentNotes: describeChanges(req, body, target) });
  return res;
}

// Семейство «многословно думающих» (GLM-5.x, Kimi, R1…), даже если родную
// думалку провайдер выключил: свой план они тоже расписывают пространно, поэтому
// им — короткий чек-лист.
export function modelIsVerboseThinker(model?: string, conn = getConnection()): boolean {
  const base = (conn.baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, '');
  const name = model || conn.model || '';
  return name ? alwaysThinks(targetKey(base, name)) && !GEMINI3_RE.test(name) : false;
}

/** Думает ли модель сама, что бы ни было выбрано для плана, — для запаса токенов. */
export function modelThinksNatively(conn = getConnection()): boolean {
  const t = connTarget(conn);
  return alwaysThinks(t) && !thinkOffOk.has(t);
}

/**
 * План, который автор поставил блоком в пресет, пишется в тегах и у моделей, думающих
 * всегда: только выписанный план виден и точно выполнен. Исключения — правило в
 * «Контроле модели» и GLM/Kimi: они расписывали бы его вдобавок к своему минутами.
 */
export function planGoesNative(fromBlock: boolean, conn = getConnection()): boolean {
  if (fromBlock && !ruleFor(connTarget(conn), 'plan') && !modelIsVerboseThinker(undefined, conn)) return false;
  return modelAlwaysThinks(undefined, conn);
}

export function modelAlwaysThinks(model?: string, conn = getConnection()): boolean {
  const base = (conn.baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, '');
  const name = model || conn.model || '';
  if (!name) return false;
  const t = targetKey(base, name);
  const plan = ruleFor(t, 'plan');
  if (plan) return plan === 'native';
  if (strictMode()) return false;
  // Провайдер умеет выключать её думалку — для движка она больше не «всегда думающая».
  return alwaysThinks(t) && !thinkOffOk.has(t);
}

const noPrefillTargets = loadLsSet(NO_PREFILL_LS_KEY);
function rememberNoPrefill(key: string): void {
  noPrefillTargets.add(key);
  saveLsSet(NO_PREFILL_LS_KEY, noPrefillTargets);
}

// Сколько символов уехало в запросе — для калибровки счёта токенов (см.
// tokenCalibration.ts). Картинки-вложения не считаем: их токены считаются иначе.
function promptCharsOf(messages: { content: unknown }[], system = ''): number {
  return messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), system.length);
}

// Шлюзы, которые не поняли stream_options (просьбу прислать usage в конце потока).
const NO_STREAM_USAGE_LS_KEY = 'nf_no_stream_usage';
const noStreamUsage = loadLsSet(NO_STREAM_USAGE_LS_KEY);
/** Перестали просить у шлюза счёт токенов в потоке — счётчик расхода слепнет. */
export function streamUsageDropped(baseUrl: string | undefined, model: string | undefined): boolean {
  return noStreamUsage.has(targetKey((baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, ''), model || ''));
}

const openAiCompatible: Provider = {
  async complete(conn, apiKey, req) {
    const base = (conn.baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, '');
    const model = requireModel(req.model || conn.model);
    const target = targetKey(base, model);
    const { messages, prefill } = openAiMessages(req, target);
    // Ход рассказчика: насколько начало запроса совпало с прошлым (для кэша).
    if (req.reportCut) probePrefix(model, messages);
    const body: Record<string, unknown> = { model, messages, ...openAiParams(req, target) };
    let offSent = hasOffFields(body);
    const post = (b: Record<string, unknown>) => (noteSentEffort(model, req.reasoningEffort, b.reasoning_effort as string | undefined), traced(req, target, b, () => apiFetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: req.signal,
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(b),
      })));
    let res = await withRetry(() => post(body), req.signal);
    // Адаптация под капризы шлюзов: параметры вне базового набора OpenAI-совместимые
    // провайдеры принимают по-разному. На 400 пробуем починить тело и повторить ОДИН раз:
    //  - reasoning_effort не знают многие (или не принимают 'none') → убираем;
    //  - новые модели OpenAI требуют max_completion_tokens вместо max_tokens.
    if (res.status === 400) {
      const errText = await res.text().catch(() => '');
      if (isOutputExhausted(errText)) throw outputExhausted(req, errText);
      // Отпечаток запроса в лог: по нему видно, ЧЕМ именно не понравился запрос —
      // ролями (последняя роль важна), префиллом, вложениями или размером.
      logEvent(
        'warn',
        'llm',
        `HTTP 400 · модель ${model} · роли: ${messages.map((m) => m.role[0]).join('')} · ` +
          `префилл: ${prefill ? 'да' : 'нет'} · вложений: ${req.attachments?.length ?? 0} · ` +
          `~${Math.round(JSON.stringify(body).length / 4)} ток.`,
        providerMessage(errText)
      );
      // Отказ из-за префилла к ступени размышления отношения не имеет. Раньше он
      // попадал и в её починку: у «всегда думающих» ступень навсегда поднималась до
      // high, хотя модель жаловалась совсем на другое.
      const prefillRejected = !!prefill && isPrefillRejection(errText);
      const b2 = { ...body };
      let fixes: string[] = [];
      // Отказ мог быть из-за полей выключения думалки: убираем все разом (какое из
      // них не понравилось, по тексту не понять) и запоминаем — ступень остаётся.
      if (hasOffFields(b2) && !prefillRejected) {
        dropOffFields(b2);
        offSent = false;
        rejectThinkOff(target, model);
        fixes.push('без выключения думалки');
      }
      // «Модель думает всегда» — ОТДЕЛЬНАЯ ветка, ДО общей починки ниже. Убрать
      // reasoning_effort здесь было бы худшим из возможных решений: без него такая
      // модель берёт свой дефолт — самую глубокую ступень (max), то есть ровно
      // противоположное тому, чего мы добивались значением 'none'. Подменяем на
      // допустимую ступень и запоминаем модель на будущее.
      // Шлюз не понял поле гашения думалки — убираем и запоминаем. Без этого
      // каждый ход стоил бы лишнего круга, а на части шлюзов — вовсе не проходил.
      if ('thinking' in b2 && /thinking/i.test(errText)) {
        rememberNoThinkingField(target);
        delete b2.thinking;
        fixes.push('без thinking');
        logEvent(
          'warn',
          'llm',
          `Шлюз не принял поле thinking для «${model}» — больше не шлём. Учтите: пока родная ` +
            'думалка модели включена, штрафы за повтор и температура на ней могут не действовать.'
        );
      }
      if (prefillRejected || !mayAdapt(target, 'effort')) {
        // ступень не трогаем
      } else if (b2.reasoning_effort === 'xhigh' && /xhigh|thinking[_ ]?level|reason/i.test(errText)) {
        // xhigh не принят (шлюз не пропускает или у модели его нет) — high, и запоминаем.
        rememberNoXhigh(target);
        b2.reasoning_effort = 'high';
        fixes.push('reasoning_effort xhigh → high');
      } else if ('reasoning_effort' in b2 && isThinkingRequiredError(errText)) {
        rememberAlwaysThink(target);
        const fixed = effortFor(target, req.reasoningEffort) ?? 'low';
        b2.reasoning_effort = fixed;
        fixes.push(`reasoning_effort → ${fixed} (модель думает всегда)`);
        logEvent(
          'warn',
          'llm',
          `Модель «${model}» не умеет выключать размышление (допустимы low/high/max). ` +
            `Ступень заменена на «${fixed}» — и запомнена, дальше запросы уйдут сразу правильными. ` +
            'Убирать параметр нельзя: без него модель берёт максимальную глубину и отвечает очень долго.'
        );
      } else if (
        'reasoning_effort' in b2 &&
        !fixes.includes('без выключения думалки') &&
        (/reason/i.test(errText) || !/max_tokens|max_completion|temperature|context|token/i.test(errText))
      ) {
        if (alwaysThinks(target)) {
          // Убрать ступень у «всегда думающей» — значит отдать её дефолту max.
          const up = raiseEffortFloor(target, b2.reasoning_effort as string);
          if (up) {
            b2.reasoning_effort = up;
            fixes.push(`reasoning_effort → ${up}`);
          } else {
            delete b2.reasoning_effort;
            fixes.push('без reasoning_effort');
          }
        } else {
          delete b2.reasoning_effort;
          fixes.push('без reasoning_effort');
          // Запоминаем, только если шлюз ПРЯМО сказал «такого параметра нет».
          if (isUnknownEffortParam(errText) && !GEMINI3_RE.test(target)) rememberNoEffort(target);
        }
      }
      if (/max_completion_tokens/i.test(errText) && 'max_tokens' in b2) {
        b2.max_completion_tokens = b2.max_tokens;
        delete b2.max_tokens;
        fixes.push('max_tokens → max_completion_tokens');
      }
      // Reasoning-модели (o-series, gpt-5 и их клоны на шлюзах) принимают только
      // temperature = 1 и отвечают 400 на любое другое значение.
      learnParams(target, model, errText);
      if (!mayAdapt(target, 'sampling')) {
        // выборку не трогаем
      } else if (noSampling.has(target) && 'temperature' in b2) {
        for (const k of SAMPLING_KEYS) delete b2[k];
        fixes.push('без температуры и штрафов');
      } else if (/temperature/i.test(errText) && 'temperature' in b2) {
        delete b2.temperature;
        fixes.push('без temperature');
      }
      // Шлюз не принимает запрос, оканчивающийся ходом ассистента (наш префилл).
      // Повторяем без него, перенеся смысл префилла в инструкцию последнего хода
      // игрока, и запоминаем шлюз — дальше сразу шлём в этой форме.
      if (prefillRejected && mayAdapt(target, 'prefill')) {
        prefillRefused(target, model, prefill);
        const msgs2 = openAiMessages(req, target).messages;
        res = await post({ ...b2, messages: msgs2 });
        if (!res.ok) throw providerHttpError(res.status, await res.text().catch(() => errText));
        const data = await res.json();
        const content = normalizeContent(data?.choices?.[0]?.message?.content);
        if (content === null) throw new Error('Пустой ответ провайдера');
        // Префилла в ответе нет (его не было в запросе) — не приклеиваем.
        return content;
      }
      // Модель не умеет картинки — повторяем без вложений: пусть ответит хотя бы
      // по текстовой пометке «герой прислал фото», а не роняет всю переписку.
      if (req.attachments?.length && /image|vision|multimodal|content.*type|unsupported/i.test(errText)) {
        const plain = openAiMessages({ ...req, attachments: undefined }, target).messages;
        logEvent('warn', 'llm', 'Модель не приняла картинку — повторяю запрос без вложения');
        res = await post({ ...b2, messages: plain });
        if (res.ok) {
          const data = await res.json();
          const content = normalizeContent(data?.choices?.[0]?.message?.content);
          if (content === null) throw new Error('Пустой ответ провайдера');
          return prefill ? prefill + content : content;
        }
        throw providerHttpError(res.status, await res.text().catch(() => errText));
      }
      // Контекст не влез: повторяем с тем же телом смысла нет — объясняем прямо.
      if (/context length|context_length|too many tokens|input token|maximum context|token count/i.test(errText)) {
        throw new Error(
          `Провайдер вернул 400: запрос не помещается в контекст модели.\n` +
            `Уменьшите «Бюджет контекста» в розетке (🔌 → Основное) или возьмите модель с бо́льшим контекстом.` +
            `\nОтвет провайдера: ${providerMessage(errText)}`
        );
      }
      if (!fixes.length) {
        if (strictMode() || ruleFor(target, 'prefill') || ruleFor(target, 'sampling') || ruleFor(target, 'effort')) throw refusedAsSet(errText);
        throw providerHttpError(400, errText);
      }
      logEvent('info', 'llm', `HTTP 400 — повторяю (${fixes.join(', ')})`);
      res = await post(b2);
      if (!res.ok) throw providerHttpError(res.status, await res.text().catch(() => errText));
    }
    if (!res.ok) throw providerHttpError(res.status, await res.text().catch(() => ''));
    const data = await res.json();
    const choice = data?.choices?.[0];
    const content = normalizeContent(choice?.message?.content);
    if (content === null) throw new Error('Пустой ответ провайдера');
    const usage = parseUsage(model, data?.usage, promptCharsOf(messages));
    if (usage) recordUsage(usage);
    if (offSent) {
      const r = normalizeContent(choice?.message?.reasoning_content ?? choice?.message?.reasoning) || '';
      const rTok = Number(data?.usage?.completion_tokens_details?.reasoning_tokens ?? 0);
      settleThinkOff(target, model, !!r.trim() || rTok > 0 || /<think>/i.test(content));
    }
    if (content.trim() && (choice?.finish_reason === 'length' || choice?.finish_reason === 'max_tokens')) {
      noteCut(req, `finish_reason: ${choice.finish_reason}`);
    }
    // Пустая строка при finish_reason=length — модель израсходовала бюджет на скрытое
    // «размышление» и до видимого текста не дошла. Логируем причину: иначе наверху
    // виден лишь пустой ответ (в мессенджере это выглядело как «три точки»).
    if (!content.trim()) {
      // Причин у пустого текста две, и путать их нельзя: фильтр безопасности
      // лечится другой моделью, а исчерпанный бюджет — лимитом токенов.
      const fr = String(choice?.finish_reason ?? '—');
      const filtered = /content[_ ]?filter|safety|blocked|prohibited/i.test(fr);
      logEvent(
        'error',
        'llm',
        filtered
          ? `Модель вернула пустой ответ по фильтру безопасности (finish_reason: ${fr}). Запрос корректный — ` +
              'дело в содержимом. Возьмите для этой задачи другую модель или включите jailbreak-блок в пресете.'
          : `Пустой текст в ответе (finish_reason: ${fr}). ` +
              'Вероятно, весь бюджет токенов ушёл на reasoning — увеличьте лимит или снизьте глубину размышления.'
      );
    }
    return prefill ? prefill + content : content;
  },
  async completeStream(conn, apiKey, req, onDelta) {
    const base = (conn.baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, '');
    const model = requireModel(req.model || conn.model);
    const target = targetKey(base, model);
    let { messages, prefill } = openAiMessages(req, target);
    if (req.reportCut) probePrefix(model, messages);
    // Та же поправка ступени, что и в обычном пути: «всегда думающая» модель
    // отвергла бы 'none'/'medium', а откат на обычный запрос стоил бы лишнего
    // круга. Один раз узнав про модель (в complete), дальше шлём сразу верное.
    const effort = effortFor(target, req.reasoningEffort);
    let off = offFields(target, req.reasoningEffort);
    const postStream = (e: string | undefined) => {
      noteSentEffort(model, req.reasoningEffort, e);
      const body = {
        model,
        messages,
        stream: true,
        // Цифры запроса (usage) в последнем кадре — по ним калибруется счёт
        // токенов. Шлюз, который этого поля не знает, запоминаем и больше не просим.
        ...(noStreamUsage.has(target) ? {} : { stream_options: { include_usage: true } }),
        ...openAiParams(req, target, e ?? '', off),
      };
      return withRetry(
        () =>
          traced(req, target, body, () =>
            apiFetch(`${base}/chat/completions`, {
              method: 'POST',
              signal: req.signal,
              headers: {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
                ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
              },
              body: JSON.stringify(body),
            })
          ),
        req.signal
      );
    };
    let res = await postStream(effort);
    if (res.status === 400) {
      const t = await res.clone().text().catch(() => '');
      if (isOutputExhausted(t)) throw outputExhausted(req, t);
    }
    if (res.status === 400 && !noStreamUsage.has(target)) {
      const t = await res.clone().text().catch(() => '');
      if (/stream_options|include_usage/i.test(t)) {
        noStreamUsage.add(target);
        saveLsSet(NO_STREAM_USAGE_LS_KEY, noStreamUsage);
        res = await postStream(effort);
      }
    }
    // Не принял настоящий префилл (Gemini) — шлём просьбой, оставаясь в потоке.
    if (res.status === 400 && prefill && mayAdapt(target, 'prefill') && isPrefillRejection(await res.clone().text().catch(() => ''))) {
      prefillRefused(target, model, prefill);
      ({ messages, prefill } = openAiMessages(req, target));
      res = await postStream(effort);
    }
    // Не принял температуру или имя потолка — чиним здесь же, оставаясь в потоке.
    if (res.status === 400 && learnParams(target, model, await res.clone().text().catch(() => ''))) {
      res = await postStream(effort);
    }
    // Не принял выключение думалки — убираем его и переспрашиваем потоком же.
    if (res.status === 400 && hasOffFields(off) && !(prefill && isPrefillRejection(await res.clone().text().catch(() => '')))) {
      off = {};
      rejectThinkOff(target, model);
      res = await postStream(effort);
    }
    // Ступень размышления чиним ПРЯМО ЗДЕСЬ и переспрашиваем снова потоком.
    //
    // Раньше любая ошибка отправляла ход на обычный (нестриминговый) путь: мол,
    // там все починки. Но для думающих моделей это худший исход из возможных —
    // именно у них размышление идёт минутами, и поток был единственным способом
    // показать, что модель жива. Уронив его, мы меняли «видно, как идёт работа»
    // на «пустой экран вдвое дольше»: сначала неудачный запрос, потом ещё один,
    // молчащий до самого конца. Дешевле починить параметр и остаться в потоке.
    if (res.status === 400 && effort && mayAdapt(target, 'effort') && !(prefill && isPrefillRejection(await res.clone().text().catch(() => '')))) {
      const errText = await res.text().catch(() => '');
      if (isThinkingRequiredError(errText)) {
        rememberAlwaysThink(target);
        res = await postStream(effortFor(target, req.reasoningEffort) ?? 'low');
      } else if (/reason/i.test(errText) && alwaysThinks(target)) {
        // Ступень не принята (Kimi K3 на старте понимал только max). Не убираем её,
        // а поднимаем: без параметра модель всё равно уйдёт в max.
        const up = raiseEffortFloor(target, effort);
        logEvent('warn', 'llm', `Модель «${model}» не приняла reasoning_effort=${effort} — шлём ${up ?? 'без ступени'}.`);
        res = await postStream(up);
      } else if (effort === 'xhigh' && /xhigh|thinking[_ ]?level|reason/i.test(errText)) {
        // xhigh не принят (шлюз не пропускает или модель не та) — дальше high.
        rememberNoXhigh(target);
        logEvent('warn', 'llm', `«${model}» не принял reasoning_effort=xhigh — шлём high (и запомнили).`);
        res = await postStream('high');
      } else if (isUnknownEffortParam(errText) && !GEMINI3_RE.test(target)) {
        // Шлюз прямо сказал «такого параметра нет» — перестаём его слать этой
        // модели. Только тогда: раньше хватало слова «reason» в любой ошибке, и
        // Gemini 4 на одном отказе (none) навсегда теряла выбор глубины.
        rememberNoEffort(target);
        logEvent(
          'warn',
          'llm',
          `Модель «${model}» не приняла глубину размышления (reasoning_effort) — больше не шлём ей этот ` +
            'параметр. Глубину выбирает сама модель; если она думает долго, это её штатный режим.'
        );
        res = await postStream(undefined);
      }
    }
    if (!res.ok) {
      // Ключ, оплата, доступ, лимит: обычный запрос получит тот же отказ. Повторять —
      // только тратить время и попытки у лимита.
      if ([401, 402, 403, 429].includes(res.status)) throw providerHttpError(res.status, await res.text().catch(() => ''));
      // «Ровно как настроено»: обычный путь послал бы то же самое ещё раз.
      if (res.status === 400 && strictMode()) throw refusedAsSet(await res.text().catch(() => ''));
      // Всё остальное чинит обычный путь (префилл, вложения, лимиты токенов) —
      // там эти починки уже написаны, дублировать их здесь незачем.
      throw new StreamNotStarted(`Поток не открылся: HTTP ${res.status}`);
    }
    let out = '';
    let started = false;
    let thought = false;
    let firstTextAt = 0;
    const openedAt = Date.now();
    let finishReason: string | undefined;
    let streamUsage: any = null;
    let streamError = '';
    try {
      await readSse(res, (data) => {
        if (data === '[DONE]') return;
        let ev: any;
        try {
          ev = JSON.parse(data);
        } catch {
          return; // мусорная строка в потоке — пропускаем, ход из-за неё не теряем
        }
        // Ошибка кадром внутри «успешного» потока (так делают OpenRouter и прокси).
        if (ev?.error) streamError = String(ev.error.message ?? ev.error).slice(0, 300);
        if (ev?.usage) streamUsage = ev.usage;
        const fr = ev?.choices?.[0]?.finish_reason;
        if (typeof fr === 'string') finishReason = fr;
        const delta = ev?.choices?.[0]?.delta;
        // Скрытое размышление приходит отдельным полем и НЕ идёт в текст ответа:
        // это черновик модели, а не проза. Имя поля у шлюзов разное —
        // reasoning_content (Zhipu/GLM, DeepSeek) или reasoning (OpenRouter).
        //
        // started оно НАМЕРЕННО не выставляет: этот флаг решает, можно ли молча
        // переиграть запрос обычным (нестриминговым) вызовом. Шлюз, который шлёт
        // размышление, но так и не отдаёт content (кривая раскладка SSE — обычное
        // дело у перепродавцов), должен провалиться в этот откат и там ожить, а не
        // упереться в «пустой ответ» навсегда.
        const rPiece = normalizeContent(delta?.reasoning_content ?? delta?.reasoning);
        if (rPiece) {
          thought = true;
          req.onReasoning?.(rPiece);
        }
        const piece = normalizeContent(delta?.content);
        if (!piece) return;
        if (!started) firstTextAt = Date.now();
        started = true;
        out += piece;
        onDelta(piece);
      });
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw e;
      // Замолчавший поток НЕ переигрываем без потока: ждать столько же вслепую —
      // хуже, чем честно сказать. Прочее (шлюз не умеет SSE) — как раньше.
      if (e instanceof StreamStalled) throw e;
      if (!started) throw new StreamNotStarted((e as Error).message);
      // Поток оборвался на середине: то, что уже пришло, — настоящий текст, и
      // выбрасывать его хуже, чем отдать короткий ход.
      logEvent('warn', 'llm', 'Поток оборвался на середине — отдаю то, что успело прийти: ' + (e as Error).message);
    }
    if (!started) throw new StreamNotStarted(streamError || 'Поток закрылся, не прислав ни одного куска текста');
    if (streamError) logEvent('warn', 'llm', 'Шлюз оборвал поток ошибкой — отдаю то, что успело прийти: ' + streamError);
    // Поток пришёл «лесенкой» (перенос после каждого куска). Первый подозреваемый —
    // наша просьба прислать usage в конце потока (stream_options): часть прокси на
    // неё переключается на другой режим отдачи. Больше её этому шлюзу не шлём.
    if (!noStreamUsage.has(target) && repairChunkBreaks(out) !== out) {
      noStreamUsage.add(target);
      saveLsSet(NO_STREAM_USAGE_LS_KEY, noStreamUsage);
      logEvent('warn', 'llm', `«${model}»: поток пришёл с переносами посреди слов — больше не просим у шлюза stream_options (счёт токенов от провайдера может пропасть).`);
    }
    const usage = parseUsage(model, streamUsage, promptCharsOf(messages));
    if (usage) recordUsage(usage);
    // Ожидание до первого слова — это обработка запроса у провайдера плюс скрытое
    // размышление; дальше идёт уже сама генерация текста.
    logEvent(
      'info',
      'llm',
      `Первое слово через ${Math.round((firstTextAt - openedAt) / 1000)} с, ` +
        `текст шёл ещё ${Math.round((Date.now() - firstTextAt) / 1000)} с` +
        (thought ? ' (было размышление отдельным полем)' : '')
    );
    if (hasOffFields(off)) {
      // Прокси может прятать размышление: тогда его не видно, но модель молчит
      // перед ответом. Долгая пауза до первого слова — тоже «думала».
      const silentMs = firstTextAt - openedAt;
      settleThinkOff(target, model, thought || /<think>/i.test(out) || silentMs > 25000);
    }
    // Диагностика для «модель обрывает ответ»: finish_reason из последнего кадра
    // прямо называет причину, а не оставляет гадать. length/max_tokens — упёрлись
    // в потолок ответа (лечится длиной хода в пресете), остальное — как есть.
    if (finishReason === 'length' || finishReason === 'max_tokens') noteCut(req, `finish_reason: ${finishReason}`);
    else if (finishReason && finishReason !== 'stop') logEvent('warn', 'llm', `Поток завершился с finish_reason: ${finishReason}`);
    return prefill ? prefill + out : out;
  },
  async listModels(conn, apiKey) {
    const base = (conn.baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, '');
    const res = await netFetch(`${base}/models`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} });
    if (!res.ok) throw providerHttpError(res.status, await res.text().catch(() => ''));
    const data = await res.json();
    return parseModelList(data);
  },
};

const anthropic: Provider = {
  async complete(conn, apiKey, req) {
    const base = (conn.baseUrl || DEFAULT_ANTHROPIC_BASE).replace(/\/$/, '');
    const model = requireModel(req.model || conn.model);
    const messages: { role: string; content: unknown }[] = sanitizeMessages(req.messages).map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    }));
    // Anthropic: картинки — блоки {type:'image', source:{type:'base64',…}}.
    if (req.attachments?.length) {
      const idx = messages.map((m) => m.role).lastIndexOf('user');
      if (idx >= 0) {
        messages[idx] = {
          role: 'user',
          content: [
            { type: 'text', text: String(messages[idx].content ?? '') },
            ...req.attachments.map((a) => ({
              type: 'image',
              source: { type: 'base64', media_type: a.mime, data: a.b64 },
            })),
          ],
        };
      }
    }
    // Anthropic ЖЁСТКО отклоняет финальное assistant-сообщение с хвостовым пробелом/
    // переводом строки (напр. префилл "<thinking>\n") — обрезаем хвост.
    const pf = req.prefill ? req.prefill.replace(/\s+$/, '') : '';
    if (pf) messages.push({ role: 'assistant', content: pf });
    const res = await withRetry(() =>
      apiFetch(`${base}/messages`, {
        method: 'POST',
        signal: req.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model,
          max_tokens: req.maxTokens || 4096,
          temperature: req.temperature,
          ...(req.system.trim() ? { system: req.system } : {}),
          messages,
          ...(req.stop?.length ? { stop_sequences: req.stop } : {}),
        }),
      }), req.signal
    );
    if (!res.ok) throw providerHttpError(res.status, await res.text().catch(() => ''));
    const data = await res.json();
    const content = data?.content?.[0]?.text;
    if (typeof content !== 'string') throw new Error('Пустой ответ провайдера');
    if (data?.stop_reason === 'max_tokens') noteCut(req, 'stop_reason: max_tokens');
    const usage = parseUsage(model, data?.usage, promptCharsOf(messages, req.system));
    if (usage) recordUsage(usage);
    return pf ? pf + content : content;
  },
  async listModels(conn, apiKey) {
    const base = (conn.baseUrl || DEFAULT_ANTHROPIC_BASE).replace(/\/$/, '');
    const res = await netFetch(`${base}/models`, { headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } });
    if (!res.ok) throw providerHttpError(res.status, await res.text().catch(() => ''));
    const data = await res.json();
    return parseModelList(data);
  },
};

// Потоковая генерация Anthropic. Формат событий свой: нас интересует
// content_block_delta с text_delta; всё остальное (старт блока, usage, ping) —
// служебное и в текст не идёт.
anthropic.completeStream = async function completeStream(conn, apiKey, req, onDelta) {
  const base = (conn.baseUrl || DEFAULT_ANTHROPIC_BASE).replace(/\/$/, '');
  const model = requireModel(req.model || conn.model);
  const messages: { role: string; content: unknown }[] = sanitizeMessages(req.messages).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: m.content,
  }));
  // Хвостовой пробел в префилле Anthropic отклоняет — так же, как в обычном пути.
  const pf = req.prefill ? req.prefill.replace(/\s+$/, '') : '';
  if (pf) messages.push({ role: 'assistant', content: pf });
  const res = await withRetry(() =>
    apiFetch(`${base}/messages`, {
      method: 'POST',
      signal: req.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model,
        max_tokens: req.maxTokens || 4096,
        temperature: req.temperature,
        stream: true,
        ...(req.system.trim() ? { system: req.system } : {}),
        messages,
        ...(req.stop?.length ? { stop_sequences: req.stop } : {}),
      }),
    }), req.signal
  );
  if (!res.ok) throw new StreamNotStarted(`Поток не открылся: HTTP ${res.status}`);
  let out = '';
  let started = false;
  let stopReason: string | undefined;
  try {
    await readSse(res, (data) => {
      let ev: any;
      try {
        ev = JSON.parse(data);
      } catch {
        return;
      }
      // message_delta несёт итоговый stop_reason (end_turn/max_tokens/stop_sequence/…)
      // отдельным событием — не в том же кадре, что текст, поэтому ловим его особо.
      if (ev?.type === 'message_delta' && typeof ev?.delta?.stop_reason === 'string') {
        stopReason = ev.delta.stop_reason;
      }
      if (ev?.type !== 'content_block_delta') return;
      // Размышление у Anthropic — свой тип дельты (thinking_delta), текст в поле
      // thinking. В ответ он не идёт, только на экран «модель уже работает».
      if (typeof ev?.delta?.thinking === 'string' && ev.delta.thinking) {
        req.onReasoning?.(ev.delta.thinking);
        return;
      }
      const piece = typeof ev?.delta?.text === 'string' ? ev.delta.text : '';
      if (!piece) return;
      started = true;
      out += piece;
      onDelta(piece);
    });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    // Замолчавший поток НЕ переигрываем без потока: ждать столько же вслепую —
    // хуже, чем честно сказать. Прочее (шлюз не умеет SSE) — как раньше.
    if (e instanceof StreamStalled) throw e;
    if (!started) throw new StreamNotStarted((e as Error).message);
    logEvent('warn', 'llm', 'Поток оборвался на середине — отдаю то, что успело прийти: ' + (e as Error).message);
  }
  if (!started) throw new StreamNotStarted('Поток закрылся, не прислав ни одного куска текста');
  if (stopReason === 'max_tokens') noteCut(req, 'stop_reason: max_tokens');
  else if (stopReason && stopReason !== 'end_turn' && stopReason !== 'stop_sequence') {
    logEvent('warn', 'llm', `Поток завершился с stop_reason: ${stopReason}`);
  }
  return pf ? pf + out : out;
};

// Терпимый разбор ответа /models: разные обёртки (data / models / result / сам массив)
// и разные поля идентификатора (id / name / model / slug / строка). Дедуп + сортировка.
// Так список не «теряет» модели из-за нестандартной формы ответа провайдера.
function parseModelList(data: any): string[] {
  const list: any[] = Array.isArray(data)
    ? data
    : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : Array.isArray(data?.result)
          ? data.result
          : Array.isArray(data?.data?.models)
            ? data.data.models
            : [];
  const ids = list
    .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || m?.model || m?.slug))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  // Пусто — значит ответ пришёл, но в незнакомой форме. Раньше пользователь видел
  // только «0 моделей подтянуто» и упирался в тупик; теперь в логах видно, ЧТО
  // именно ответил провайдер, и понятно, чинить обёртку или адрес.
  if (!ids.length) {
    let preview: string;
    try {
      preview = JSON.stringify(data).slice(0, 400);
    } catch {
      preview = String(data).slice(0, 400);
    }
    logEvent(
      'warn',
      'llm',
      'Список моделей пуст: провайдер ответил, но не в одном из известных форматов ' +
        '(массив, {data:[…]}, {models:[…]}, {result:[…]}). Проверьте Base URL — он должен ' +
        'заканчиваться на /v1 (или тем, что требует ваш шлюз).',
      preview
    );
  }
  return Array.from(new Set(ids)).sort();
}

// Ответ упёрся в потолок max_tokens. Пишем в журнал всегда, а ходу рассказчика —
// ещё и тост: обрыв на полуслове иначе выглядит как «модель сломалась», хотя
// лечится одной настройкой.
function noteCut(req: CompletionRequest, why: string): void {
  const cap = req.maxTokens ? ` (${req.maxTokens.toLocaleString('ru')} ток.)` : '';
  logEvent(
    'warn',
    'llm',
    `Ответ обрезан: модель упёрлась в потолок ответа${cap}, ${why}. В этот потолок входят и её размышление, и план, и сводка. ` +
      'Поднимите «Потолок ответа» в розетке (🔌 → Основное) или сократите длину хода.'
  );
  if (req.reportCut) {
    pushToast('error', `Ответ обрезан по потолку ответа${cap}. Поднимите «Потолок ответа» в розетке (🔌 → Основное).`);
  }
}

export function getProvider(name: ApiConnection['provider']): Provider {
  return name === 'anthropic' ? anthropic : openAiCompatible;
}

// Основная игровая генерация — через ГЛОБАЛЬНОЕ подключение (Batch 3 §2).
//
// Здесь же, на самой границе провайдера, применяется МЕТОД ОБРАБОТКИ ПРОМПТА
// (см. promptPostProcess). Именно здесь, а не в сборке: собранный запрос должен
// оставаться одинаковым для счётчика токенов, предпросмотра и логов, а под
// конкретный шлюз он подгоняется в последний момент. Дополнительные запросы
// (саммари, эмбеддинги) через это не идут — у них и так одно user-сообщение.
export async function runCompletion(req: CompletionRequest): Promise<string> {
  const conn = req.connection?.conn ?? getConnection();
  const model = req.model || conn.model || '(модель не выбрана)';
  // Калибровка счёта токенов — по модели основного подключения, не чужого.
  if (!req.connection) noteActiveModel(conn.model);
  // Наш счёт запроса — ДО подгонки под шлюз: по нему же держится бюджет, и с ним
  // сравнивается счёт шлюза, если тот откажет по размеру (см. gatewayLimit).
  const ourTokens = req.connection
    ? 0
    : estimateTokens(req.system) +
      req.messages.reduce((n, m) => n + estimateTokens(m.content) + 4, 0) +
      estimateTokens(req.prefill || '') +
      4;
  const method = getPresetSettings().promptProcessing;
  const shaped = postProcessPrompt(req.system, req.messages, method, req.names || {});
  req = { ...req, system: shaped.system, messages: shaped.messages };
  // Размер ровно того, что уходит в шлюз, — для журнала расхода. Считаем словарём
  // модели в фоне, пока идёт запрос; к ответу счёт уже готов.
  const sentSize = measureSent(req);
  // Диагностика: размер запроса + активны ли префилл/reasoning — чтобы по логам
  // сразу понять, не пресет ли мешает (некоторые провайдеры не принимают префилл).
  const reqChars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
  // Ступень размышления показываем ТУ, что реально уйдёт в запрос: у «всегда
  // думающих» моделей она подменяется (none → low), и лог, показывающий исходное
  // значение, отправлял бы разбор полётов по ложному следу.
  const sentEffort = effortFor(
    targetKey((conn.baseUrl || DEFAULT_OPENAI_BASE).replace(/\/$/, ''), model),
    req.reasoningEffort
  );
  const flags = [
    method !== 'none' ? `обработка:${method}` : null,
    req.prefill ? `префилл(${req.prefill.length})` : null,
    sentEffort
      ? `reasoning:${sentEffort}${sentEffort !== req.reasoningEffort ? ` (вместо ${req.reasoningEffort})` : ''}`
      : null,
    req.stop?.length ? `стоп(${req.stop.length})` : null,
    req.onDelta ? 'поток' : null,
  ].filter(Boolean).join(', ');
  logEvent('info', 'llm', `Запрос → ${conn.provider} · ${model} · ~${Math.round(reqChars / 4)} ток.${flags ? ` · ${flags}` : ''}`);
  if (req.trace) req = { ...req, traceHandle: beginTrace(req.trace, model, conn.baseUrl) };
  const started = Date.now();
  try {
    const provider = getProvider(conn.provider);
    const apiKey = getApiKey(req.connection ? req.connection.keyRole : conn.provider);
    let out: string;
    if (req.onDelta && provider.completeStream) {
      try {
        out = await provider.completeStream(conn, apiKey, req, req.onDelta);
      } catch (e) {
        if (!(e instanceof StreamNotStarted)) throw e;
        // Поток не завёлся, а игрок ещё ничего не увидел — тихо переигрываем
        // обычным запросом. Там живут все починки капризов шлюзов; часть из них
        // (и сам отказ от stream) как раз и лечит эту ситуацию.
        logEvent('info', 'llm', `Стриминг недоступен (${(e as Error).message}) — обычный запрос`);
        out = await provider.complete(conn, apiKey, req);
      }
    } else {
      out = await provider.complete(conn, apiKey, req);
    }
    // Прокси для Таверны присылают свою ошибку как обычный ответ модели (чтобы
    // Таверна её показала). Ходом это не считаем — иначе отказ шлюза ляжет в
    // историю как реплика персонажа.
    if (isProxyErrorReply(out)) {
      const text = out.replace(/<!--[\s\S]*?-->/g, '').trim();
      const ov = parseContextOverflow(text);
      if (ov) throw new ContextOverflowError(`${overflowMessage(ov)}\nОтвет шлюза: ${text.slice(0, 600)}`, ov);
      throw new Error(`Шлюз вернул ошибку вместо ответа модели:\n${text.slice(0, 800)}`);
    }
    updateTrace(req.traceHandle, { outcome: 'ok' });
    logEvent('info', 'llm', `Ответ получен за ${Date.now() - started} мс (${out.length} симв.)`);
    noteSpend(req.purpose || (req.reportCut ? 'Ход рассказчика' : 'Прочее'), model, freshUsage(started), await sentSize);
    return out;
  } catch (e) {
    updateTrace(req.traceHandle, { outcome: 'error', error: (e as Error)?.name === 'AbortError' ? 'Отменено' : (e as Error)?.message });
    // Отказ по размеру — запоминаем счёт шлюза: следующая сборка уложится в его
    // лимит, а ход повторит runTurn.
    const ov = e instanceof ContextOverflowError ? e.info : parseContextOverflow((e as Error)?.message || '');
    if (ov && !req.connection) {
      const fix = learnOverflow(ov, ourTokens, gatewayKey(model));
      logEvent(
        'warn',
        'llm',
        `${overflowMessage(ov)} Наш счёт того же запроса — ${ourTokens.toLocaleString('ru')} ток.: шлюз считает ` +
          `в ${fix.factor.toFixed(2)} раза больше${fix.max ? `, его лимит ${fix.max.toLocaleString('ru')}` : ''}. ` +
          'Потолок пересчитан под счёт шлюза.'
      );
      if (!(e instanceof ContextOverflowError)) throw new ContextOverflowError((e as Error).message, ov);
    }
    if ((e as Error)?.name === 'AbortError') {
      logEvent('info', 'llm', 'Генерация отменена пользователем');
    } else {
      logEvent('error', 'llm', (e as Error).message, (e as Error).stack);
    }
    throw e;
  }
}

// Счёт провайдера именно этого запроса (не оставшийся от прошлого).
function freshUsage(since: number) {
  const u = takeLastUsage();
  return u && u.at >= since ? u : null;
}
function measureSent(req: CompletionRequest): Promise<SentSize> {
  const texts = [req.system, ...req.messages.map((m) => m.content), req.prefill || ''];
  return countTokens(texts)
    .then((r) => ({
      sent: r.counts.reduce((a, b) => a + b, 0) + 4 * (req.messages.length + 1),
      sentExact: r.exact,
      ...(req.attachments?.length ? { images: req.attachments.length } : {}),
    }))
    .catch(() => ({ sent: texts.reduce((n, t) => n + estimateTokens(t), 0), sentExact: false }));
}
const PURPOSE_BY_ROLE: Record<string, string> = { summary: 'Свёртка памяти', assetSelector: 'Подбор фонов и музыки' };

// Явное подключение (саммари/эмбеддинги); нет — берём глобальное основное.
export async function runCompletionWith(
  conn: ApiConnection | undefined,
  keyRole: string,
  req: CompletionRequest
): Promise<string> {
  const effective = conn || getConnection();
  const apiKey = conn ? getApiKey(keyRole) : getApiKey(effective.provider);
  const started = Date.now();
  const sentSize = measureSent(req);
  try {
    const out = await getProvider(effective.provider).complete(effective, apiKey, {
      ...req,
      model: req.model || effective.model,
    });
    noteSpend(req.purpose || PURPOSE_BY_ROLE[keyRole] || keyRole, req.model || effective.model || '?', freshUsage(started), await sentSize);
    return out;
  } catch (e) {
    logEvent('error', 'llm', 'Доп. запрос (' + keyRole + '): ' + (e as Error).message);
    throw e;
  }
}

export async function listModels(conn: ApiConnection, apiKey: string): Promise<string[]> {
  return getProvider(conn.provider).listModels(conn, apiKey);
}

export async function testConnection(conn: ApiConnection, apiKey: string): Promise<{ ok: boolean; message: string }> {
  try {
    const models = await listModels(conn, apiKey);
    return { ok: true, message: models.length ? `OK · ${models.length} моделей` : 'OK' };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}
