import type { ImageGenConfig, ImageAspectRatio, ImageSizeTier } from '../shared/types';
import { noteSpend } from './spendLog';
import { parseUsage } from './tokenCalibration';
import { getApiKey } from './keys';
import { getConnection } from './connection';
import { netFetch } from './providers';
import { logEvent } from '../shared/logStore';
import {
  DEFAULT_NAI_MODEL,
  NAI_BASE,
  NAI_MODELS,
  naiBodyV3,
  naiBodyV4,
  naiImageFromResponse,
  naiMaxCharacters,
  naiModel,
  naiSize,
  naiSteps,
  naiSupportsRefs,
  naiUcPresetText,
  normalizeNaiScene,
  isExplicitPrompt,
  hasNsfwTag,
  naiNegativeWithNsfw,
  naiDefaults,
  naiVarietySigma,
  isNaiTrialError,
  withNaiInformation,
  prepareDirectorRef,
  naiModelForRefs,
  naiMaxRefs,
  parseNaiAccount,
  withQuality,
  withStyle,
  type NaiAccount,
  type NaiRequest,
  type NaiScene,
} from './novelai';
import { defaultNaiConfig } from '../shared/types';

// Генерация изображений для CG-студии. Три бэкенда (выбор в CG-студии):
//  • gemini      — родной Google generateContent («Nano Banana»): принимает РЕФЕРЕНСЫ
//    (инлайн-картинки) → консистентные персонажи. Модель напр. gemini-2.5-flash-image.
//  • openai      — OpenAI-совместимый /images/generations; с рефами — /images/edits.
//  • openai_chat — OpenAI-совместимый /chat/completions с картинкой В ОТВЕТЕ: так
//    устроены роутеры-агрегаторы (OpenRouter и клоны), где ручки /images/generations
//    нет вовсе, а рисует модель вида google/gemini-…-image. Рефы работают.
// Запросы идут через локальный прокси (netFetch) — без CORS, как остальной ИИ.
// Ключ — только в localStorage (роль 'image').

const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash-image';
const DEFAULT_OPENAI_MODEL = 'gpt-image-1';
const DEFAULT_CHAT_MODEL = 'google/gemini-2.5-flash-image-preview';

export interface ImageRef {
  mime: string;
  b64: string; // base64 без префикса data:
  // Чей это реф и что с него брать — попадает в промпт нумерованным списком,
  // иначе модель не знает, что вторая картинка это одежда, а не второй персонаж.
  who?: string;
  kind?: 'appearance' | 'outfit';
}

/** Что ушло в NovelAI — чтобы повторить на сайте один в один. */
export interface NaiSentRequest {
  model: string;
  base: string;
  characters: string[];
  negative: string;
  width: number;
  height: number;
  steps: number;
  scale: number;
  cfgRescale: number;
  sampler: string;
  noiseSchedule: string;
  varietyBoost: boolean;
  seed: number;
  /** Сколько рефов персонажа ушло (каждый +5 Anlas). */
  refs: number;
}

export interface ImageGenInput {
  prompt: string; // финальный текст (воркер-промпт + стиль)
  references?: ImageRef[]; // gemini и openai_chat
  // Переопределение кадра для конкретного вызова: фон просим горизонтальным,
  // селфи — вертикальным, независимо от настройки проекта.
  aspectRatio?: ImageAspectRatio;
  size?: string; // явный WxH (побеждает расчёт по соотношению) — редко нужен
  signal?: AbortSignal;
  /** Рефы были, но провайдер их не принял — для подписи в студии. */
  onRefsDropped?: (why: string) => void;
  /** Что пришлось поправить в промпте (сказать человеку под картинкой). */
  onNote?: (msg: string) => void;
  /** NovelAI: что именно ушло (для «Что ушло в NovelAI» под картинкой). */
  onRequest?: (r: NaiSentRequest) => void;
  /** NovelAI: сцена и персонажи отдельными промптами (см. novelai.ts). */
  nai?: NaiScene;
}

// Кадр запроса: соотношение из вызова (воркер / фон / селфи) → из настроек
// проекта → 16:9. 'auto' в настройках здесь уже не встречается: его разрешает
// вызывающий, подставляя выбор воркера, — но подстрахуемся.
function frame(cfg: ImageGenConfig, input: ImageGenInput): { ratio: ImageAspectRatio; tier: ImageSizeTier } {
  const fromCfg = cfg.aspectRatio && cfg.aspectRatio !== 'auto' ? cfg.aspectRatio : '16:9';
  return { ratio: input.aspectRatio || fromCfg, tier: cfg.imageSize || '1K' };
}

// Пиксели для /images/generations. У OpenAI список размеров закрытый (три варианта),
// поэтому на 1K отдаём канонические значения; выше — считаем по соотношению и
// округляем до кратного 64 (так принимают шлюзы с произвольными размерами).
function pixelSize(ratio: ImageAspectRatio, tier: ImageSizeTier): string {
  if (tier === '1K') {
    const [w, h] = ratio.split(':').map(Number);
    if (w === h) return '1024x1024';
    return w > h ? '1536x1024' : '1024x1536';
  }
  const base = tier === '4K' ? 4096 : 2048;
  const [rw, rh] = ratio.split(':').map(Number);
  const round64 = (n: number) => Math.max(256, Math.round(n / 64) * 64);
  return rw >= rh
    ? `${round64(base)}x${round64((base * rh) / rw)}`
    : `${round64((base * rw) / rh)}x${round64(base)}`;
}

