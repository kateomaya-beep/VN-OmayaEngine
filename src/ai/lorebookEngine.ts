import type { LorebookEntry } from '../shared/types';
import { memoryKeyHit } from './chapters';

// Какие записи лорбука сработали на свежем тексте: сперва постоянные, затем по
// приоритету (см. ТЗ §6.3). Ключи ищутся так же, как у меморибука, — с русскими
// окончаниями: раньше ключ «Академия» молчал на «в Академии». Ключ вида
// /шаблон/флаги — регулярное выражение, как в World Info Таверны.

function regexKey(key: string): RegExp | null | undefined {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(key);
  if (!m) return undefined;
  try {
    // g/y запоминают место прошлого совпадения — для проверки «есть ли» они вредны.
    return new RegExp(m[1], m[2].replace(/[gy]/g, ''));
  } catch {
    return null; // битый шаблон просто не срабатывает
  }
}

function keyHit(key: string, text: string): boolean {
  const re = regexKey(key);
  if (re !== undefined) return !!re && re.test(text);
  // Ключ без букв и цифр (эмодзи, «???») — простым поиском.
  if (!/[\p{L}\p{N}]/u.test(key)) return text.includes(key);
  return memoryKeyHit(key, text);
}

export function matchLorebook(entries: LorebookEntry[], recentText: string): LorebookEntry[] {
  const active = new Map<string, LorebookEntry>();

  for (const e of entries) {
    if (e.alwaysActive) {
      active.set(e.id, e);
      continue;
    }
    for (const key of e.keys) {
      const k = key.trim();
      if (!k) continue;
      if (keyHit(k, recentText)) {
        active.set(e.id, e);
        break;
      }
    }
  }

  return [...active.values()].sort((a, b) => {
    if (a.alwaysActive !== b.alwaysActive) return a.alwaysActive ? -1 : 1;
    return (b.priority || 0) - (a.priority || 0);
  });
}
