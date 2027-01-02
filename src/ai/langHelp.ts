import { create } from 'zustand';
import type { ApiConnection, DictionaryEntry } from '../shared/types';
import { uid } from '../shared/utils';
import { getApiKey } from './keys';
import { getConnection } from './connection';
import { runCompletion } from './providers';
import { extractJson } from './responseParser';

// ПОМОЩЬ С АНГЛИЙСКИМ: перевод слова или фразы и проверка своего ответа. Запросы идут
// мимо рассказчика: своё подключение (можно модель подешевле), в историю и в запрос
// хода ничего не попадает.

export const LANG_KEY_ROLE = 'langHelp';
const LS_KEY = 'nf_lang_conn';

export interface LangConnectionState {
  enabled: boolean;
  conn: ApiConnection;
}
const DEFAULT: LangConnectionState = { enabled: false, conn: { provider: 'openai-compatible', baseUrl: '' } };

function load(): LangConnectionState {
  try {
    const v = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (!v?.conn || typeof v.conn !== 'object') return DEFAULT;
    return {
      enabled: !!v.enabled,
      conn: {
        provider: v.conn.provider === 'anthropic' ? 'anthropic' : 'openai-compatible',
        baseUrl: typeof v.conn.baseUrl === 'string' ? v.conn.baseUrl : '',
        model: typeof v.conn.model === 'string' && v.conn.model ? v.conn.model : undefined,
        availableModels: Array.isArray(v.conn.availableModels) ? v.conn.availableModels.filter((x: unknown) => typeof x === 'string') : undefined,
      },
    };
  } catch {
    return DEFAULT;
  }
}

export const useLangConnection = create<LangConnectionState & { set: (p: Partial<LangConnectionState>) => void }>((set, get) => ({
  ...load(),
  set: (p) => {
    const next = { enabled: get().enabled, conn: get().conn, ...p };
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(next));
    } catch {
      /* приватный режим */
    }
    set(next);
  },
}));

/** Подключение перевода и проверки; undefined — основное. */
export function langConnection(): { conn: ApiConnection; keyRole: string } | undefined {
  const { enabled, conn } = useLangConnection.getState();
  if (!enabled || !conn.model) return undefined;
  // Ключ не вписан, а адрес тот же, что у основного, — ключ основного (иначе 401).
  const main = getConnection();
  const bare = (u?: string) => (u || '').replace(/\/+$/, '');
  const same = main.provider === conn.provider && bare(main.baseUrl) === bare(conn.baseUrl);
  return { conn, keyRole: !getApiKey(LANG_KEY_ROLE).trim() && same ? main.provider : LANG_KEY_ROLE };
}

// ── Слово и предложение в тексте ──