// Эффективный Base URL. ВАЖНО: у openai-пути пустое поле раньше молча подставляло
// адрес ОСНОВНОГО (текстового) подключения — обычный LLM-шлюз, который /images/
// generations не умеет и отвечает 404. Теперь адрес виден в UI и в тексте ошибки.
export function effectiveImageBase(cfg: ImageGenConfig): string {
  const raw = (cfg.baseUrl || '').trim().replace(/\/+$/, '');
  if (cfg.providerKind === 'novelai') {
    // Картинки и подписка у NovelAI — на image.novelai.net. Адрес сайта
    // (novelai.net) или старого API (api.novelai.net) на этих путях отвечает 404 / 500 —
    // любой официальный адрес ведём туда. Свой прокси (другой домен) — как вписан.
    if (!raw || /^(https?:\/\/)?([a-z0-9-]+\.)*novelai\.net(\/.*)?$/i.test(raw)) return NAI_BASE;
    return raw;
  }
  if (cfg.providerKind === 'gemini') {
    if (!raw) return DEFAULT_GEMINI_BASE;
    // Частая опечатка: адрес Google без версии — тогда любой путь даёт 404.
    if (/generativelanguage\.googleapis\.com$/i.test(raw)) return `${raw}/v1beta`;
    return raw;
  }
  return raw || getConnection().baseUrl?.replace(/\/+$/, '') || 'https://api.openai.com/v1';
}

export function effectiveImageModel(cfg: ImageGenConfig): string {
  const m = (cfg.model || '').trim();
  if (m) return m;
  if (cfg.providerKind === 'novelai') return DEFAULT_NAI_MODEL;
  if (cfg.providerKind === 'gemini') return DEFAULT_GEMINI_MODEL;
  return cfg.providerKind === 'openai_chat' ? DEFAULT_CHAT_MODEL : DEFAULT_OPENAI_MODEL;
}

// Ошибка image-API с точным адресом, по которому мы стучались: 404 почти всегда
// значит «этот адрес не умеет картинки» (вписан текстовый шлюз) или опечатку в пути.
function imageHttpError(status: number, url: string, body: string, cfg?: ImageGenConfig): Error {
  const detail = cleanErr(body);
  // Самая частая причина 404 — выбран не тот ПРОТОКОЛ для этого шлюза. Родной путь
  // Google на OpenAI-совместимом шлюзе (и наоборот) не существует — отсюда 404,
  // хотя ключ рабочий и список моделей тот же адрес отдаёт без проблем.
  const googleBase = /generativelanguage\.googleapis\.com/i.test(url);
  const protocolHint =
    cfg?.providerKind === 'gemini' && !googleBase
      ? 'выбран родной протокол Google, но адрес — сторонний шлюз (он такого пути не знает). Переключите провайдер на «OpenAI-совместимый чат» — так рисуют роутеры вроде OpenRouter.'
      : cfg?.providerKind === 'openai'
        ? 'у этого шлюза нет ручки /images/generations. Если он роутер (модели вида google/…, openai/…), выберите «OpenAI-совместимый чат».'
        : '';
  const hint =
    status === 404
      ? protocolHint ||
        'адрес не найден. Обычно это значит, что в Base URL вписан текстовый LLM-шлюз, который генерацию картинок не поддерживает, либо неверный путь/модель.'
      : status === 401 || status === 403
        ? 'ключ не принят (неверный, не тот провайдер или нет доступа к image-модели).'
        : status === 429
          ? 'лимит запросов у провайдера — подождите и повторите.'
          : status === 499
            ? 'соединение оборвалось ДО ответа (шлюз считает, что запрос закрыл клиент). Обычно это мобильная сеть, свернутый браузер или погасший экран на долгой генерации — держите вкладку открытой и активной. Повтор движок уже сделал.'
            : '';
  return new Error(
    `Image-провайдер вернул ${status}${hint ? `: ${hint}` : ''}\nЗапрос: ${url}${detail ? `\nОтвет: ${detail}` : ''}`
  );
}

// Обрыв связи на длинном запросе — обычное дело на мобильной сети: свернули
// браузер, погас экран, переключилась вышка. Шлюз в этот момент пишет 499
// («Client Closed Request»), реже 502/503/504. Один автоматический повтор.
const TRANSIENT_STATUSES = new Set([499, 408, 502, 503, 504]);
async function withTransientRetry(send: () => Promise<Response>, signal?: AbortSignal): Promise<Response> {
  let res: Response;
  try {
    res = await send();
  } catch (e) {
    // Отмену пользователем не трогаем; сетевой обрыв — повторяем.
    if ((e as Error)?.name === 'AbortError' || signal?.aborted) throw e;
    logEvent('warn', 'image', `Связь оборвалась (${(e as Error)?.message || e}) — повторяю запрос`);
    return send();
  }
  if (TRANSIENT_STATUSES.has(res.status) && !signal?.aborted) {
    logEvent('warn', 'image', `Image-провайдер вернул ${res.status} — повторяю запрос`);
    return send();
  }
  return res;
}

function b64ToBlob(b64: string, mime = 'image/png'): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export async function generateImage(cfg: ImageGenConfig, input: ImageGenInput): Promise<Blob> {
  if (cfg.providerKind === 'novelai') return generateNovelAI(cfg, input);
  if (cfg.providerKind === 'gemini') return generateGemini(cfg, input);
  if (cfg.providerKind === 'openai_chat') return generateOpenAiChat(cfg, input);
  return generateOpenAI(cfg, input);
}

