import { parsePresetJson, refreshBuiltins, type PromptPreset } from './promptPreset';
import { normalizeRegexRules, type RegexRule } from './regexRules';
import { ensureEngineBlocks } from './engineBlocks';
import { insertMissingByOrder } from './storyModules';
import { defaultOpenWorldPreset, isOpenWorldV1, isUntouchedV1, openWorldBlocks, OPEN_WORLD_OUTDATED, OPEN_WORLD_PRESET_NAME } from './openWorldPreset';

// АЛЬТЕРНАТИВНЫЕ ПРЕСЕТЫ (РП и новелла). Наш пресет остаётся стандартным; рядом можно держать
// чужие — импортированные из SillyTavern (например, Dr. D) — и переключаться между
// ними в панели. Такой пресет живёт целиком: свои блоки в своём порядке, свои
// регулярки (виджеты, чистка старых сообщений) и своя выборка (температура, top_p).
// Выбран — работает он; вернулись на стандартный — всё как было, ничего не
// перезаписано.

export interface AltPresetSampling {
  temperature?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  /** Потолок ответа. У таких пресетов своё размышление и виджеты — нашего расчёта по длине хода мало. */
  maxTokens?: number;
}

/** Откуда сделана копия: стандартный пресет (по профилю/режиму) или вид альтернативного. */
export type CopyBase = 'rp' | 'local' | 'deepseek' | 'vn' | 'omaya' | 'drd' | 'sillytavern';
const COPY_BASES: CopyBase[] = ['rp', 'local', 'deepseek', 'vn', 'omaya', 'drd', 'sillytavern'];

export interface AltRpPreset {
  id: string;
  name: string;
  /** Откуда взят: встроенная копия Dr. D, импорт файла или наш встроенный вариант (omaya). */
  source: 'drd' | 'sillytavern' | 'omaya';
  /** Режим, под который собран: в новелле в нём JSON-контракт и блоки спрайтов. */
  mode: 'rp' | 'vn';
  preset: PromptPreset;
  regexRules: RegexRule[];
  sampling: AltPresetSampling;
  /** Префилл ответа из пресета (assistant_prefill). */
  prefill?: string;
  /** Копия: от какого пресета сделана — для «↺» и «По умолчанию». */
  copyOf?: CopyBase;
  importedAt: number;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function normalizeAltPresets(raw: unknown): AltRpPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: AltRpPreset[] = [];
  for (const r of raw as any[]) {
    if (!r || typeof r.id !== 'string') continue;
    const preset = parsePresetJson(r.preset);
    if (!preset) continue;
    const s = r.sampling && typeof r.sampling === 'object' ? r.sampling : {};
    const mode = r.mode === 'vn' ? 'vn' : 'rp';
    const source = r.source === 'drd' ? 'drd' : r.source === 'omaya' ? 'omaya' : 'sillytavern';
    const copyOf: CopyBase | undefined = COPY_BASES.includes(r.copyOf) ? r.copyOf : undefined;
    const keptV1 = source === 'omaya' && !copyOf && isOpenWorldV1(preset) && !isUntouchedV1(preset) && r.name === OPEN_WORLD_PRESET_NAME;
    out.push({
      id: r.id,
      name: keptV1 ? `${OPEN_WORLD_PRESET_NAME}, прежний` : typeof r.name === 'string' && r.name.trim() ? r.name : preset.name,
      source,
      mode,
      // Наш встроенный вариант — пресет движка, не чужой: недостающие встроенные
      // блоки доезжают на штатные места. Чужим — блоки движка при каждой загрузке.
      // Копия стандартного пресета — тоже «наш» пресет, но блоки «Открытого мира»
      // ей подкладывать нельзя: она про другое.
      preset:
        source === 'omaya'
          ? (() => {
              const { foreign: _f, ...own } = preset;
              if (copyOf && copyOf !== 'omaya') return own;
              // Первая версия: нетронутая обновляется сама, с правками — остаётся
              // как есть (её блоки с новыми несовместимы), новую добавляют рядом.
              if (isOpenWorldV1(own)) return !copyOf && isUntouchedV1(own) ? { ...defaultOpenWorldPreset(), id: own.id, name: own.name } : own;
              const fresh = openWorldBlocks();
              return refreshBuiltins(insertMissingByOrder(own, fresh), fresh, OPEN_WORLD_OUTDATED);
            })()
          : ensureEngineBlocks({ ...preset, foreign: 'sillytavern' }, mode),
      regexRules: normalizeRegexRules(r.regexRules),
      sampling: {
        temperature: num(s.temperature),
        topP: num(s.topP),
        frequencyPenalty: num(s.frequencyPenalty),
        presencePenalty: num(s.presencePenalty),
        maxTokens: num(s.maxTokens),
      },
      ...(typeof r.prefill === 'string' && r.prefill.trim() ? { prefill: r.prefill } : {}),
      ...(copyOf ? { copyOf } : {}),
      importedAt: num(r.importedAt) ?? 0,
    });
  }
  return out;
}
