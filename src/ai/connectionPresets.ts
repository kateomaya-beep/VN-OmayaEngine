import { create } from 'zustand';
import { uid } from '../shared/utils';
import { getApiKey, setApiKey } from './keys';
import { getConnection, useConnection } from './connection';
import type { ApiConnection } from '../shared/types';

// Именованные пресеты подключения к ИИ — чтобы держать несколько провайдеров и
// быстро переключаться. У каждого пресета СВОЙ ключ (иначе провайдеры одного типа
// делили бы один ключ). Всё в localStorage; ключи — под ролью `cpreset:<id>`.

export interface ConnectionPreset {
  id: string;
  name: string;
  provider: ApiConnection['provider'];
  baseUrl: string;
  model: string;
  availableModels?: string[];
  /** Сохранён из раздела «Картинки»: сервис картинок (NovelAI, Gemini…). В текстовых
   *  разделах такие не показываем — там они бесполезны. */
  imageKind?: 'gemini' | 'openai' | 'openai_chat' | 'novelai';
}

// ОБЩИЙ СПИСОК ДЛЯ ВСЕХ РАЗДЕЛОВ РОЗЕТКИ. Пресет сохраняется один раз — и
// применяется в любом разделе (основное, ассистент, саммари, студия, поиск по
// прошлому, ассеты): адрес, модель и ключ встают в этот раздел, ключ — под его ролью.
export interface PresetTarget {
  /** Роль ключа раздела: 'openai-compatible', 'assistant', 'summary', 'studio', 'image'…
   *  Функция — для основного: там ключ лежит под ролью провайдера пресета. */
  keyRole: string | ((p: ConnectionPreset) => string);
  /** Подставить подключение в раздел. */
  apply: (c: ApiConnection, p: ConnectionPreset) => void;
}

const LS_KEY = 'nf_conn_presets';
const keyRole = (id: string) => `cpreset:${id}`;

function load(): ConnectionPreset[] {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((p) => p && typeof p.name === 'string' && typeof p.baseUrl === 'string')
      .map((p) => ({
        id: typeof p.id === 'string' ? p.id : uid('cp'),
        name: p.name,
        provider: p.provider === 'anthropic' ? 'anthropic' : 'openai-compatible',
        baseUrl: p.baseUrl,
        model: typeof p.model === 'string' ? p.model : '',
        availableModels: Array.isArray(p.availableModels) ? p.availableModels : undefined,
        imageKind: ['gemini', 'openai', 'openai_chat', 'novelai'].includes(p.imageKind) ? p.imageKind : undefined,
      }));
  } catch {
    return [];
  }
}

function persist(list: ConnectionPreset[]) {
  localStorage.setItem(LS_KEY, JSON.stringify(list));
}

interface PresetStore {
  presets: ConnectionPreset[];
  activeId: string | null; // последний применённый (для подсветки)
  saveCurrent: (name: string) => void;
  apply: (id: string) => void;
  remove: (id: string) => void;
  /** Сохранить подключение любого раздела (с его ключом) в общий список. */
  saveFrom: (name: string, conn: ApiConnection, keyRole: string, imageKind?: ConnectionPreset['imageKind']) => void;
  /** Применить пресет к разделу. */
  applyTo: (id: string, target: PresetTarget) => void;
}

export const useConnectionPresets = create<PresetStore>((set, get) => ({
  presets: load(),
  activeId: null,
  // Снимок ТЕКУЩЕГО подключения (+ его активного ключа) в именованный пресет.
  // Совпадение по имени — перезапись.
  saveCurrent: (name) => {
    const clean = name.trim();
    if (!clean) return;
    const conn = getConnection();
    const existing = get().presets.find((p) => p.name.toLowerCase() === clean.toLowerCase());
    const id = existing?.id || uid('cp');
    const preset: ConnectionPreset = {
      id,
      name: clean,
      provider: conn.provider,
      baseUrl: conn.baseUrl,
      model: conn.model || '',
      availableModels: conn.availableModels,
    };
    setApiKey(keyRole(id), getApiKey(conn.provider)); // ключ пресета = текущий активный ключ провайдера
    const next = existing
      ? get().presets.map((p) => (p.id === id ? preset : p))
      : [...get().presets, preset];
    persist(next);
    set({ presets: next, activeId: id });
  },
  // Применить пресет: подставить его в активное подключение + перенести его ключ в
  // активную роль провайдера (её читает генерация).
  apply: (id) => {
    const p = get().presets.find((x) => x.id === id);
    if (!p) return;
    useConnection.getState().setConnection({
      provider: p.provider,
      baseUrl: p.baseUrl,
      model: p.model,
      availableModels: p.availableModels,
    });
    setApiKey(p.provider, getApiKey(keyRole(p.id)));
    set({ activeId: id });
  },
  saveFrom: (name, conn, role, imageKind) => {
    const clean = name.trim();
    if (!clean) return;
    const existing = get().presets.find((p) => p.name.toLowerCase() === clean.toLowerCase());
    const id = existing?.id || uid('cp');
    const preset: ConnectionPreset = {
      id,
      name: clean,
      provider: conn.provider,
      baseUrl: conn.baseUrl,
      model: conn.model || '',
      availableModels: conn.availableModels,
      ...(imageKind ? { imageKind } : {}),
    };
    setApiKey(keyRole(id), getApiKey(role));
    const next = existing ? get().presets.map((p) => (p.id === id ? preset : p)) : [...get().presets, preset];
    persist(next);
    set({ presets: next });
  },
  applyTo: (id, target) => {
    const p = get().presets.find((x) => x.id === id);
    if (!p) return;
    target.apply({ provider: p.provider, baseUrl: p.baseUrl, model: p.model || undefined, availableModels: p.availableModels }, p);
    setApiKey(typeof target.keyRole === 'function' ? target.keyRole(p) : target.keyRole, getApiKey(keyRole(p.id)));
    set({ activeId: id });
  },
  remove: (id) => {
    setApiKey(keyRole(id), ''); // чистим ключ пресета
    const next = get().presets.filter((p) => p.id !== id);
    persist(next);
    set({ presets: next, activeId: get().activeId === id ? null : get().activeId });
  },
}));