// Рефы поддерживают все три пути: родной Gemini и чат — частями сообщения, OpenAI —
// через /images/edits (если шлюз её не знает, рисуем по тексту и пишем об этом).
export function supportsReferences(cfg: ImageGenConfig): boolean {
  // NovelAI: реф персонажа (Precise Reference) есть у V4.5 и V5 и включается галочкой.
  if (cfg.providerKind === 'novelai') return naiSupportsRefs(naiModel(effectiveImageModel(cfg))) && !!cfg.nai?.refs;
  return cfg.providerKind === 'gemini' || cfg.providerKind === 'openai_chat' || cfg.providerKind === 'openai';
}

// Сборка финального текста для художника — одна на все вызовы (CG-студия, фоны,
// селфи), чтобы стиль и запреты не терялись где-то по дороге.
//  • Style  — строка стиля проекта;
//  • Avoid  — «чего быть не должно»: параметра negative prompt у Gemini и роутеров
//    нет, но текстовую формулировку модели понимают;
//  • про референсы — прямое указание брать оттуда ЛИЦО и ОДЕЖДУ, но не позу:
//    спрайты стоят по стойке смирно, и без этой строки поза с них и копируется.
export function composeFinalPrompt(
  cfg: ImageGenConfig,
  prompt: string,
  opts?: { refs?: ImageRef[] }
): string {
  const parts = [prompt.trim()];
  if (cfg.style?.trim()) parts.push(`Style: ${cfg.style.trim()}`);
  if (cfg.negativePrompt?.trim()) parts.push(`Avoid: ${cfg.negativePrompt.trim()}`);
  const refs = opts?.refs || [];
  if (refs.length) {
    const lines = refs.map((r, i) => `${i + 1}. ${refLabel(r, refs)}`);
    parts.push(
      `Attached reference images, in order:\n${lines.join('\n')}\n` +
        'These are EXISTING, established character designs: the reference decides how the character looks, ' +
        'over any description in the text. Do NOT redesign or reinterpret them. ' +
        'Do NOT copy their pose, camera angle, framing or background — build the pose described above, ' +
        'with natural anatomy and believable weight.'
    );
  }
  return parts.join('\n\n');
}

// Что брать с картинки. Реф внешности без отдельного рефа одежды — это весь
// дизайн персонажа (персонаж из игры, арт автора): лицо, причёска, костюм,
// палитра. Раньше он подписывался «бери только лицо и волосы», а одежду модель
// придумывала сама — и каждый кадр выходил новым дизайном. С рефом одежды —
// разделяем: здесь лицо и телосложение, одежда со второй картинки.
export function refLabel(r: ImageRef, all: ImageRef[]): string {
  const who = r.who || 'the character';
  if (r.kind === 'outfit') {
    return `${who} — OUTFIT reference: reproduce this clothing on them exactly (cut, colour, fabric, details, accessories). Take only the clothes from this image.`;
  }
  const hasOutfit = all.some((x) => x.kind === 'outfit' && x.who === r.who);
  return hasOutfit
    ? `${who} — APPEARANCE reference: match their face, hairstyle and hair colour, eye colour, body type and distinctive marks exactly.`
    : `${who} — CHARACTER DESIGN reference: reproduce this character exactly as designed — face, hairstyle and hair colour, ` +
        'eye colour, body type, outfit/costume, colour palette, distinctive marks and accessories. ' +
        'Change the clothing only if the scene text explicitly says they wear something else.';
}

// ---- Gemini (Nano Banana) ----
async function generateGemini(cfg: ImageGenConfig, input: ImageGenInput): Promise<Blob> {
  const key = getApiKey('image');
  const base = effectiveImageBase(cfg);
  const model = effectiveImageModel(cfg);

  // Рефы — ПЕРЕД текстом, у каждой картинки своя подпись: так модель надёжнее
  // связывает картинку с человеком и следует ей, чем когда пачка картинок идёт
  // после длинного промпта без пометок.
  const refs = input.references || [];
  const parts: any[] = [];
  refs.forEach((r, i) => {
    parts.push({ text: `Reference image ${i + 1}: ${refLabel(r, refs)}` });
    parts.push({ inline_data: { mime_type: r.mime, data: r.b64 } });
  });
  parts.push({ text: input.prompt });

  // Кадр — родными параметрами Nano Banana: imageConfig.aspectRatio + imageSize
  // (2K/4K умеет только Pro-модель, поэтому на отказ повторяем без размера).
  const { ratio, tier } = frame(cfg, input);
  const url = `${base}/models/${model}:generateContent`;
  const send = (imageConfig: Record<string, unknown>) =>
    netFetch(url, {
      method: 'POST',
      signal: input.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { 'x-goog-api-key': key } : {}),
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { responseModalities: ['IMAGE'], imageConfig },
      }),
    });

  let res = await withTransientRetry(
    () => send(tier === '1K' ? { aspectRatio: ratio } : { aspectRatio: ratio, imageSize: tier }),
    input.signal
  );
  if (res.status === 400 && tier !== '1K') {
    const errText = await res.text().catch(() => '');
    if (!/imageSize|image_size/i.test(errText)) throw imageHttpError(400, url, errText, cfg);
    // модель не умеет 2K/4K — рисуем в 1K
    res = await withTransientRetry(() => send({ aspectRatio: ratio }), input.signal);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw imageHttpError(res.status, url, text, cfg);
  }
  const data = await res.json();
  const cand = data?.candidates?.[0];
  const outParts: any[] = cand?.content?.parts || [];
  for (const p of outParts) {
    const inline = p.inline_data || p.inlineData;
    if (inline?.data) return b64ToBlob(inline.data, inline.mime_type || inline.mimeType || 'image/png');
  }
  // Модель могла вернуть только текст (напр. отказ) — покажем его.
  const txt = outParts.find((p) => typeof p.text === 'string')?.text;
  throw new Error(`Image-провайдер не вернул картинку${txt ? `: ${txt.slice(0, 200)}` : ''}`);
}

