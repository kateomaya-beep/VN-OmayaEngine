import { create } from 'zustand';
import type { ApiConnection, AssetSelectorSource, Project } from '../shared/types';

// ДОПОЛНИТЕЛЬНЫЕ ПОДКЛЮЧЕНИЯ — ОБЩИЕ НА ВСЕ ИСТОРИИ. Саммари (свёртка памяти),
// поиск по прошлому (эмбеддинги) и подбор ассетов раньше хранились в каждой
// истории свои: новая ролка — настраивай заново, а свёртка молча шла не туда.
// Теперь они живут здесь, как основное подключение, и настраиваются в розетке.
//
// ПЕРЕЕЗД. null — раздел ещё ни разу не настраивался. Тогда при первом обращении
// берём настройку из истории, где она была задана, и делаем её общей: ничего не
// теряется. Ключи и так общие — под ролями 'summary', 'embeddings', 'assetSelector'.

export interface SummarySide {
  /** Выключено — свёртка идёт через основное подключение. */
  enabled: boolean;
  conn: ApiConnection;
}
export interface EmbeddingsSide {
  conn: ApiConnection;
}
export interface AssetsSide {
  source: AssetSelectorSource;
  conn: ApiConnection;
}

interface SideState {
  summary: SummarySide | null;
  embeddings: EmbeddingsSide | null;
  assets: AssetsSide | null;
}

const LS_KEY = 'nf_side_conns';

const normConn = (c: any, fallbackModel?: string): ApiConnection => ({
  provider: c?.provider === 'anthropic' ? 'anthropic' : 'openai-compatible',
  baseUrl: typeof c?.baseUrl === 'string' ? c.baseUrl : '',
  model: typeof c?.model === 'string' && c.model ? c.model : fallbackModel,
  availableModels: Array.isArray(c?.availableModels) ? c.availableModels.filter((x: unknown) => typeof x === 'string') : undefined,
});

function load(): SideState {
  try {
    const v = JSON.parse(localStorage.getItem(LS_KEY) || 'null') || {};
    return {
      summary: v.summary && typeof v.summary === 'object' ? { enabled: !!v.summary.enabled, conn: normConn(v.summary.conn) } : null,
      embeddings: v.embeddings && typeof v.embeddings === 'object' ? { conn: normConn(v.embeddings.conn, 'text-embedding-3-small') } : null,
      assets:
        v.assets && typeof v.assets === 'object'
          ? { source: ['main', 'custom', 'local'].includes(v.assets.source) ? v.assets.source : 'main', conn: normConn(v.assets.conn) }
          : null,
    };
  } catch {
    return { summary: null, embeddings: null, assets: null };
  }
}

interface Store extends SideState {
  setSummary: (p: Partial<SummarySide>) => void;
  setEmbeddings: (p: Partial<EmbeddingsSide>) => void;
  setAssets: (p: Partial<AssetsSide>) => void;
}

const EMPTY: ApiConnection = { provider: 'openai-compatible', baseUrl: '' };

export const useSideConnections = create<Store>((set, get) => {
  const save = (next: SideState) => {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({ summary: next.summary, embeddings: next.embeddings, assets: next.assets }));
    } catch {
      /* ignore */
    }
    set(next);
  };
  const cur = () => ({ summary: get().summary, embeddings: get().embeddings, assets: get().assets });
  return {
    ...load(),
    setSummary: (p) => save({ ...cur(), summary: { enabled: false, conn: EMPTY, ...(get().summary || {}), ...p } }),
    setEmbeddings: (p) =>
      save({ ...cur(), embeddings: { conn: { ...EMPTY, baseUrl: 'https://api.openai.com/v1', model: 'text-embedding-3-small' }, ...(get().embeddings || {}), ...p } }),
    setAssets: (p) => save({ ...cur(), assets: { source: 'main', conn: EMPTY, ...(get().assets || {}), ...p } }),
  };
});

// ── Чтение с переездом из истории ───────────────────────────────────────────

/** Подключение свёртки (саммари); undefined — основное. */
export function summaryConnectionFor(project?: Project | null): ApiConnection | undefined {
  const s = useSideConnections.getState();
  if (!s.summary) {
    const old = project?.aiConfig.summaryConnection;
    if (!old) return undefined;
    s.setSummary({ enabled: true, conn: old });
    return old;
  }
  return s.summary.enabled && s.summary.conn.baseUrl ? s.summary.conn : undefined;
}

/** Подключение эмбеддингов («Свой API» в поиске по прошлому). */
export function embeddingsConnectionFor(project?: Project | null): ApiConnection | undefined {
  const s = useSideConnections.getState();
  if (!s.embeddings) {
    const old = project?.memoryConfig.embeddingsConnection;
    if (!old) return undefined;
    s.setEmbeddings({ conn: old });
    return old;
  }
  return s.embeddings.conn.baseUrl ? s.embeddings.conn : undefined;
}

/** Подбор ассетов (новелла): источник и подключение. */
export function assetSelectorFor(project?: Project | null): AssetsSide {
  const s = useSideConnections.getState();
  if (!s.assets) {
    const old = project?.aiConfig.assetSelector;
    if (!old || old.source === 'main') return { source: 'main', conn: EMPTY };
    const next: AssetsSide = { source: old.source, conn: old.customApi || EMPTY };
    s.setAssets(next);
    return next;
  }
  return s.assets;
}

/** Переезд настроек истории в общие (вызывается вне рендера: при открытии розетки, в начале хода). */
export function migrateSideConnections(project?: Project | null): void {
  if (!project) return;
  summaryConnectionFor(project);
  embeddingsConnectionFor(project);
  assetSelectorFor(project);
}

/** То же, что summaryConnectionFor, но без переезда — для показа в интерфейсе. */
export function peekSummaryConnection(project?: Project | null): ApiConnection | undefined {
  const s = useSideConnections.getState().summary;
  if (!s) return project?.aiConfig.summaryConnection;
  return s.enabled && s.conn.baseUrl ? s.conn : undefined;
}
