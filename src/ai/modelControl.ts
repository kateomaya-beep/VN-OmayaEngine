import { create } from 'zustand';

// КОНТРОЛЬ МОДЕЛИ. Движок умеет сам подгонять запрос под модель: отказалась от
// префилла или температуры — он их убирает и запоминает. Это удобно, но решение
// принимал он один. Здесь последнее слово у игрока: для каждой модели (адрес +
// имя) можно сказать «всегда слать», «никогда» или оставить движку, а общий
// режим «ровно как настроено» запрещает менять настройки молча вовсе.

export type ParamKey = 'prefill' | 'sampling' | 'effort';
/** auto — решает движок; always — слать, даже если модель отказывала; never — не слать. */
export type ParamRule = 'always' | 'never' | 'text';
/** Где модель проходит чек-лист управляемого размышления. */
export type PlanRule = 'tags' | 'native';

export interface ModelRules {
  prefill?: ParamRule; // 'text' — не ходом ассистента, а просьбой в конце запроса
  sampling?: Exclude<ParamRule, 'text'>;
  effort?: Exclude<ParamRule, 'text'>;
  plan?: PlanRule;
}

const LS_KEY = 'nf_model_control';
interface Saved {
  strict: boolean;
  rules: Record<string, ModelRules>;
}

function pick<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  return allowed.includes(v as T) ? (v as T) : undefined;
}

function load(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    const rules: Record<string, ModelRules> = {};
    for (const [k, raw] of Object.entries(v?.rules && typeof v.rules === 'object' ? v.rules : {})) {
      const r = (raw ?? {}) as Record<string, unknown>;
      rules[k] = {
        prefill: pick(r.prefill, ['always', 'never', 'text'] as const),
        sampling: pick(r.sampling, ['always', 'never'] as const),
        effort: pick(r.effort, ['always', 'never'] as const),
        plan: pick(r.plan, ['tags', 'native'] as const),
      };
    }
    return { strict: v?.strict === true, rules };
  } catch {
    return { strict: false, rules: {} };
  }
}

interface ModelControlStore extends Saved {
  setStrict: (on: boolean) => void;
  setRule: (target: string, patch: ModelRules) => void;
}

export const useModelControl = create<ModelControlStore>((set, get) => {
  const save = () => {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({ strict: get().strict, rules: get().rules }));
    } catch {
      /* приватный режим — действует до перезагрузки */
    }
  };
  return {
    ...load(),
    setStrict: (strict) => {
      set({ strict });
      save();
    },
    setRule: (target, patch) => {
      set((s) => ({ rules: { ...s.rules, [target]: { ...s.rules[target], ...patch } } }));
      save();
    },
  };
});

export function ruleFor<K extends keyof ModelRules>(target: string, key: K): ModelRules[K] {
  return useModelControl.getState().rules[target]?.[key];
}
export function strictMode(): boolean {
  return useModelControl.getState().strict;
}
/** Можно ли движку самому менять этот параметр после отказа модели. */
export function mayAdapt(target: string, key: ParamKey): boolean {
  return !strictMode() && ruleFor(target, key) === undefined;
}
/** Не слать параметр: по правилу игрока, а без правила — по выученному движком. */
export function isBlocked(target: string, key: ParamKey, learned: boolean): boolean {
  const r = ruleFor(target, key);
  if (r) return r !== 'always';
  return learned && !strictMode();
}