// ---- OpenAI-совместимый ЧАТ с картинкой в ответе ----
// Так рисуют роутеры-агрегаторы (OpenRouter и его клоны): ручки /images/generations
// у них нет, картинка приходит в ответе /chat/completions от модели вида
// google/gemini-…-image. Референсы уходят частями сообщения (data-URL), как в чате.
async function generateOpenAiChat(cfg: ImageGenConfig, input: ImageGenInput): Promise<Blob> {
  const key = getApiKey('image');
  const base = effectiveImageBase(cfg);
  const model = effectiveImageModel(cfg);

  // Единого поля кадра у роутеров нет: просим соотношение и текстом (модель его
  // понимает), и полем image_config — а если шлюз поля не знает, повторяем без него.
  const { ratio, tier } = frame(cfg, input);
  // Рефы — перед текстом, каждая с подписью (см. generateGemini).
  const refs = input.references || [];
  const parts: any[] = [];
  refs.forEach((r, i) => {
    parts.push({ type: 'text', text: `Reference image ${i + 1}: ${refLabel(r, refs)}` });
    parts.push({ type: 'image_url', image_url: { url: `data:${r.mime};base64,${r.b64}` } });
  });
  parts.push({ type: 'text', text: `${input.prompt}\n\nOutput image aspect ratio: ${ratio} (${tier} resolution).` });
  const url = `${base}/chat/completions`;
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: 'user', content: parts }],
    modalities: ['image', 'text'],
    image_config: { aspect_ratio: ratio },
  };
  const post = (b: Record<string, unknown>) =>
    netFetch(url, {
      method: 'POST',
      signal: input.signal,
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(b),
    });

  let res = await withTransientRetry(() => post(body), input.signal);
  // Часть шлюзов не знает необязательных полей (modalities / image_config) и
  // отвечает 400 — повторяем без них: соотношение всё равно уйдёт текстом.
  if (res.status === 400) {
    const errText = await res.text().catch(() => '');
    if (!/modalit|image_config|unknown|unrecognized|unsupported|invalid.*(field|parameter)/i.test(errText)) {
      throw imageHttpError(400, url, errText, cfg);
    }
    const b2 = { ...body };
    delete b2.modalities;
    delete b2.image_config;
    res = await withTransientRetry(() => post(b2), input.signal);
  }
  if (!res.ok) throw imageHttpError(res.status, url, await res.text().catch(() => ''), cfg);

  const data = await res.json();
  noteSpend('Картинка (через шлюз)', model, parseUsage(model, data?.usage, 0));
  const msg = data?.choices?.[0]?.message;
  const blob = extractChatImage(msg);
  if (blob) return blob;
  const txt = typeof msg?.content === 'string' ? msg.content : '';
  throw new Error(
    `Модель не вернула картинку${txt ? `: ${txt.slice(0, 200)}` : ''}\n` +
      'Убедитесь, что выбрана ИМЕННО картиночная модель (напр. …-image / …-image-preview).'
  );
}

// Картинка в ответе чата приходит в разных формах — разбираем все известные:
// message.images[], message.content[] с image_url / b64_json, голый data-URL.
function extractChatImage(msg: any): Blob | null {
  const fromUrl = (u: unknown): Blob | null => {
    if (typeof u !== 'string') return null;
    const m = /^data:([^;]+);base64,(.+)$/i.exec(u.trim());
    return m ? b64ToBlob(m[2], m[1]) : null;
  };
  const fromPart = (p: any): Blob | null => {
    if (!p || typeof p !== 'object') return null;
    if (typeof p.b64_json === 'string') return b64ToBlob(p.b64_json);
    if (typeof p.data === 'string' && p.mime_type) return b64ToBlob(p.data, p.mime_type);
    const inline = p.inline_data || p.inlineData;
    if (inline?.data) return b64ToBlob(inline.data, inline.mime_type || inline.mimeType || 'image/png');
    return fromUrl(p.image_url?.url ?? p.url ?? p.image);
  };
  for (const p of Array.isArray(msg?.images) ? msg.images : []) {
    const b = fromPart(p);
    if (b) return b;
  }
  for (const p of Array.isArray(msg?.content) ? msg.content : []) {
    const b = fromPart(p);
    if (b) return b;
  }
  return fromUrl(msg?.content);
}

// ---- OpenAI-совместимый /images/generations ----
// Рефы на OpenAI-пути — через /images/edits: ручка принимает картинки-образцы
// (gpt-image-1 и совместимые) вместе с промптом. /images/generations их не
// принимает вовсе, и раньше рефы здесь молча терялись. Шлюз ручку не знает
// (404/405) или модель не умеет правку — рисуем по тексту и честно пишем в журнал.
class EditsUnsupported extends Error {}

