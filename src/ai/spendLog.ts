// ЖУРНАЛ РАСХОДА. Шлюз показывает «потрачено за день» одной цифрой, а ход — это
// не один запрос: рядом идут свёртка памяти, Game Master, добор сводки, подбор
// фонов, студия картинок. Здесь — каждый запрос с подписью, на что он ушёл, и
// счёт самого провайдера: вход, сколько из него из кэша, выход, размышление.
// Хранится локально (последние сутки-двое), чтобы пережить перезагрузку.

import type { ProviderUsage } from './tokenCalibration';

export interface SpendEntry {
  at: number;
  purpose: string;
  model: string;
  /** Нет счёта провайдера: шлюз не прислал usage (или поток без него). */
  unknown?: boolean;
  prompt?: number;
  cached?: number;
  output?: number;
  reasoning?: number;
  /** Сколько мы ОТПРАВИЛИ — наш счёт ровно того текста, что ушёл в шлюз. */
  sent?: number;
  sentExact?: boolean;
  /** Картинок во вложениях запроса. */
  images?: number;
}

export interface SentSize {
  sent: number;
  sentExact: boolean;
  images?: number;
}

const KEY = 'nf_spend_log';
const KEEP_MS = 2 * 24 * 3600 * 1000;
const MAX = 400;

function load(): SpendEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function noteSpend(purpose: string, model: string, u: ProviderUsage | null, size?: SentSize): void {
  const base: SpendEntry = u
    ? {
        at: Date.now(),
        purpose,
        model,
        prompt: u.promptTokens,
        cached: u.cachedTokens,
        output: u.completionTokens,
        reasoning: u.reasoningTokens,
      }
    : { at: Date.now(), purpose, model, unknown: true };
  const e: SpendEntry = { ...base, ...(size || {}) };
  const now = Date.now();
  const list = [...load().filter((x) => now - x.at < KEEP_MS), e].slice(-MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

export interface SpendGroup {
  purpose: string;
  n: number;
  /** Запросов без счёта провайдера. */
  unknown: number;
  prompt: number;
  cached: number;
  output: number;
  reasoning: number;
  /** Сумма нашего счёта отправленного и самый большой запрос. */
  sent: number;
  sentMax: number;
  sentExact: boolean;
}

/** Расход с начала суток (по местному времени), по назначению запроса. */
export function spendToday(): { groups: SpendGroup[]; total: SpendGroup } {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const blank = (purpose: string): SpendGroup => ({ purpose, n: 0, unknown: 0, prompt: 0, cached: 0, output: 0, reasoning: 0, sent: 0, sentMax: 0, sentExact: true });
  const total = blank('Всего');
  const by = new Map<string, SpendGroup>();
  for (const e of load()) {
    if (e.at < start.getTime()) continue;
    const g = by.get(e.purpose) ?? blank(e.purpose);
    for (const t of [g, total]) {
      t.n++;
      if (e.unknown) t.unknown++;
      t.prompt += e.prompt ?? 0;
      t.cached += e.cached ?? 0;
      t.output += e.output ?? 0;
      t.reasoning += e.reasoning ?? 0;
      t.sent += e.sent ?? 0;
      t.sentMax = Math.max(t.sentMax, e.sent ?? 0);
      if (e.sent !== undefined && !e.sentExact) t.sentExact = false;
    }
    by.set(e.purpose, g);
  }
  const w = (g: SpendGroup) => Math.max(g.prompt, g.sent) + g.output;
  const groups = [...by.values()].sort((a, b) => w(b) - w(a));
  return { groups, total };
}

/** Последние запросы по порядку — видно, сколько их уходит на один ход. */
export function recentSpend(n = 10): SpendEntry[] {
  return load().slice(-n).reverse();
}

export function clearSpend(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
