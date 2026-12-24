import { create } from 'zustand';
import type { LlmRole } from '../shared/types';

// ЧТО УХОДИТ МОДЕЛИ — карта запроса и всё, что движок изменил от себя. Живёт
// только в памяти вкладки: внутри вся история, на диске ей делать нечего.

export type TraceZone = 'system' | 'before' | 'history' | 'pre-move' | 'move' | 'after';

export interface TraceSegment {
  zone: TraceZone;
  label: string;
  role: LlmRole;
  content: string;
  /** Глубина вставки, если кусок вставлен «на глубину». */
  depth?: number;
  /** Директива движка, которую можно выключить (см. ENGINE_DIRECTIVES). */
  engineKey?: EngineDirective;
}

/** Движок сделал не так, как настроено (или добавил от себя) — что, почему и как вернуть. */
export interface EngineNote {
  what: string;
  why: string;
  fix?: string;
}

export type EngineDirective = 'length' | 'language' | 'style' | 'order' | 'now' | 'reminders' | 'ooc' | 'notes' | 'banwords';
export const ENGINE_DIRECTIVES: { key: EngineDirective; label: string }[] = [
  { key: 'ooc', label: 'Невидимая OOC-записка' },
  { key: 'notes', label: 'Авторские заметки' },
  { key: 'banwords', label: 'Стоп-слова' },
  { key: 'length', label: 'Длина хода' },
  { key: 'language', label: 'Язык повествования' },
  { key: 'style', label: 'Стиль русского' },
  { key: 'order', label: 'Пояснение порядка контекста' },
  { key: 'now', label: 'Состояние прямо сейчас' },
  { key: 'reminders', label: 'Напоминания по включённым блокам' },
];

export function isEngineDirective(v: unknown): v is EngineDirective {
  return ENGINE_DIRECTIVES.some((d) => d.key === v);
}

export interface RequestTrace {
  segments: TraceSegment[];
  notes: EngineNote[];
}

export interface Attempt {
  body: Record<string, any>;
  status?: number;
  error?: string;
}

export interface SentRequest extends RequestTrace {
  at: number;
  model: string;
  baseUrl: string;
  /** Попытки по порядку: последняя — то, на что модель ответила (или отказала). */
  attempts: Attempt[];
  sentNotes: EngineNote[];
  outcome: 'pending' | 'ok' | 'error';
  error?: string;
  /** Что модель написала в <thinking>. '' — план просили, она его пропустила. */
  plan?: string;
}

/** Записать план к последнему ходу: по нему видно, сработала ли думалка. */
export function notePlan(plan: string): void {
  const { last } = useRequestTrace.getState();
  if (last) useRequestTrace.setState({ last: { ...last, plan } });
}

interface TraceStore {
  last: SentRequest | null;
  open: boolean;
  tab: 'next' | 'last' | 'model';
  show: (tab?: TraceStore['tab']) => void;
  close: () => void;
}

export const useRequestTrace = create<TraceStore>((set) => ({
  last: null,
  open: false,
  tab: 'next',
  show: (tab) => set((s) => ({ open: true, tab: tab ?? s.tab })),
  close: () => set({ open: false }),
}));

export type TraceHandle = SentRequest;

export function beginTrace(trace: RequestTrace, model: string, baseUrl: string): TraceHandle {
  const rec: SentRequest = { ...trace, at: Date.now(), model, baseUrl, attempts: [], sentNotes: [], outcome: 'pending' };
  useRequestTrace.setState({ last: rec });
  return rec;
}

/** Обновить запись. Запоздавший ответ прошлого хода новую запись не трогает. */
export function updateTrace(h: TraceHandle | undefined, patch: Partial<SentRequest>): void {
  if (!h) return;
  Object.assign(h, patch);
  if (useRequestTrace.getState().last?.at === h.at) useRequestTrace.setState({ last: { ...h } });
}