async function generateOpenAIEdit(cfg: ImageGenConfig, input: ImageGenInput): Promise<Blob> {
  const key = getApiKey('image');
  const base = effectiveImageBase(cfg);
  const model = effectiveImageModel(cfg);
  const refs = input.references || [];
  const url = `${base}/images/edits`;
  const form = new FormData();
  form.append('model', model);
  const labels = refs.map((r, i) => `Reference image ${i + 1}: ${refLabel(r, refs)}`).join('\n');
  form.append('prompt', `${labels}\n\n${input.prompt}`);
  form.append('n', '1');
  form.append('size', input.size || pixelSize(frame(cfg, input).ratio, frame(cfg, input).tier));
  refs.forEach((r, i) => {
    const ext = /jpe?g/i.test(r.mime) ? 'jpg' : /webp/i.test(r.mime) ? 'webp' : 'png';
    form.append('image[]', b64ToBlob(r.b64, r.mime), `ref${i + 1}.${ext}`);
  });
  const res = await withTransientRetry(
    () =>
      netFetch(url, {
        method: 'POST',
        signal: input.signal,
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        body: form,
      }),
    input.signal
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if ([404, 405, 415, 501].includes(res.status) || (res.status === 400 && /image|edit|unsupported|not support|unknown/i.test(text))) {
      throw new EditsUnsupported(`${res.status} ${cleanErr(text)}`);
    }
    throw imageHttpError(res.status, url, text, cfg);
  }
  const data = await res.json();
  const item = data?.data?.[0];
  if (item?.b64_json) return b64ToBlob(item.b64_json);
  if (item?.url) {
    const img = await netFetch(item.url, {});
    if (!img.ok) throw new Error('Не удалось загрузить сгенерированное изображение по URL');
    return img.blob();
  }
  throw new Error('Пустой ответ image-провайдера');
}

