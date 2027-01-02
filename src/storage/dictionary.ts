import type { DictionaryEntry, Project } from '../shared/types';

// СЛОВАРИК лежит в самой истории: так он едет на диск лаунчера, на другое устройство и в
// архив «с прогрессом» вместе с ней. Историю удалили или убрали в архив — слова остаются
// здесь, в браузере: выученное не должно пропадать вместе с ролкой.

const LS_KEY = 'nf_words_kept';
export type StoredWord = DictionaryEntry & { story: string };

export function normalizeDictionary(raw: unknown): DictionaryEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  const list = raw
    .filter((e) => e && s(e.id) && s(e.text) && s(e.translation))
    .map((e): DictionaryEntry => ({
      id: e.id,
      kind: e.kind === 'phrase' ? 'phrase' : 'word',
      text: e.text,
      sentence: s(e.sentence) ?? '',
      translation: e.translation,
      ...(s(e.ipa) ? { ipa: e.ipa } : {}),
      ...(s(e.base) ? { base: e.base } : {}),
      ...(s(e.note) ? { note: e.note } : {}),
      at: typeof e.at === 'number' ? e.at : 0,
    }));
  return list.length ? list : undefined;
}

export function keptWords(): StoredWord[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
    const story = new Map<string, string>((Array.isArray(raw) ? raw : []).map((e: any) => [e?.id, String(e?.story ?? '')]));
    return (normalizeDictionary(raw) ?? []).map((e) => ({ ...e, story: story.get(e.id) || '' }));
  } catch {
    return [];
  }
}
const writeKept = (list: StoredWord[]) => localStorage.setItem(LS_KEY, JSON.stringify(list));

/** Перед удалением или архивом истории. */
export function keepWords(project?: Pick<Project, 'dictionary' | 'meta'> | null): void {
  if (!project?.dictionary?.length) return;
  try {
    writeKept(mergeWords(keptWords(), project.dictionary.map((e) => ({ ...e, story: project.meta.title }))));
  } catch {
    /* нет места — историю всё равно удаляем, как просили */
  }
}
export const dropKept = (id: string) => writeKept(keptWords().filter((e) => e.id !== id));

/** Все слова без повторов (копия истории хранит те же записи), свежие сверху. */
export function mergeWords(...lists: StoredWord[][]): StoredWord[] {
  const byId = new Map<string, StoredWord>();
  for (const e of lists.flat()) if (!byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => b.at - a.at);
}