const WORD = /[A-Za-zÀ-ÖØ-öø-ÿ]+(?:['’-][A-Za-zÀ-ÖØ-öø-ÿ]+)*/g;

/** Английское слово под позицией в тексте. */
export function wordAt(text: string, at: number): { word: string; start: number; end: number } | null {
  for (const m of text.matchAll(WORD)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (at < start) return null;
    if (at <= end) return { word: m[0], start, end };
  }
  return null;
}

/** Предложение, в котором лежит отрезок: оно же — пример в словарике. */
export function sentenceAround(text: string, start: number, end: number): string {
  let from = 0;
  let to = text.length;
  for (const m of text.matchAll(/[.!?…]+["”’»)*]*\s+|\n+/g)) {
    const i = m.index ?? 0;
    if (/\b(Mr|Mrs|Ms|Dr|St|Prof|vs)$/.test(text.slice(0, i)) && m[0][0] === '.') continue;
    const stop = i + m[0].length;
    if (stop <= start) from = stop;
    else if (i >= end) {
      to = stop;
      break;
    }
  }
  const s = text.slice(from, to).trim();
  // Предложение без точек на полстраницы: берём окрестность.
  return s.length <= 400 ? s : text.slice(Math.max(from, start - 180), Math.min(to, end + 180)).trim();
}

// ── Запросы ──

const FICTION = 'The text is from an adult fiction roleplay. Work with it faithfully, including slang, swearing and explicit passages; do not comment on the content. ';

async function ask(purpose: string, system: string, content: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const raw = await runCompletion({
    purpose,
    system,
    messages: [{ role: 'user', content }],
    temperature: 0.2,
    // С запасом: думающая модель тратит на размышление тысячи ещё до ответа.
    maxTokens: 12000,
    reasoningEffort: 'none',
    connection: langConnection(),
    signal,
  });
  const json = extractJson(raw);
  try {
    const v = JSON.parse(json || '');
    if (v && typeof v === 'object') return v;
  } catch {
    /* ниже */
  }
  throw new Error('Модель ответила не по форме. Попробуйте ещё раз или возьмите другую модель (🔌 → Английский).');
}
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export interface LookupQuery {
  kind: 'word' | 'phrase';
  text: string;
  sentence: string;
  /** Абзац вокруг — чтобы было ясно, о ком и о чём речь. */
  context: string;
}
const flat = (s: string) => s.replace(/’/g, "'").replace(/\s+/g, ' ').trim();
const lookupKey = (q: { kind: string; text: string; sentence: string }) => `${q.kind}|${flat(q.text).toLowerCase()}|${flat(q.sentence)}`;

/** То же слово в той же фразе уже смотрели: ответ берётся из словарика, без запроса. */
export const findEntry = (list: DictionaryEntry[] | undefined, q: LookupQuery) => list?.find((e) => lookupKey(e) === lookupKey(q));

const running = new Map<string, Promise<DictionaryEntry>>();

export function lookup(q: LookupQuery): Promise<DictionaryEntry> {
  const key = lookupKey(q);
  const now = running.get(key);
  if (now) return now;
  const job = (async () => {
    const word = q.kind === 'word';
    const v = await ask(
      'Английский: перевод',
      FICTION +
        'You help a Russian speaker read English. ' +
        (word
          ? 'Explain ONE word as it is used in the given sentence. Return only JSON: {"ipa": string, "translation": string, "base": string, "note": string}. ' +
            'ipa: transcription of the word in this form, in slashes. translation: the Russian meaning in THIS sentence, in the fitting form, 1–4 words. ' +
            'base: dictionary form if it differs, else "". note: in Russian, one short line, only if needed: the word is part of a phrasal verb or idiom (name it whole and translate it), slang, a play on words; else "".'
          : 'Translate the selected phrase as a whole, as it reads in this context. Return only JSON: {"ipa": string, "translation": string, "note": string}. ' +
            'ipa: transcription of the phrase in slashes if it has up to 6 words, else "". translation: natural Russian with the same tone. note: in Russian, one short line on an idiom or slang in it, else "".'),
      `${word ? 'Word' : 'Selected phrase'}: ${q.text}\nSentence: ${q.sentence}\nAround it: ${q.context}`
    );
    const translation = str(v.translation);
    if (!translation) throw new Error('Модель не дала перевода. Нажмите ещё раз.');
    const base = str(v.base);
    return {
      id: uid('w'),
      kind: q.kind,
      text: q.text,
      sentence: q.sentence,
      translation,
      ...(str(v.ipa) ? { ipa: str(v.ipa) } : {}),
      ...(base && base.toLowerCase() !== q.text.toLowerCase() ? { base } : {}),
      ...(str(v.note) ? { note: str(v.note) } : {}),
      at: Date.now(),
    } satisfies DictionaryEntry;
  })();
  running.set(key, job);
  void job.catch(() => {}).finally(() => running.delete(key));
  return job;
}

export interface CheckResult {
  source: string;
  corrected: string;
  notes: string[];
}
const checked = new Map<string, CheckResult>();

/** Проверка ответа игрока. before — последняя реплика рассказчика, для смысла. */
export async function checkEnglish(source: string, before: string, signal?: AbortSignal): Promise<CheckResult> {
  const known = checked.get(source);
  if (known) return known;
  // Команда («/ooc …») — не текст: модели её не показываем и возвращаем на место.
  const command = /^\/\S+\s*/.exec(source)?.[0] ?? '';
  const v = await ask(
    'Английский: проверка',
    FICTION +
      'A Russian speaker writes their turn in English. Correct it. Return only JSON: {"corrected": string, "notes": [string]}. ' +
      'corrected: the same turn with mistakes and unnatural wording fixed, nothing else changed: keep the meaning, tone, character\'s voice, deliberate slang and fragments, names, line breaks and markup such as *asterisks* and quotes. Words written in Russian are put into English. ' +
      'If it is already fine, return it unchanged with empty notes. ' +
      'notes: in Russian, one short line per change: what was → what is, and why. Most important first, six at most. Do not rate the writer.',
    `${before ? `What they answer to (context only): ${before.slice(-700)}\n\n` : ''}Their turn:\n${source.slice(command.length)}`,
    signal
  );
  const corrected = str(v.corrected);
  if (!corrected) throw new Error('Модель не вернула исправленный текст. Нажмите ещё раз.');
  const res = { source, corrected: command + corrected, notes: Array.isArray(v.notes) ? v.notes.map(str).filter(Boolean).slice(0, 8) : [] };
  checked.set(source, res);
  return res;
}