async function generateOpenAI(cfg: ImageGenConfig, input: ImageGenInput): Promise<Blob> {
  const key = getApiKey('image');
  const base = effectiveImageBase(cfg);
  const model = effectiveImageModel(cfg);
  if (input.references?.length) {
    try {
      return await generateOpenAIEdit(cfg, input);
    } catch (e) {
      if (!(e instanceof EditsUnsupported)) throw e;
      input.onRefsDropped?.(`шлюз не принял картинки-образцы (/images/edits: ${e.message})`);
      logEvent(
        'warn',
        'image',
        `Рефы не ушли: шлюз не принял /images/edits (${e.message}). Рисую только по тексту. ` +
          'Рефы точно работают на Google напрямую и на шлюзах через «OpenAI-совместимый чат».'
      );
    }
  }

  const url = `${base}/images/generations`;
  const res = await netFetch(url, {
    method: 'POST',
    signal: input.signal,
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({
      model,
      prompt: input.prompt,
      n: 1,
      // Здесь кадр задаётся только пикселями — пересчитываем соотношение в WxH.
      size: input.size || pixelSize(frame(cfg, input).ratio, frame(cfg, input).tier),
      response_format: 'b64_json',
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw imageHttpError(res.status, url, text, cfg);
  }
  const data = await res.json();
  const item = data?.data?.[0];
  if (item?.b64_json) return b64ToBlob(item.b64_json);
  if (item?.url) {
    const img = await netFetch(item.url, {});
    if (!img.ok) throw new Error('Не удалось загрузить сгенерированное изображение по URL');
    return img.blob();
  }
  throw new Error('Пустой ответ image-провайдера');
}

// Список моделей image-провайдера — как ⟳ у основного подключения.
//  • gemini — GET {base}/models (x-goog-api-key): у Google модели приходят как
//    "models/gemini-…"; оставляем только те, что умеют generateContent, и
//    поднимаем картиночные (image / imagen) наверх списка.
//  • openai — GET {base}/models (Bearer), терпимый разбор обёрток.
export async function listImageModels(cfg: ImageGenConfig, apiKey: string): Promise<string[]> {
  return (await listImageModelsDetailed(cfg, apiKey)).ids;
}

// То же, с названиями и пометкой «рисует картинки» — для выпадающего списка.
//  • OpenRouter и клоны: name — человеческое имя, architecture.output_modalities
//    (или modality «…->…image») — умеет ли модель отдавать картинку;
//  • Google: displayName, а id приходит как "models/…".
// Где провайдер молчит, картиночность угадываем по имени.
export async function listImageModelsDetailed(
  cfg: ImageGenConfig,
  apiKey: string
): Promise<{ ids: string[]; info: Record<string, { name?: string; image?: boolean }> }> {
  // У NovelAI списка моделей в API нет — берём наш каталог (docs: models).
  if (cfg.providerKind === 'novelai') {
    return {
      ids: NAI_MODELS.map((m) => m.id),
      info: Object.fromEntries(NAI_MODELS.map((m) => [m.id, { name: m.label, image: true }])),
    };
  }
  const base = effectiveImageBase(cfg);
  const url = `${base}/models`;
  const res = await netFetch(url, {
    headers:
      cfg.providerKind === 'gemini'
        ? apiKey
          ? { 'x-goog-api-key': apiKey }
          : {}
        : apiKey
          ? { Authorization: `Bearer ${apiKey}` }
          : {},
  });
  if (!res.ok) throw imageHttpError(res.status, url, await res.text().catch(() => ''), cfg);
  const data = await res.json();
  const list: any[] = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  const guessImage = (m: string) => /image|imagen|dall|flux|sd|diffusion|banana|seedream|ideogram|recraft|kandinsky/i.test(m);
  const info: Record<string, { name?: string; image?: boolean }> = {};
  const ids: string[] = [];
  for (const m of list) {
    if (cfg.providerKind === 'gemini') {
      const methods = m?.supportedGenerationMethods;
      if (Array.isArray(methods) && !methods.includes('generateContent') && !methods.includes('predict')) continue;
    }
    const rawId = typeof m === 'string' ? m : m?.id || m?.name || m?.model || m?.slug;
    if (typeof rawId !== 'string' || !rawId) continue;
    const id = rawId.replace(/^models\//, '');
    if (info[id]) continue;
    const display = typeof m === 'object' ? m?.displayName || (m?.name && m.name !== rawId ? m.name : undefined) : undefined;
    const outs = m?.architecture?.output_modalities;
    const modality = typeof m?.architecture?.modality === 'string' ? m.architecture.modality : '';
    const image = Array.isArray(outs) ? outs.includes('image') : modality.includes('->') ? /->.*image/.test(modality) : guessImage(id + ' ' + (display || ''));
    info[id] = { ...(display ? { name: String(display) } : {}), image };
    ids.push(id);
  }
  // Картиночные модели — вперёд: их в общем списке легко не заметить.
  const sorted = [...ids.filter((m) => info[m].image).sort(), ...ids.filter((m) => !info[m].image).sort()];
  return { ids: sorted, info };
}

export async function testImageConnection(
  cfg: ImageGenConfig,
  apiKey: string
): Promise<{ ok: boolean; message: string }> {
  if (cfg.providerKind === 'novelai') {
    try {
      const a = await novelAiAccount(cfg, apiKey);
      return { ok: naiAccountUsable(a), message: describeNaiAccount(a) };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }
  try {
    const models = await listImageModels(cfg, apiKey);
    const model = effectiveImageModel(cfg);
    const known = models.includes(model);
    return {
      ok: true,
      message: `OK · ${models.length} моделей${known ? '' : ` · «${model}» в списке не найдена (возможно, провайдер отдаёт не всё)`}`,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

function cleanErr(s: string): string {
  const t = (s || '').trim();
  const title = /<title[^>]*>([^<]+)<\/title>/i.exec(t)?.[1];
  if (title) return title.trim();
  return t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

// Blob картинки → base64-реф (без data:-префикса) для gemini.
export async function blobToRef(
  blob: Blob,
  meta?: { who?: string; kind?: ImageRef['kind'] }
): Promise<ImageRef> {
  const small = await downscaleRef(blob);
  const b64: string = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(small);
  });
  return { mime: small.type || 'image/png', b64, who: meta?.who, kind: meta?.kind };
}

// Референс уходит в теле запроса как base64 — а спрайты бывают по несколько
// мегабайт. Три персонажа в кадре = многомегабайтный POST, который на мобильной
// сети рвётся на полпути (шлюз пишет 499 «Client Closed Request»). Для узнавания
// лица и одежды хватает 768px по длинной стороне, поэтому ужимаем. PNG сохраняем:
// у спрайтов прозрачный фон, в JPEG он стал бы чёрным и пролез бы в картинку.
const REF_MAX_SIDE = 768;
async function downscaleRef(blob: Blob): Promise<Blob> {
  try {
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return blob;
    const bmp = await createImageBitmap(blob);
    const side = Math.max(bmp.width, bmp.height);
    if (side <= REF_MAX_SIDE) {
      bmp.close?.();
      return blob;
    }
    const k = REF_MAX_SIDE / side;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * k);
    canvas.height = Math.round(bmp.height * k);
    const ctx = canvas.getContext('2d');
    if (!ctx) return blob;
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const out = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    return out && out.size < blob.size ? out : blob;
  } catch {
    return blob; // не вышло ужать — отправим как есть
  }
}

// ---- NovelAI ----
// Сцена и персонажи — отдельными промптами; к общему промпту дописываются теги
// стиля и (по галочке) теги качества модели, к «нежелательному» — пресет и свои
// теги. Формат запроса: V5 — multipart (как веб-клиент), V4/V4.5 — JSON (как
// SillyTavern); не принял сервер один — пробуем второй.
async function generateNovelAI(cfg: ImageGenConfig, input: ImageGenInput): Promise<Blob> {
  const key = getApiKey('image');
  if (!key) throw new Error('Нет токена NovelAI: впишите постоянный токен (pst-…) в «Подключении к image-API».');
  const base = effectiveImageBase(cfg);
  const nai = cfg.nai ?? defaultNaiConfig();
  const chosen = naiModel(effectiveImageModel(cfg));
  const charRefs = naiSupportsRefs(chosen) && nai.refs ? (input.references || []).filter((r) => r.kind !== 'outfit') : [];
  // С рефом V5 Medium не работает — как веб-клиент, рисуем на V5 Full.
  const model = charRefs.length ? naiModelForRefs(chosen) : chosen;
  if (model !== chosen) input.onNote?.(`с рефом ${chosen.label} не работает — нарисовано на ${model.label} (так делает и сайт NovelAI)`);
  const scene0: NaiScene = input.nai ?? { base: input.prompt, characters: [], negative: '' };
  const max = naiMaxCharacters(model);
  const cast = scene0.characters.filter((c) => c.prompt.trim()).slice(0, max);
  // Правила NovelAI выполняет код: теги количества, girl/boy/other, «Text:» последним…
  const norm = normalizeNaiScene({ base: scene0.base, characters: cast.map((c) => c.prompt) }, model, { quality: nai.quality });
  let characters = cast.map((c, i) => ({ ...c, prompt: norm.characters[i] }));
  for (const n of norm.notes) input.onNote?.(n);
  let baseText = norm.base;
  // «Одним промптом» — как SillyTavern: персонажи дописываются в общий промпт, а
  // отдельных промптов персонажей нет. Реплики («Text:») собираются в одну, в конец.
  if (nai.charMode === 'merged' && characters.length) {
    const cut = (s: string): [string, string] => {
      const at = s.search(/\bText:/);
      return at >= 0 ? [s.slice(0, at).replace(/[\s,.]+$/, ''), s.slice(at + 5).trim()] : [s, ''];
    };
    const [head, text] = cut(baseText);
    const parts = characters.map((c) => cut(c.prompt));
    const texts = [text, ...parts.map((p) => p[1])].filter(Boolean);
    baseText = [head, ...parts.map((p) => p[0])].filter(Boolean).join(', ') + (texts.length ? `. Text: ${texts.join(' ')}` : '');
    characters = [];
  }
  // NSFW по правилу сайта: откровенная сцена — «nsfw» в промпт (если модель-писатель
  // его не поставила) и прочь из «нежелательного»; обычная — «nsfw» в «нежелательное».
  const nsfwMode = nai.nsfw ?? 'story';
  const whole = [baseText, ...characters.map((c) => c.prompt)].join(' | ');
  const explicit = nsfwMode === 'story' && !model.curated && isExplicitPrompt(whole);
  if (nsfwMode === 'never') {
    const drop = (s: string) => s.split(',').filter((t) => t.trim().toLowerCase() !== 'nsfw').join(',').replace(/^\s*,\s*/, '');
    baseText = drop(baseText);
    characters = characters.map((c) => ({ ...c, prompt: drop(c.prompt) }));
  } else if (explicit && !hasNsfwTag(baseText)) {
    baseText = withStyle(baseText, 'nsfw');
    input.onNote?.('сцена откровенная — в промпт добавлен «nsfw» (без него NovelAI рисует «прилично»)');
  }
  let sceneBase = withStyle(baseText, nai.styleTags);
  if (nai.quality) sceneBase = withQuality(sceneBase, model);
  const negative = naiNegativeWithNsfw(
    model,
    [naiUcPresetText(model, nai.ucPreset), nai.negativeTags.trim(), scene0.negative.trim()].filter(Boolean).join(', '),
    explicit || hasNsfwTag(baseText),
    nsfwMode
  );
  const { ratio, tier } = frame(cfg, input);
  const size = naiSize(ratio, nai.freeOnly, tier);
  const defs = naiDefaults(model);
  // Шаги: свои или как у сайта. «Не тратить Anlas» — не больше 28 (бесплатный предел Opus).
  const steps = Math.min(nai.freeOnly ? 28 : 50, nai.steps ?? defs.steps);
  // «native» у V4.5 и V5 не бывает (novelai-python его убирает) — тогда karras.
  const noiseSchedule = nai.noiseSchedule === 'native' && model.family !== 'v3' ? 'karras' : nai.noiseSchedule ?? defs.noiseSchedule;
  // Реф персонажа: один (несколько персонажей-рефов модель сливает в одного).
  // V4.5 сливает несколько рефов в одного — ему один; V5 различает до 16 (каждый +5 Anlas).
  const refsIn = charRefs.slice(0, model.family === 'v5' && nai.refsAll ? naiMaxRefs(model) : 1);
  const refIn = refsIn[0];
  const req: NaiRequest = {
    model,
    scene: { base: sceneBase, characters, negative },
    width: size.width,
    height: size.height,
    steps,
    ucPreset: nai.ucPreset,
    quality: nai.quality,
    scale: nai.scale ?? defs.scale,
    cfgRescale: nai.cfgRescale ?? 0,
    sampler: nai.sampler ?? defs.sampler,
    noiseSchedule,
    skipCfgAboveSigma: nai.varietyBoost ? naiVarietySigma(model, size.width, size.height) : null,
    // Сид всегда явный: его видно в «Что ушло в NovelAI», и картинку можно повторить на сайте.
    seed: nai.seed ?? Math.floor(Math.random() * 4294967295),
    ...(refsIn.length
      ? {
          refs: await Promise.all(
            refsIn.map(async (r) => ({
              b64: await prepareDirectorRef(model, r.b64, r.mime),
              type: nai.refType,
              // У V4.5 сила — до 1 (до 5 только у V5).
              strength: model.family === 'v5' ? nai.refStrength : Math.min(1, nai.refStrength),
              fidelity: nai.refFidelity,
            }))
          ),
        }
      : {}),
  };
  input.onRequest?.({
    model: model.label,
    base: req.scene.base,
    characters: req.scene.characters.map((c) => c.prompt),
    negative: req.scene.negative,
    width: req.width,
    height: req.height,
    steps: req.steps,
    scale: req.scale!,
    cfgRescale: req.cfgRescale ?? 0,
    sampler: req.sampler!,
    noiseSchedule: req.noiseSchedule!,
    varietyBoost: req.skipCfgAboveSigma != null,
    seed: req.seed!,
    refs: req.refs?.length ?? 0,
  });
  if ((input.references || []).length && !refIn) {
    input.onRefsDropped?.(
      naiSupportsRefs(model)
        ? 'реф NovelAI выключен (галочка «Реф персонажа» в студии)'
        : `у модели ${model.label} рефов нет — дизайн держат теги внешности (реф персонажа есть у V4.5 и V5)`
    );
  }
  const url = `${base}/ai/generate-image`;
  const send = (fmt: 3 | 4) =>
    netFetch(url, {
      method: 'POST',
      signal: input.signal,
      headers:
        fmt === 4 ? { Authorization: `Bearer ${key}` } : { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: fmt === 4 ? naiBodyV4(req) : JSON.stringify(naiBodyV3(req)),
    });
  const first: 3 | 4 = model.family === 'v5' ? 4 : 3;
  let res = await withTransientRetry(() => send(first), input.signal);
  // Одна генерация за раз: сразу после прошлой сервер отвечает 429 — ждём и повторяем.
  if (res.status === 429 && !input.signal?.aborted) {
    await new Promise((r) => setTimeout(r, 2500));
    res = await send(first);
  }
  if ((res.status === 400 || res.status === 422) && !input.signal?.aborted) {
    const errText = await res.text().catch(() => '');
    // Не формат: денег или подписки нет — второй формат ответит то же самое.
    if (/anlas|insufficient|not enough/i.test(errText) || isNaiTrialError(errText)) throw naiError(res.status, url, errText);
    logEvent('warn', 'image', `NovelAI не принял запрос в формате ${first} (${cleanErr(errText)}) — пробую другой формат`);
    res = await send(first === 4 ? 3 : 4);
  }
  if (!res.ok) throw naiError(res.status, url, await res.text().catch(() => ''));
  return naiImageFromResponse(await res.arrayBuffer());
}

function naiError(status: number, url: string, body: string): Error {
  let msg = cleanErr(body);
  try {
    const j = JSON.parse(body);
    if (typeof j?.message === 'string') msg = j.message;
  } catch {
    /* не JSON */
  }
  const hint = isNaiTrialError(msg)
    ? 'NovelAI считает аккаунт этого токена ПРОБНЫМ (без подписки): пробные картинки он рисует только на своём сайте, с капчей, — через API нельзя. ' +
      'Проверьте кнопкой «Подписка и Anlas» в подключении: если там не Opus/Scroll/Tablet или «не активна» — подписки на этом аккаунте нет ' +
      '(частая причина — токен создан на другом аккаунте, не на том, где оплачена подписка). Токен берётся на novelai.net → Account Settings → Get Persistent API Token, войдя в аккаунт с подпиской.'
    : status === 401
      ? 'токен не принят — нужен постоянный токен (pst-…) из настроек аккаунта NovelAI.'
      : status === 402
        ? 'не хватает Anlas (или подписки) на такую генерацию. Включите «Не тратить Anlas» в студии или пополните баланс.'
        : status === 429
          ? 'NovelAI рисует по одной картинке за раз — предыдущая ещё не закончилась. Повторите через пару секунд.'
          : '';
  return new Error(`NovelAI вернул ${status}${hint ? `: ${hint}` : ''}\nЗапрос: ${url}${msg ? `\nОтвет: ${msg}` : ''}`);
}

/** Подписка и баланс Anlas — по тому же токену. */
export async function novelAiAccount(cfg: ImageGenConfig, apiKey = getApiKey('image')): Promise<NaiAccount> {
  const url = `${effectiveImageBase(cfg)}/user/subscription`;
  const res = await netFetch(url, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} });
  if (!res.ok) throw naiError(res.status, url, await res.text().catch(() => ''));
  const account = parseNaiAccount(await res.json());
  // Пробный ли доступ — отдельным запросом; не ответил — не беда, подписка уже есть.
  try {
    const info = await netFetch(`${effectiveImageBase(cfg)}/user/information`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} });
    if (info.ok) return withNaiInformation(account, await info.json());
  } catch {
    /* ignore */
  }
  return account;
}

export function naiAccountUsable(a: NaiAccount): boolean {
  return a.active && a.tier > 0;
}

export function describeNaiAccount(a: NaiAccount): string {
  if (!naiAccountUsable(a)) {
    return (
      `Подписки на аккаунте этого токена нет (${a.tierName}${a.active ? '' : ', не активна'})` +
      (a.trialActivated ? ` — он на пробном доступе${a.trialImagesLeft !== undefined ? `, пробных картинок: ${a.trialImagesLeft}` : ''}` : '') +
      `. Anlas: ${a.anlas.toLocaleString('ru')}.\n` +
      'Через API NovelAI такому аккаунту не рисует — просит капчу («Recaptcha token is required for trial generation»). ' +
      'Если подписка у вас есть — токен создан на другом аккаунте: войдите на novelai.net в аккаунт с подпиской → Account Settings → Get Persistent API Token.'
    );
  }
  return (
    `OK · подписка ${a.tierName} · Anlas: ${a.anlas.toLocaleString('ru')}` +
    (a.tier >= 3 ? ' · генерации до 1 Мп и 28 шагов бесплатны' : ' · бесплатных генераций нет — каждая стоит Anlas') +
    (a.v5UsagePercent !== undefined
      ? ` · лимит V5: ${a.v5UsagePercent}%${a.v5UsageNegative ? ' — исчерпан, V5 сейчас за Anlas' : ''}`
      : '')
  );
}
