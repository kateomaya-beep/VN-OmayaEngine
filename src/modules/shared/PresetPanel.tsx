import { useRef, useState } from 'react';
import { useConnPanel } from './connPanelStore';
import { Modal, Field } from '../../shared/ui';
import {
  defaultPreset,
  defaultBlockContent,
  parsePresetJson,
  type PromptPreset,
  type PromptBlock,
} from '../../ai/promptPreset';
import { usePresetSettings, MODEL_PROFILES, activeAltPreset, presetSlotFor, writePresetSlot, type PresetSettings, type ModelProfile } from '../../ai/presetSettings';
import { copyPreset, importOwnPreset, presetTargets, sameBlockIn, transferBlock, type PresetTarget } from '../../ai/presetTransfer';
import type { CopyBase } from '../../ai/altPresets';
import { pushToast } from '../../shared/toast';
import { importSillyTavernPreset, isSillyTavernPreset, loadDrD } from '../../ai/stPresetImport';
import type { AltRpPreset } from '../../ai/altPresets';
import { engineBlockContent } from '../../ai/engineBlocks';
import { PLAN_BLOCK_KEY, planBlockOf } from '../../ai/presetLayout';
import { defaultOpenWorldPreset, isOpenWorldV1, openWorldBlockContent, OPEN_WORLD_PRESET_NAME } from '../../ai/openWorldPreset';
import { defaultRpPreset, defaultRpBlockContent } from '../../ai/rpPreset';
import { defaultLocalPreset, defaultLocalBlockContent } from '../../ai/localPreset';
import {
  defaultDeepseekPreset,
  defaultDeepseekBlockContent,
} from '../../ai/deepseekPreset';
import { composeThinkingPlan } from '../../ai/thinkingPlan';
import { PROMPT_PROCESSING_LABELS, type PromptProcessing } from '../../ai/promptPostProcess';
import { MACRO_HELP } from '../../ai/macros';
import { PresetOrder } from './PresetOrder';
import { RegexRulesEditor } from './RegexRulesEditor';
import { usePlayerStore } from '../player/playerStore';
import { useAppMode } from '../../app/appMode';
import { TokenCounter } from '../player/components/TokenCounter';
import { uid } from '../../shared/utils';
import { downloadBlob } from '../../storage/zip';
import { DEFAULT_TURN_LENGTH, TURN_LENGTH_BOUNDS, TURN_LENGTH_PRESETS, DEFAULT_BAN_WORDS, type NarrativeMode } from '../../shared/types';
import { ExactTokensNote, TokenBadge } from '../../shared/TokenBadge';
import { turnMaxTokens } from '../../ai/turnLimits';
import { effortSuppressed, forgetLearnedModelQuirks, lastSentEffort } from '../../ai/providers';
import { getConnection } from '../../ai/connection';

// Редактор пресета промпта (Batch 3 §8) — вынесен в отдельное окно верхней панели,
// отделён от настроек API. Каждый блок: порядок (drag&drop), роль system/user/assistant
// (как в Таверне), редактируемый заголовок и текст, вкл/выкл, сброс, добавление/удаление.
export function PresetPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  // Блок, для которого открыт выбор «в какой пресет перенести».
  const [shareFor, setShareFor] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // ГЛОБАЛЬНЫЙ пресет — один на все истории, доступен везде и всегда.
  const cfg = usePresetSettings((s) => s.settings);
  const patchStore = usePresetSettings((s) => s.patch);
  const setModelProfile = usePresetSettings((s) => s.setModelProfile);
  // Пресет ВСЕГДА показывается для текущего режима приложения — того самого, в
  // котором вы работаете. Раньше здесь была вкладка-переключатель, и она сбивала с
  // толку: можно было править пресет одного режима, играя в другом, и удивляться,
  // почему правки ни на что не влияют.
  const mode: NarrativeMode = useAppMode((s) => s.mode) ?? 'vn';
  if (!open) return null;

  const isRp = mode === 'rp';
  // Локальный режим подменяет пресет РП компактным — и панель должна править
  // ИМЕННО ЕГО. Иначе получилось бы худшее из возможного: пользователь правит
  // блоки, а в запрос уходят другие, и правки «не работают».
  const prof = cfg.modelProfile;
  const isLocal = prof === 'local' && isRp;
  const isDs = prof === 'deepseek' && isRp;
  // Альтернативный пресет (Dr. D, импорт из Таверны) — правится он, пока выбран.
  const alt = activeAltPreset(cfg, mode);
  const altKey = isRp ? 'activeRpPreset' : 'activeVnPreset';
  const preset = alt ? alt.preset : isLocal ? cfg.localPreset : isDs ? cfg.deepseekPreset : isRp ? cfg.rpPreset : cfg.preset;
  const saveAlt = (next: AltRpPreset) =>
    patchStore({ altRpPresets: cfg.altRpPresets.map((a) => (a.id === next.id ? next : a)) });
  const addAlt = (a: AltRpPreset) => patchStore({ altRpPresets: [...cfg.altRpPresets, a], [altKey]: a.id });

  const patch = (p: Partial<PresetSettings>) => patchStore(p);
  const savePreset = (next: PromptPreset) =>
    alt
      ? saveAlt({ ...alt, preset: next, name: next.name })
      : patchStore(
          isLocal ? { localPreset: next } : isDs ? { deepseekPreset: next } : isRp ? { rpPreset: next } : { preset: next }
        );
  const patchBlock = (id: string, p: Partial<PromptBlock>) =>
    savePreset({ ...preset, blocks: preset.blocks.map((b) => (b.id === id ? { ...b, ...p } : b)) });
  const removeBlock = (id: string) =>
    savePreset({ ...preset, blocks: preset.blocks.filter((b) => b.id !== id) });
  const addBlock = () =>
    savePreset({
      ...preset,
      blocks: [...preset.blocks, { id: uid('blk'), name: 'Новый блок', enabled: true, content: '', role: 'system' }],
    });
  // Откуда этот пресет: копия помнит оригинал, от него и «↺», и «По умолчанию».
  const base: CopyBase = alt ? alt.copyOf ?? alt.source : isLocal ? 'local' : isDs ? 'deepseek' : isRp ? 'rp' : 'vn';
  const baseBlockContent = (key: string): string | null =>
    base === 'rp'
      ? defaultRpBlockContent(key)
      : base === 'local'
        ? defaultLocalBlockContent(key)
        : base === 'deepseek'
          ? defaultDeepseekBlockContent(key)
          : base === 'vn'
            ? defaultBlockContent(key)
            : base === 'omaya'
              ? openWorldBlockContent(key)
              : engineBlockContent(isRp ? 'rp' : 'vn', key);
  const currentSlot = presetSlotFor(cfg, mode);
  const targets = presetTargets(cfg, mode, currentSlot);
  const shareBlock = (b: PromptBlock, t: PresetTarget) => {
    const twin = sameBlockIn(t.preset, b);
    const replace = twin
      ? confirm(
          `В «${t.label}» уже есть блок «${twin.name}».\n\nОК — заменить его этим (на его же месте).\nОтмена — добавить этот рядом копией.`
        )
      : false;
    const res = transferBlock(preset, b.id, t.preset, replace);
    writePresetSlot(t.slot, res.preset);
    setShareFor(null);
    pushToast(
      'success',
      res.how === 'replaced'
        ? `Блок «${b.name}» заменён в «${t.label}»`
        : `Блок «${b.name}» перенесён в «${t.label}»${res.how === 'copied' ? ' копией' : ''}`
    );
  };
  const copyCurrent = () => {
    const name = prompt('Название нового пресета', `${alt?.name ?? preset.name} (копия)`);
    if (!name?.trim()) return;
    addAlt(copyPreset({ alt, preset, base, mode }, name.trim()));
    pushToast('success', `Готово: «${name.trim()}» — копия, она уже выбрана. Оригинал не тронут.`);
  };
  const resetBlock = (b: PromptBlock) => {
    if (!b.builtinKey) return;
    const content = alt
      ? baseBlockContent(b.builtinKey)
      : isLocal
      ? defaultLocalBlockContent(b.builtinKey)
      : isDs
        ? defaultDeepseekBlockContent(b.builtinKey)
        : isRp
        ? defaultRpBlockContent(b.builtinKey)
        : defaultBlockContent(b.builtinKey);
    if (content !== null) patchBlock(b.id, { content, enabled: true });
  };
  const resetPreset = async () => {
    if (alt?.copyOf && alt.copyOf !== 'drd' && alt.copyOf !== 'omaya') {
      if (alt.copyOf === 'sillytavern') {
        alert('Копия импортированного пресета к исходному не возвращается — сделайте копию оригинала заново.');
        return;
      }
      if (!confirm(`Вернуть «${alt.name}» к стандартному пресету OmayaEngine? Правки блоков будут потеряны.`)) return;
      const fresh =
        alt.copyOf === 'local' ? defaultLocalPreset() : alt.copyOf === 'deepseek' ? defaultDeepseekPreset() : alt.copyOf === 'vn' ? defaultPreset() : defaultRpPreset();
      saveAlt({ ...alt, preset: { ...fresh, id: alt.preset.id, name: alt.name } });
      return;
    }
    if (alt) {
      if (alt.source === 'omaya') {
        if (!confirm(`Вернуть «${alt.name}» к исходному? Правки блоков будут потеряны.`)) return;
        saveAlt({ ...alt, preset: { ...defaultOpenWorldPreset(), id: alt.preset.id, ...(alt.copyOf ? { name: alt.preset.name } : {}) } });
        return;
      }
      if (alt.source !== 'drd') {
        alert('Импортированный пресет возвращается к исходному повторным импортом файла.');
        return;
      }
      if (!confirm(`Вернуть «${alt.name}» к исходному? Правки блоков и регулярок будут потеряны.`)) return;
      const fresh = await loadDrD(cfg.narrativeLanguage, isRp ? 'rp' : 'vn');
      saveAlt({ ...fresh, id: alt.id, ...(alt.copyOf ? { copyOf: alt.copyOf, name: alt.name, preset: { ...fresh.preset, name: alt.name } } : {}) });
      return;
    }
    if (confirm('Вернуть весь пресет к OmayaEngine по умолчанию? Правки блоков будут потеряны.'))
      savePreset(
        isLocal
          ? defaultLocalPreset()
          : isDs
            ? defaultDeepseekPreset()
            : isRp
              ? defaultRpPreset()
              : defaultPreset()
      );
  };
  const exportPreset = () =>
    downloadBlob(
      new Blob([JSON.stringify(preset, null, 2)], { type: 'application/json' }),
      `${preset.name || 'preset'}.json`
    );
  const importPresetFile = async (file: File) => {
    try {
      const json = JSON.parse(await file.text());
      // Пресет Таверны — не замена нашего, а ещё один пресет рядом, под текущий
      // режим: блоки движка (контракт, сводка, Game Master) встают в него сами.
      if (isSillyTavernPreset(json)) {
        addAlt(importSillyTavernPreset(json, { name: file.name.replace(/\.json$/i, ''), lang: cfg.narrativeLanguage, mode: isRp ? 'rp' : 'vn' }));
        return;
      }
      const parsed = parsePresetJson(json);
      if (!parsed) throw new Error('Невалидный файл пресета (нет массива blocks)');
      const fileMode = parsed.blocks.some((b) => b.builtinKey === 'json_contract') ? 'vn' : parsed.blocks.some((b) => b.builtinKey?.startsWith('rp_')) ? 'rp' : mode;
      if (fileMode !== mode) throw new Error(fileMode === 'rp' ? 'это пресет для РП — переключитесь на него и импортируйте там' : 'это пресет для новеллы — переключитесь на неё и импортируйте там');
      // Рядом, а не поверх открытого: прежний пресет терялся, а в импортированный
      // при следующей загрузке возвращались встроенные блоки, которых в файле нет.
      addAlt(importOwnPreset(parsed, mode));
      pushToast('success', `Пресет «${parsed.name}» добавлен и выбран. Прежний остался в списке.`);
    } catch (e) {
      alert('Не удалось импортировать пресет: ' + (e as Error).message);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Пресет промпта" wide>
      {/* У каждого режима свой набор блоков: половина блоков новеллы (JSON-контракт,
          эмоции, музыка) в текстовом РП только мешает, а запрет писать за игрока
          новелле, наоборот, противопоказан. Показываем пресет текущего режима. */}
      <div className="flex items-center gap-2 mb-3 flex-wrap">
        <span className="chip !px-3 !py-1 text-xs bg-accent2 text-white">
          {isRp ? '💬 Классический РП' : '🎭 Визуальная новелла'}
        </span>
        {prof !== 'universal' && (
          <span className="chip !px-3 !py-1 text-xs bg-emerald-500/20 border border-emerald-400/40 text-emerald-200">
            {isLocal ? '🖥 Локальная модель' : '🐋 DeepSeek'}
          </span>
        )}
        <span className="text-xs text-gray-500">
          У второго режима свой пресет — он откроется здесь же, когда вы переключите режим
          значком в верхней панели.
        </span>
      </div>

      {/* ПРОФИЛЬ МОДЕЛИ. Универсальный пресет — компромисс: модели ломаются
          по-разному, и лечится это тоже по-разному. */}
      <div className="card !bg-panel2 !p-3 mb-3">
        <label className="label">На какой модели играете</label>
        <select
          className="input !py-1"
          value={prof}
          onChange={(e) => setModelProfile(e.target.value as ModelProfile)}
        >
          {MODEL_PROFILES.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <p className="text-[11px] text-gray-500 mt-1.5">
          {MODEL_PROFILES.find((p) => p.id === prof)?.hint}
        </p>
        <p className="text-[11px] text-gray-500 mt-1">
          Профиль ПОДСТАВЛЯЕТ значения, а не запирает их: всё ниже остаётся вашим и правится как
          обычно. Возврат на «Универсальный» вернёт то, что было настроено до смены профиля.
        </p>

        {isDs && (
          <div className="mt-2.5 rounded-lg border border-emerald-400/25 bg-emerald-500/[0.07] px-3 py-2">
            <div className="text-[11px] font-semibold text-emerald-300 mb-1">Что подставлено под DeepSeek:</div>
            <ul className="text-[11px] text-gray-300 space-y-0.5">
              <li>
                • <b>родная думалка выключена</b> — и это главное: пока она включена, у DeepSeek V4
                температура и штрафы за повтор принимаются молча и не действуют вовсе
              </li>
              <li>• температура {cfg.temperature} — базовая рекомендация DeepSeek для V4 Pro</li>
              <li>
                • штрафы за повтор: частота {cfg.frequencyPenalty}, присутствие {cfg.presencePenalty}.
                Частота намеренно почти нулевая — на больших значениях модель к концу хода
                перестаёт ставить точки и запятые
              </li>
              <li>• разбор своего прошлого ответа в думалке: модель обязана назвать фразы, которые уже использовала, и запретить их себе</li>
              <li>• три блока в пресете: анти-эхо, анти-повторы, против шаблона сцены (правятся ниже)</li>
            </ul>
          </div>
        )}

        {isLocal && (
          <div className="mt-2.5 rounded-lg border border-emerald-400/25 bg-emerald-500/[0.07] px-3 py-2">
            <div className="text-[11px] font-semibold text-emerald-300 mb-1">Что подставлено:</div>
            <ul className="text-[11px] text-gray-300 space-y-0.5">
              <li>
                • <b>бюджет контекста {cfg.contextBudget}</b> — поставьте СТОЛЬКО ЖЕ, сколько выделили
                модели при загрузке (в LM Studio поле рядом с моделью). Угадать за вас нельзя.
              </li>
              <li>• ход {cfg.turnLength.min}–{cfg.turnLength.max} слов, после свёртки остаётся {cfg.liveWindow} обм.</li>
              <li>• без думалки, без префилла, без сводки состояния</li>
              <li>• компактный пресет: 4 блока вместо тринадцати</li>
            </ul>
          </div>
        )}
        {prof !== 'universal' && !isRp && (
          <p className="text-[11px] text-amber-300 mt-2">
            В новелле пресет НЕ подменяется: он держится на JSON-контракте, выкинуть его нельзя.
            Профиль здесь влияет только на параметры генерации.
          </p>
        )}
      </div>

      <AltPresetCard cfg={cfg} patch={patch} mode={isRp ? 'rp' : 'vn'} alt={alt} onAdd={addAlt} onImport={() => fileRef.current?.click()} />

      {/* БЛОКИ ПРЕСЕТА. Ради них панель и существует: имя пресета, экспорт/импорт,
          список блоков с галочкой, ролью, порядком и текстом. Однажды эта секция
          была снесена целиком — не намеренно, а правкой соседней карточки, которая
          захватила лишнего; хелперы (addBlock, reorder, resetBlock и прочие) остались
          на месте, поэтому ничего не сломалось и не заругалось, панель просто молча
          лишилась главного. Держим её сразу под выбором профиля: профиль решает,
          КАКОЙ пресет правится, и этот ответ должен быть на виду. */}
      <div className="flex items-center justify-between mb-2 flex-wrap gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <input
            className="input !py-1 text-sm max-w-xs"
            value={preset.name}
            onChange={(e) => savePreset({ ...preset, name: e.target.value })}
          />
          <TokenBadge
            className="nf-preset-total !text-xs text-gray-300"
            text={preset.blocks.filter((b) => b.enabled && !b.dynamic).map((b) => b.content)}
            title="Сколько весят включённые блоки с текстом. Блоки ↳ (мир, персонажи, память) наполняет движок — их вес в счётчике вверху игры."
          />
        </div>
        <div className="flex gap-2 flex-wrap">
          <button className="btn-ghost !px-3 !py-1 text-xs" onClick={addBlock}>
            + Блок
          </button>
          <button
            className="btn-ghost !px-3 !py-1 text-xs nf-copy-preset"
            onClick={copyCurrent}
            title="Новый пресет на основе этого — со всеми блоками, их порядком и ролями. Оригинал не меняется."
          >
            ⧉ Копия
          </button>
          <button className="btn-ghost !px-3 !py-1 text-xs" onClick={exportPreset}>
            Экспорт
          </button>
          <button className="btn-ghost !px-3 !py-1 text-xs" onClick={() => fileRef.current?.click()}>
            Импорт
          </button>
          <button className="btn-ghost !px-3 !py-1 text-xs" onClick={resetPreset}>
            По умолчанию
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) importPresetFile(f);
              e.target.value = '';
            }}
          />
        </div>
      </div>
      <PresetOrder
        preset={preset}
        cfg={cfg}
        mode={mode}
        alien={!!preset.foreign}
        patch={patch}
        onBlocks={(blocks) => savePreset({ ...preset, blocks })}
        blockExtras={(b) => (
          <>
            {b.flagged && (
              <p className="text-xs text-amber-400 mt-2">
                {isRp
                  ? '⚠ Этот блок кормит движок сводкой мира (часы, досье, память). Выключить можно — история продолжит идти, но Game Master перестанет обновляться сам.'
                  : '⚠ Этот блок обеспечивает работу движка (JSON-контракт). Менять можно, но при поломке формата парсер откатится на безопасный разбор.'}
              </p>
            )}

            <div className="flex gap-2 flex-wrap">
              {!b.dynamic && targets.length > 0 && (
                <button className="btn-ghost !px-3 !py-1 text-xs nf-share-block" onClick={() => setShareFor(shareFor === b.id ? null : b.id)}>
                  Перенести в другой пресет
                </button>
              )}
              {b.builtinKey && !b.dynamic && (
                <button className="btn-ghost !px-3 !py-1 text-xs" onClick={() => resetBlock(b)}>
                  Текст по умолчанию
                </button>
              )}
              {!b.builtinKey && !b.dynamic && (
                <button className="btn-danger !px-3 !py-1 text-xs" onClick={() => removeBlock(b.id)}>
                  Удалить блок
                </button>
              )}
            </div>
            {shareFor === b.id && (
              <div className="nf-share-menu mt-2 rounded-lg border border-white/10 bg-panel p-2">
                <div className="text-[11px] text-gray-400 mb-1.5">
                  Перенести «{b.name}» в пресет — встанет на то же место относительно постоянных блоков (движок, история,
                  встроенные модули), с ролью{b.injectDepth !== undefined ? ', глубиной' : ''} и вкл/выкл:
                </div>
                <div className="flex flex-col gap-1">
                  {targets.map((t) => (
                    <button
                      key={t.slot.kind === 'alt' ? t.slot.id : t.slot.kind}
                      className="btn-ghost !px-2.5 !py-1 text-xs text-left"
                      onClick={() => shareBlock(b, t)}
                    >
                      → {t.label}
                      {sameBlockIn(t.preset, b) ? <span className="text-amber-300/90"> · там уже есть такой</span> : null}
                    </button>
                  ))}
                </div>
              </div>
            )}

          </>
        )}
      />

      {/* Ответ модели: инфобокс и защита от письма за игрока. Обработка промпта и
          стриминг — в розетке («Подключение к ИИ» → Основное). */}
      <div className="card !bg-panel2 mt-4">
        <h4 className="font-semibold mb-1">Ответ модели</h4>

        {isRp && (
          <label className="flex items-start gap-2 mt-3 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={cfg.showStateInfobox}
              onChange={(e) => patch({ showStateInfobox: e.target.checked })}
            />
            <span>
              Показывать инфобокс состояния под ответом
              <span className="block text-[11px] text-gray-500">
                Часы, место, кто в сцене и что с ними — из служебной сводки, которую модель
                дописывает в конец ответа. Выключите блок «🗂 Служебная сводка состояния» выше —
                показывать станет нечего.
              </span>
            </span>
          </label>
        )}


        {isRp && (
          <label className="flex items-start gap-2 mt-3 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={cfg.impersonationGuard}
              onChange={(e) => patch({ impersonationGuard: e.target.checked })}
            />
            <span>
              Не давать модели писать за героя
              <span className="block text-[11px] text-gray-500">
                Срез хвоста ответа, если модель всё же начала говорить за него. Промпт один это не
                держит — блок «🚫 Не писать за игрока» и эта галочка работают вместе. Обрыв ответа
                на провайдере намеренно не используется — он необратим, если сработает по ложному
                поводу.
              </span>
            </span>
          </label>
        )}
      </div>

      <RegexRulesEditor rules={cfg.regexRules} onChange={(next) => patch({ regexRules: next })} />
      {alt && alt.source !== 'omaya' && (
        <RegexRulesEditor
          title={`Регулярки пресета «${alt.name}»`}
          hint="Пришли вместе с пресетом: виджеты (HUD, твиты, заметки) на свежих сообщениях и чистка их из старых, чтобы не ехали в контекст. Работают, пока выбран этот пресет, — после ваших правил."
          rules={alt.regexRules}
          onChange={(next) => saveAlt({ ...alt, regexRules: next })}
        />
      )}

      {/* Справка по макросам — рядом с блоками, где их и пишут */}
      <details className="card !bg-panel2 mt-4">
        <summary className="font-semibold cursor-pointer">Макросы</summary>
        <p className="text-xs text-gray-500 mt-2 mb-2">
          Работают в блоках пресета, в лорбуке, в описаниях мира и персонажей. Имена совпадают
          с Таверной там, где смысл тот же. Свои макросы задаются в проекте.
        </p>
        <div className="grid sm:grid-cols-2 gap-x-4 gap-y-1 text-xs">
          {MACRO_HELP.map((m) => (
            <div key={m.name} className="flex gap-2">
              <code className="text-accent2 whitespace-nowrap">{m.name}</code>
              <span className="text-gray-500">— {m.what}</span>
            </div>
          ))}
        </div>
      </details>

      {/* Параметры генерации */}
      <div className="card !bg-panel2 mt-4">
        <div className="flex items-center justify-between mb-3">
          <h4 className="font-semibold">Параметры хода</h4>
          <button className="btn-ghost !px-2 !py-0.5 text-[11px] nf-goto-conn" onClick={() => useConnPanel.getState().show('main')}>
            🔌 Модель и контекст — в розетке
          </button>
        </div>
        {alt && alt.source !== 'omaya' && (
          <p className="text-[11px] text-amber-300 mb-3">
            Пока выбран «{alt.name}», часть этих настроек за него решает сам пресет:{' '}
            {isRp ? 'длина хода — его тумблерами (у Dr. D — «size»), ' : ''}размышление — его собственное
            (наше управляемое выключено); температуру, top_p и штрафы тоже задаёт он (см. карточку пресета вверху).
          </p>
        )}
        <div className="grid sm:grid-cols-2 gap-3">
          <TurnLengthField cfg={cfg} patch={patch} />
          {/* Выборов в текстовом РП нет вовсе — настраивать их частоту незачем. */}
          {!isRp && <ChoiceFrequencyField cfg={cfg} patch={patch} />}
          <GuidedThinkingField cfg={cfg} patch={patch} isRp={isRp} preset={preset} onPreset={savePreset} />
          <Field label="Язык повествования (язык текста истории, не интерфейса)">
            <div className="flex gap-2">
              {(['ru', 'en'] as const).map((lg) => (
                <button
                  key={lg}
                  className={`chip !px-3 !py-1.5 ${cfg.narrativeLanguage === lg ? 'bg-accent2 text-white' : ''}`}
                  onClick={() => patch({ narrativeLanguage: lg })}
                >
                  {lg === 'ru' ? 'Русский' : 'English'}
                </button>
              ))}
            </div>
          </Field>
        </div>
      </div>

    </Modal>
  );
}

// Счётчик размера контекста (перенесён из плеера сюда). Считает по текущей игре,
// если она открыта; иначе — подсказка. Порог = бюджет контекста из пресета.

// ПАРАМЕТРЫ ЗАПРОСА К МОДЕЛИ — в розетке («Подключение к ИИ» → Основное), а не в
// пресете: это не содержание промпта, а то, как и сколько шлём модели. Хранятся
// там же, где раньше (настройки пресета), — переехало только место в интерфейсе.
export function GenerationSettings() {
  const cfg = usePresetSettings((s) => s.settings);
  const patch = (p: Partial<PresetSettings>) => usePresetSettings.getState().patch(p);
  const mode: NarrativeMode = useAppMode((s) => s.mode) ?? 'vn';
  const isRp = mode === 'rp';
  const alt = activeAltPreset(cfg, mode);
  return (
    <div className="space-y-4">
      <div className="card !bg-panel2">
        <div className="flex items-center justify-between mb-3 gap-2">
          <h4 className="font-semibold">Контекст и токены</h4>
          <ContextSizeBadge />
        </div>
        <div className="grid sm:grid-cols-2 gap-3">
          <Field label={`После свёртки оставлять: ${cfg.liveWindow} ${cfg.liveWindow === 1 ? 'обмен' : cfg.liveWindow < 5 ? 'обмена' : 'обменов'} (${cfg.liveWindow * 2} сообщ.)`}>
            <input
              type="range"
              min={1}
              max={30}
              step={1}
              className="w-full nf-live-window"
              value={cfg.liveWindow}
              onChange={(e) => patch({ liveWindow: Number(e.target.value) })}
            />
            <p className="text-[11px] text-gray-500 mt-1">
              Как это работает: история копится дословно, пока весь запрос (пресет, анкеты, лорбук, память и
              переписка) не подойдёт к бюджету контекста. Тогда после ответа в фоне пишется саммари: старое
              уходит в главу меморибука, а дословно остаются последние {cfg.liveWindow * 2} сообщ. — и история
              снова копится до потолка. Обмен — ваш ход и ответ модели. Меньше остаток — дольше до следующей
              свёртки и лучше работает кэш провайдера; больше — модели виднее ход сцены прямо перед свёрткой.
              Сколько осталось до свёртки — в счётчике токенов вверху игры.
            </p>
          </Field>
          <Field label={`Бюджет контекста: ${cfg.contextBudget} ток. (жёсткий потолок запроса)`}>
            <input
              type="range"
              min={4000}
              max={200000}
              step={2000}
              className="w-full"
              value={cfg.contextBudget}
              onChange={(e) => patch({ contextBudget: Number(e.target.value) })}
            />
            <p className="text-[11px] text-gray-500 mt-1">
              Он же задаёт, сколько истории живёт дословно: как только живая история перестаёт
              помещаться в свободное место бюджета, память сворачивается в главу меморибука — раньше,
              чем хоть один ход выпадет из контекста. «После свёртки оставлять» выше — сколько обменов
              остаётся сразу после свёртки; между свёртками их копится больше, насколько хватит бюджета.
            </p>
            <div className="flex gap-2 mt-2 flex-wrap">
              {BUDGET_PRESETS.map((b) => (
                <button
                  key={b.value}
                  className={`chip !px-3 !py-1.5 text-xs ${cfg.contextBudget === b.value ? 'bg-accent2 text-white' : ''}`}
                  onClick={() => patch({ contextBudget: b.value })}
                  title={b.hint}
                >
                  {b.name}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-gray-500 mt-2">
              {BUDGET_PRESETS.map((b) => `${b.name} (${b.value / 1000}k) — ${b.hint}`).join(' · ')}
            </p>
            <p className="text-[11px] text-gray-500 mt-1">
              <b>Почему первые ходов сорок игра отвечает быстрее.</b> Ничего не ломается: запрос
              растёт вместе с историей, пока не упрётся в этот потолок, и дальше держится ровно.
              Замер на типичном проекте: ход 5 — 18 тыс. токенов, ход 30 — 61 тыс., ход 45 — 80 тыс.,
              и с этого места до трёхсотого хода те же 79 тыс. Ждать приходится примерно во столько
              же раз дольше, во сколько вырос запрос. Хотите одинаковое время с самой первой сцены —
              ставьте бюджет ниже: он упрётся в потолок сразу.
            </p>
            <p className="text-[11px] text-gray-500 mt-1">
              Дефолт 80 000 — это запрос примерно на 45–80 тыс. токенов, то есть нужна модель со
              128k контекста (Gemini, Claude, GPT-4o и новее). Если провайдер отвечает «не
              помещается в контекст» — снизьте бюджет. Выше ~120 000 прибавка почти незаметна.
            </p>
            <ExactTokensNote />
            <p className="text-[11px] text-gray-500 mt-1">
              Состав запроса и счёт провайдера — по нажатию на счётчик вверху.
            </p>
          </Field>
          <MaxOutputField cfg={cfg} patch={patch} mode={mode} />
        </div>
      </div>
      <div className="card !bg-panel2">
        <h4 className="font-semibold mb-3">Размышление и выборка</h4>
        {alt && alt.source !== 'omaya' && (
          <p className="text-[11px] text-amber-300 mb-3 nf-alt-sampling">
            Сейчас выбран пресет «{alt.name}» — температуру, top_p и штрафы задаёт он (в его карточке во вкладке
            пресета). Значения ниже работают, когда выбран стандартный пресет.
          </p>
        )}
        <div className="grid sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <label className="label">Глубина размышления модели (reasoning)</label>
            {cfg.guidedThinking && (
              <p className="text-xs text-gray-400 mb-1 nf-effort-guided">
                «Управляемое размышление» (ниже) на эту ступень не влияет: уходит ровно то, что выбрано здесь.
              </p>
            )}
            <select
              className="input !py-1 nf-effort-select"
              value={cfg.reasoningEffort ?? ''}
              onChange={(e) =>
                patch({
                  reasoningEffort: (e.target.value || undefined) as PresetSettings['reasoningEffort'],
                  reasoningAuto: e.target.value ? undefined : true,
                })
              }
            >
              <option value="">Авто (как у провайдера)</option>
              <option value="none">Выкл — быстрее всего</option>
              <option value="low">Низкая — быстро</option>
              <option value="medium">Средняя</option>
              <option value="high">Высокая — вдумчиво, медленно</option>
              <option value="max">Максимальная — очень медленно</option>
            </select>
            <EffortStatus />
            <p className="text-xs text-gray-500 mt-1">
              Для «думающих» моделей (Gemini 3 и 4, o-серия): меньше — заметно быстрее ответ. Именно
              скрытое «размышление» даёт задержку в десятки секунд. «Авто» = как у провайдера (у
              thinking-моделей это медленно). Если провайдер не понимает параметр — оставьте «Авто».
            </p>
            <p className="text-xs text-amber-300/80 mt-1">
              У части моделей размышление не выключается совсем: <b>Gemini 3</b> (ступени низкая /
              средняя / высокая, по умолчанию средняя), <b>Gemini 4</b> — Argon и Carbon (низкая / средняя /
              высокая, по умолчанию средняя), Hydrogen и Neon (ещё и сверхвысокая xhigh, по умолчанию
              высокая): «Выкл» им уходит как самая низкая ступень low, «Максимальная» — как xhigh у
              Hydrogen и Neon и high у Argon и Carbon. GLM-5.x, Kimi, DeepSeek-R1 — низкая / высокая / максимальная. На «Выкл» движок сначала просит провайдера выключить думалку
              совсем (часть прокси и провайдеров, например Together, это умеют) и смотрит на ответ:
              выключилась — дальше ходы без неё; нет — шлёт самую низкую ДОПУСТИМУЮ ступень. Выученное
              запоминается, лишних запросов потом нет.
            </p>
            <p className="text-xs text-amber-300/80 mt-1">
              А вот «Авто» на такой модели означает НЕ «побыстрее», а её собственный дефолт: Gemini 3
              думает над каждым ходом на среднем уровне, GLM — на максимальном. Ответ идёт заметно
              дольше, и на экране при этом пусто: свои мысли эти шлюзы наружу не отдают. Если Gemini
              вдруг стала «вечной» — проверьте, что здесь не «Авто», и нажмите «Забыть выученное про
              модели» в «Подключении к ИИ».
            </p>
          </div>
          <Field label={`Температура: ${cfg.temperature.toFixed(2)}`}>
            <input
              type="range"
              min={0}
              max={1.5}
              step={0.05}
              className="w-full"
              value={cfg.temperature}
              onChange={(e) => patch({ temperature: Number(e.target.value) })}
            />
          </Field>

          {/* ШТРАФЫ ЗА ПОВТОР — рядом с температурой и на ЛЮБОМ профиле: заедание
              фраз бывает не только у DeepSeek, а лечится это одними и теми же
              ручками. «—» значит «не шлём вовсе»: у части шлюзов явный ноль и
              отсутствие параметра — не одно и то же. */}
          <PenaltyField
            label="Штраф за частоту"
            value={cfg.frequencyPenalty}
            onChange={(frequencyPenalty) => patch({ frequencyPenalty })}
            hint="Растёт с числом повторов токена. ОСТОРОЖНО: точки и запятые повторяются чаще всего, и на больших значениях к концу длинного хода модель перестаёт их ставить. Выше 0.3 не поднимайте без нужды."
          />
          <PenaltyField
            label="Штраф за присутствие"
            value={cfg.presencePenalty}
            onChange={(presencePenalty) => patch({ presencePenalty })}
            hint="Ровный штраф за уже использованное слово, без накопления. Против заезженных формулировок безопаснее предыдущего — знаки препинания от него не страдают."
          />
          <PenaltyField
            label="top_p (ядерная выборка)"
            value={cfg.topP}
            min={0}
            max={1}
            step={0.05}
            onChange={(topP) => patch({ topP })}
            hint="Крутить ВМЕСТЕ с температурой не стоит: оба режут один и тот же хвост распределения. Меняйте что-то одно."
          />
        </div>
      </div>
      <div className="card !bg-panel2">
        <h4 className="font-semibold mb-1">Обработка промпта</h4>
        <p className="text-xs text-gray-500 mb-2">
          Как собранный запрос приводится к форме, которую принимает ваш шлюз. Меняйте, только
          если провайдер отвечает ошибкой формата: почти всем подходит «Склейка ролей», а Claude
          и Gemini напрямую иногда требуют «Строгую».
        </p>
        <select
          className="input !py-1"
          value={cfg.promptProcessing}
          onChange={(e) => patch({ promptProcessing: e.target.value as PromptProcessing })}
        >
          {PROMPT_PROCESSING_LABELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <p className="text-[11px] text-gray-500 mt-1">
          {PROMPT_PROCESSING_LABELS.find((m) => m.id === cfg.promptProcessing)?.hint}
        </p>
        <p className="text-[11px] text-gray-500 mt-1">
          Для семейства GLM (z-ai) в РП обычно советуют «Полустрогую» — это то же, что
          «Semi-strict (alternating roles)» в Таверне: на ней китайские шлюзы стабильнее держат
          инструкции.
        </p>
        {isRp && (
          <label className="flex items-start gap-2 mt-3 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={cfg.streamingEnabled}
              onChange={(e) => patch({ streamingEnabled: e.target.checked })}
            />
            <span>
              Стриминг ответа
              <span className="block text-[11px] text-gray-500">
                Текст появляется по мере генерации, а не целиком в конце. Выключите, если конкретный
                шлюз на потоке ведёт себя хуже (чаще рвётся, режет ответ) — тогда ход придёт обычным
                запросом, как в новелле.
              </span>
            </span>
          </label>
        )}
      </div>
    </div>
  );
}

function ContextSizeBadge() {
  const project = usePlayerStore((s) => s.project);
  const state = usePlayerStore((s) => s.state);
  if (!project || !state) {
    return <span className="text-[11px] text-gray-500">размер контекста — виден в игре</span>;
  }
  return <TokenCounter project={project} state={state} />;
}

// Быстрые пресеты бюджета контекста. Числа не на глаз: замер на смоделированном
// проекте (60 персонажей в картотеке, событие на ход, переписка) на ходу 150.
// «Дословно» — сколько последних ходов уходит в запрос целиком; всё, что старше,
// живёт в журнале эпизодов и снапшоте.
const BUDGET_PRESETS = [
  { value: 40000, name: 'Быстро', hint: 'запрос вдвое меньше дефолта, дословно ~12 последних ходов' },
  { value: 60000, name: 'Поровну', hint: 'три четверти дефолта, дословно ~25 ходов' },
  { value: 80000, name: 'Глубоко', hint: 'дефолт, дословно ~37 ходов' },
];

// Управляемое размышление: заменяет медленную родную «думалку» модели коротким
// планом в <thinking> через префилл. Родной reasoning при этом форсится в none.
// Что ушло модели в последнем запросе — выбор глубины и то, что из него вышло.
const EFFORT_LABEL: Record<string, string> = { none: 'Выкл', low: 'Низкая', medium: 'Средняя', high: 'Высокая', max: 'Максимальная' };
function EffortStatus() {
  const [, bump] = useState(0);
  const last = lastSentEffort();
  const conn = getConnection();
  const suppressed = effortSuppressed(conn.baseUrl, conn.model);
  return (
    <div className="mt-1 text-xs space-y-1 nf-effort-status">
      {last && (
        <p className="text-gray-400">
          Последний запрос к «{last.model}»: выбрано «{last.requested ? EFFORT_LABEL[last.requested] ?? last.requested : 'Авто'}» → ушло{' '}
          <b className="text-gray-200">{last.sent ? `reasoning_effort: ${last.sent}` : 'без reasoning_effort (решает модель)'}</b>
          {last.requested && last.sent && last.requested !== last.sent && <span className="text-gray-500"> — ступень подогнана под модель</span>}
        </p>
      )}
      {suppressed && (
        <p className="text-amber-300 nf-effort-suppressed">
          Для «{conn.model}» движок однажды решил, что шлюз не понимает reasoning_effort, и больше его не шлёт —
          выбор выше сейчас не действует.{' '}
          <button
            className="underline"
            onClick={() => {
              forgetLearnedModelQuirks();
              bump((x) => x + 1);
            }}
          >
            Забыть выученное
          </button>
        </p>
      )}
    </div>
  );
}

function GuidedThinkingField({
  cfg,
  patch,
  isRp,
  preset,
  onPreset,
}: {
  onPreset: (p: PromptPreset) => void;
  cfg: PresetSettings;
  patch: (p: Partial<PresetSettings>) => void;
  isRp: boolean;
  /** Пресет текущего режима: из его включённых блоков собирается план. */
  preset: PromptPreset;
}) {
  const on = !!cfg.guidedThinking;
  // План по умолчанию собирается из тумблеров пресета (см. thinkingPlan.ts) — ровно
  // так же, как его соберёт promptBuilder. Пока поле не правили, он подстраивается
  // под каждый включённый или выключенный блок.
  const auto = composeThinkingPlan({
    mode: isRp ? 'rp' : 'vn',
    profile: cfg.modelProfile,
    blocks: preset.blocks,
    banWords: !!(cfg.banWords ?? DEFAULT_BAN_WORDS).trim(),
  });
  const custom = cfg.thinkingPlan !== undefined;
  const planBlock = planBlockOf(preset.blocks);
  if (planBlock)
    return (
      <div className="sm:col-span-2 rounded-lg border border-white/10 p-3">
        <p className="font-medium text-sm">План размышления: {planBlock.enabled ? 'включён' : 'выключен'}</p>
        <p className="text-xs text-gray-400 mt-1">В этом пресете он стоит блоком «{planBlock.name}», в разделе «После хода». Текст и галочка там.</p>
      </div>
    );
  return (
    <div className="sm:col-span-2 rounded-lg border border-white/10 p-3">
      <label className="flex items-center gap-2 cursor-pointer">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => patch({ guidedThinking: e.target.checked || undefined })}
        />
        <span className="font-medium text-sm">Управляемое размышление (разбор хода по шагам)</span>
      </label>
      <p className="text-xs text-gray-500 mt-1">
        Перед ответом модель проходит чек-лист в тегах <code>&lt;thinking&gt;</code> (через префилл),
        затем сразу пишет сцену. Глубину родного размышления (reasoning) это <b>не трогает</b> — она
        задаётся списком «Глубина размышления модели» выше, отдельно. У моделей, которые думают всегда
        (Gemini 3 и 4, GLM-5.x, Kimi, R1), тегов и префилла не будет: чек-лист уходит в их собственное
        размышление. Многословным GLM-5.x и Kimi — <b>короткая</b> версия плана с лимитом слов и запретом
        писать черновик сцены (полный они расписывали бы минутами); свой план, если вы его задали, уходит
        вместо короткого — с тем же лимитом.
      </p>
      {on && (
        <>
          <p className="text-xs mt-2 text-gray-300">
            {custom ? (
              <>✎ <b>Свой план</b> — уходит как написан и не подстраивается под тумблеры.</>
            ) : (
              <>⚙ <b>Собирается из тумблеров</b>: у каждого блока пресета свой шаг. Выключили
              «Конфликты» — пропал шаг про трения; включили жанр или автора — они появились в
              плане по имени. Начнёте править текст — он станет вашим.</>
            )}
          </p>
          <div className="flex justify-end mt-2">
            <TokenBadge text={cfg.thinkingPlan ?? auto} />
          </div>
          <textarea
            className="input h-40 text-sm font-mono"
            value={cfg.thinkingPlan ?? auto}
            onChange={(e) => patch({ thinkingPlan: e.target.value })}
          />
          <p className="text-xs text-gray-500 mt-1">
            Это не «план сцены», а <b>разбор по шагам</b>: половина пунктов — проверки против
            конкретных поломок (кто что может знать, эхо хода игрока, заеденные фразы, стоп-слова,
            формат). Правила в пресете модель читает и всё равно нарушает — изнутри генерации она
            этих промахов не видит. Помогает только заставить её выписать проверку явно: выписанное
            «Марк не знает про письмо» меняет ход, прочитанное «соблюдай гигиену» — нет.
          </p>
          <p className="text-xs text-gray-500 mt-1">
            Плата за это честная: каждая строка идёт в запрос и в ответ на <b>каждом</b> ходу.
            Если стало заметно медленно — режьте с конца списка, а не с начала: первые пункты
            (обстановка, кто что знает) окупаются, последние — страховка.
          </p>
          <p className="text-xs text-gray-500 mt-1">
            Что модель по нему надумала — видно в{' '}
            <b>логах</b> (значок на верхней панели), запись «План хода N»: нажмите на неё, чтобы
            развернуть. Так план можно править не вслепую.
          </p>
          <button
            className="btn-ghost !px-3 !py-1 text-xs mt-2"
            onClick={() => patch({ thinkingPlan: undefined })}
            disabled={!custom}
          >
            Вернуть план из тумблеров
          </button>
          <button
            className="btn-ghost !px-3 !py-1 text-xs mt-2 ml-2 nf-plan-to-block"
            onClick={() =>
              onPreset({
                ...preset,
                blocks: [...preset.blocks, { id: uid('blk'), name: '🧠 План размышления', enabled: true, content: cfg.thinkingPlan ?? auto, builtinKey: PLAN_BLOCK_KEY }],
              })
            }
          >
            Сохранить план блоком в этом пресете
          </button>
        </>
      )}
    </div>
  );
}

// Частота выборов: минимальный интервал в ходах между показами выбора. 0 (дефолт) =
// выборы КАЖДЫЙ ход — движок гарантирует их сам, даже если ИИ прислал пустой список.
// N > 0 — осознанное прореживание: лишние выборы движок глушит, значение уходит в промпт.
function ChoiceFrequencyField({
  cfg,
  patch,
}: {
  cfg: PresetSettings;
  patch: (p: Partial<PresetSettings>) => void;
}) {
  const gap = cfg.choiceMinGap ?? 0;
  const plural = (n: number) =>
    n % 10 === 1 && n % 100 !== 11 ? 'ход' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'хода' : 'ходов';
  const label = gap === 0 ? 'каждый ход (гарантировано)' : `не чаще раза в ${gap} ${plural(gap)}`;
  const set = (n: number) => {
    const v = Math.max(0, Math.min(20, Math.round(Number.isFinite(n) ? n : 0)));
    patch({ choiceMinGap: v || undefined });
  };
  return (
    <div className="sm:col-span-2">
      <label className="label">Частота выборов: {label}</label>
      <div className="flex items-center gap-2">
        <input
          type="range"
          min={0}
          max={10}
          step={1}
          className="flex-1"
          value={Math.min(gap, 10)}
          onChange={(e) => set(Number(e.target.value))}
        />
        <input
          type="number"
          min={0}
          max={20}
          className="input !py-1 w-20"
          value={gap}
          onChange={(e) => set(Number(e.target.value))}
        />
      </div>
      <p className="text-xs text-gray-500 mt-1">
        0 — каждый ход заканчивается выборами (если ИИ их не прислал, движок подставит
        нейтральные). N — не чаще одного раза в N ходов (лишние выборы движок убирает сам).
      </p>
    </div>
  );
}

// ПОТОЛОК ОТВЕТА (max_tokens): авто — по длине хода с запасом на размышление,
// или своё число. Видно, сколько уходит сейчас и откуда это число.
function MaxOutputField({
  cfg,
  patch,
  mode,
}: {
  cfg: PresetSettings;
  patch: (p: Partial<PresetSettings>) => void;
  mode: NarrativeMode;
}) {
  const m = turnMaxTokens(cfg, mode);
  const manual = !!cfg.maxOutputTokens;
  return (
    <div className="nf-max-output">
      <label className="label">
        Потолок ответа (max_tokens): {m.value.toLocaleString('ru')} ток.{' '}
        {m.source === 'auto' ? '— авто' : m.source === 'manual' ? '— свой' : `— задан пресетом «${m.altName}»`}
      </label>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          className={`chip !px-3 !py-1.5 text-xs ${!manual ? 'bg-accent2 text-white' : ''}`}
          onClick={() => patch({ maxOutputTokens: undefined })}
        >
          Авто ({m.auto.toLocaleString('ru')})
        </button>
        {[4000, 8000, 12000, 16000].map((n) => (
          <button
            key={n}
            className={`chip !px-3 !py-1.5 text-xs ${cfg.maxOutputTokens === n ? 'bg-accent2 text-white' : ''}`}
            onClick={() => patch({ maxOutputTokens: n })}
          >
            {n / 1000}k
          </button>
        ))}
        <input
          type="number"
          min={256}
          step={500}
          className="input !py-1 w-28"
          placeholder="своё"
          value={cfg.maxOutputTokens ?? ''}
          onChange={(e) => {
            const n = Math.round(Number(e.target.value));
            patch({ maxOutputTokens: Number.isFinite(n) && n >= 256 ? n : undefined });
          }}
        />
      </div>
      <p className="text-xs text-gray-500 mt-1">
        Сколько токенов модели можно потратить на ответ. В этот потолок входит не только текст хода, но и её
        размышление (у Gemini 3, GLM, Kimi его не выключить совсем), план размышления и служебная сводка. Авто
        считает: длина хода + сводка{cfg.guidedThinking ? ' + план размышления' : ''} + запас на родное размышление,
        если оно включено. Обрывается ответ на полуслове — поднимите потолок. Платите вы за реально написанные
        токены, а не за потолок.
        {m.source === 'alt' && ' Пока выбран альтернативный пресет, действует его собственный потолок.'}
      </p>
    </div>
  );
}

// Длина хода: диапазон в СЛОВАХ (min..max) — двумя ползунками и вводом чисел.
// Значение переопределяет числа в тексте блоков и уходит в промпт как авторитетное.
function TurnLengthField({
  cfg,
  patch,
}: {
  cfg: PresetSettings;
  patch: (p: Partial<PresetSettings>) => void;
}) {
  const tl = cfg.turnLength || DEFAULT_TURN_LENGTH;
  const B = TURN_LENGTH_BOUNDS;
  const clampW = (n: number) =>
    Math.min(Math.max(Math.round(Number.isFinite(n) ? n : 0), B.min), B.max);
  const setMin = (n: number) => patch({ turnLength: { min: Math.min(clampW(n), tl.max), max: tl.max } });
  const setMax = (n: number) => patch({ turnLength: { min: tl.min, max: Math.max(clampW(n), tl.min) } });
  return (
    <div className="sm:col-span-2">
      <label className="label">Длина хода (слов истории за ход): {tl.min}–{tl.max}</label>
      {/* Пресеты размера. Ползунки ниже никуда не делись — просто «сколько слов»
          проще выбрать примером, чем числом. */}
      <div className="flex gap-1.5 flex-wrap mb-2">
        {TURN_LENGTH_PRESETS.map((pr) => (
          <button
            key={pr.id}
            title={pr.hint}
            className={`chip !px-2.5 !py-1 text-xs ${
              tl.min === pr.min && tl.max === pr.max ? 'bg-accent2 text-white' : ''
            }`}
            onClick={() => patch({ turnLength: { min: pr.min, max: pr.max } })}
          >
            {pr.name}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2 mb-2">
        <input
          type="number"
          className="input !py-1 w-24"
          min={B.min}
          max={B.max}
          step={50}
          value={tl.min}
          onChange={(e) => setMin(Number(e.target.value))}
        />
        <span className="text-gray-500">—</span>
        <input
          type="number"
          className="input !py-1 w-24"
          min={B.min}
          max={B.max}
          step={50}
          value={tl.max}
          onChange={(e) => setMax(Number(e.target.value))}
        />
        <span className="text-xs text-gray-500">слов</span>
      </div>
      <div className="space-y-1">
        <input
          type="range"
          className="w-full"
          min={B.min}
          max={B.max}
          step={50}
          value={tl.min}
          onChange={(e) => setMin(Number(e.target.value))}
        />
        <input
          type="range"
          className="w-full"
          min={B.min}
          max={B.max}
          step={50}
          value={tl.max}
          onChange={(e) => setMax(Number(e.target.value))}
        />
      </div>
      <p className="text-xs text-gray-500 mt-1">
        Ориентир объёма истории за один ход — нижняя и верхняя граница. Меньше — быстрее ответ; больше —
        длиннее сцены между действиями.
      </p>
    </div>
  );
}


// Одно необязательное числовое поле параметров выборки. Ключевое отличие от
// обычного ползунка — состояние «не задано»: у части шлюзов явный ноль и
// отсутствие параметра ведут себя по-разному, и подменять одно другим нельзя.
function PenaltyField({
  label,
  value,
  onChange,
  hint,
  min = -2,
  max = 2,
  step = 0.1,
}: {
  label: string;
  value: number | undefined;
  onChange: (v: number | undefined) => void;
  hint: string;
  min?: number;
  max?: number;
  step?: number;
}) {
  const on = value !== undefined;
  return (
    <Field label={`${label}: ${on ? value.toFixed(2) : '— (не шлём)'}`}>
      <div className="flex items-center gap-2">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          className="flex-1"
          value={on ? value : 0}
          disabled={!on}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        <button
          className="btn-ghost !px-2 !py-0.5 text-[11px] shrink-0"
          onClick={() => onChange(on ? undefined : 0)}
          title={on ? 'Не слать этот параметр' : 'Задать значение'}
        >
          {on ? 'сбросить' : 'задать'}
        </button>
      </div>
      <p className="text-[11px] text-gray-500 mt-1">{hint}</p>
    </Field>
  );
}

// ВЫБОР ПРЕСЕТА РП. Наш стандартный остаётся по умолчанию; рядом — чужие пресеты
// (Dr. D, импорт из SillyTavern) со своими блоками, регулярками и выборкой.
function AltPresetCard({
  cfg,
  patch,
  mode,
  alt,
  onAdd,
  onImport,
}: {
  cfg: PresetSettings;
  patch: (p: Partial<PresetSettings>) => void;
  mode: 'rp' | 'vn';
  alt: AltRpPreset | null;
  onAdd: (a: AltRpPreset) => void;
  onImport: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const isRp = mode === 'rp';
  const key = isRp ? 'activeRpPreset' : 'activeVnPreset';
  const mine = cfg.altRpPresets.filter((a) => a.mode === mode);
  // Копии не в счёт: копия Dr. D или стандартного — не повод прятать кнопку оригинала.
  const hasDrd = mine.some((a) => a.source === 'drd' && !a.copyOf);
  const hasOw = mine.some((a) => a.source === 'omaya' && !a.copyOf && !isOpenWorldV1(a.preset));
  const addOpenWorld = () =>
    onAdd({
      id: `alt_${Date.now().toString(36)}`,
      name: OPEN_WORLD_PRESET_NAME,
      source: 'omaya',
      mode: 'rp',
      preset: defaultOpenWorldPreset(),
      regexRules: [],
      sampling: {},
      importedAt: Date.now(),
    });
  const profLabel = MODEL_PROFILES.find((p) => p.id === cfg.modelProfile)?.label;
  const addDrd = async () => {
    setBusy(true);
    try {
      onAdd(await loadDrD(cfg.narrativeLanguage, mode));
    } catch (e) {
      alert('Не удалось добавить Dr. D: ' + (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = () => {
    if (!alt || !confirm(`Удалить пресет «${alt.name}»? Его правки и регулярки пропадут; стандартный пресет не меняется.`)) return;
    patch({ altRpPresets: cfg.altRpPresets.filter((a) => a.id !== alt.id), [key]: '' });
  };
  const sm = alt?.sampling;
  return (
    <div className="card !bg-panel2 !p-3 mb-3">
      <label className="label">{isRp ? 'Пресет РП' : 'Пресет новеллы'}</label>
      <select className="input !py-1" value={alt?.id ?? ''} onChange={(e) => patch({ [key]: e.target.value })}>
        <option value="">
          OmayaEngine — стандартный{isRp && cfg.modelProfile !== 'universal' && profLabel ? ` (${profLabel})` : ''}
        </option>
        {mine.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
      <div className="flex gap-2 flex-wrap mt-2">
        {isRp && !hasOw && (
          <button className="btn-ghost !px-3 !py-1 text-xs" onClick={addOpenWorld} title="Открытый мир в реальной жизни, со своим планом размышления">
            + Открытый мир (реал-лайф)
          </button>
        )}
        {!hasDrd && (
          <button className="btn-ghost !px-3 !py-1 text-xs" disabled={busy} onClick={() => void addDrd()}>
            {busy ? 'Добавляю…' : '+ Dr. D v3.5'}
          </button>
        )}
        <button className="btn-ghost !px-3 !py-1 text-xs" onClick={onImport}>
          Импорт из SillyTavern (.json)
        </button>
        {alt && (
          <button className="btn-danger !px-3 !py-1 text-xs" onClick={remove}>
            Удалить «{alt.name}»
          </button>
        )}
      </div>
      <p className="text-[11px] text-gray-500 mt-1.5">
        Любой пресет SillyTavern (Chat Completion, .json) встаёт как есть: блоки, порядок, глубина
        вставки, макросы <code>{'{{setvar}}'}</code>/<code>{'{{getvar}}'}</code>, регулярки с виджетами, выборка.
        Блоки «⚙ Движок» и «↳» добавляются сами и всегда на своих местах:{' '}
        {isRp
          ? 'пометки хода, служебная сводка для Game Master (часы, досье, память), мир, персонажи, память.'
          : 'JSON-контракт ответа (последним перед историей), эмоции спрайтов, музыка, отношения, правила хода и выборов, ассеты, мир, персонажи, память и Game Master.'}{' '}
        Стандартный пресет не меняется: альтернативный работает, только пока выбран.
      </p>
      {alt?.copyOf && (
        <p className="text-[11px] text-emerald-300/90 mt-1">
          Копия (или свой файл) на основе{' '}
          {alt.copyOf === 'rp' || alt.copyOf === 'vn'
            ? 'стандартного пресета OmayaEngine'
            : alt.copyOf === 'local'
              ? 'стандартного пресета для своей модели'
              : alt.copyOf === 'deepseek'
                ? 'стандартного пресета для DeepSeek'
                : alt.copyOf === 'omaya'
                  ? 'пресета «Открытый мир»'
                  : alt.copyOf === 'drd'
                    ? 'Dr. D'
                    : 'импортированного пресета'}
          : правьте как угодно — оригинал не меняется. «Текст по умолчанию» у блока и «По умолчанию» внизу возвращают тексты оригинала.
        </p>
      )}
      {alt?.source === 'omaya' && (!alt.copyOf || alt.copyOf === 'omaya') && (
        <p className="text-[11px] text-emerald-300/90 mt-1">
          {isOpenWorldV1(alt.preset)
            ? 'Прежняя версия с вашими правками. Новую можно добавить кнопкой «+ Открытый мир»: эта останется в списке.'
            : 'Модель здесь бог симуляции, а ваши правила для неё запросы свыше. В своих блоках пишите SIMULATE: что должно быть в мире и AVOID: чего в нём нет. Шаги плана берутся из включённых блоков.'}
        </p>
      )}
      {alt && sm && alt.source !== 'omaya' && (
        <p className="text-[11px] text-emerald-300/90 mt-1">
          Выборка пресета: температура {sm.temperature ?? cfg.temperature}
          {sm.topP !== undefined ? `, top_p ${sm.topP}` : ''}
          {sm.frequencyPenalty !== undefined ? `, частота ${sm.frequencyPenalty}` : ''}
          {sm.presencePenalty !== undefined ? `, присутствие ${sm.presencePenalty}` : ''}
          {sm.maxTokens ? `, потолок ответа ${sm.maxTokens} ток.` : ''}
          {alt.prefill ? `, префилл «${alt.prefill.slice(0, 40)}${alt.prefill.length > 40 ? '…' : ''}»` : ''} — вместо ваших, пока выбран пресет.
        </p>
      )}
      {alt && !isRp && (
        <p className="text-[11px] text-gray-400 mt-1">
          В новелле ответ — JSON с битами, поэтому HUD, виджеты и прочий «вывод вне истории» из пресета не
          рисуются, а его правила прозы работают внутри реплик и повествования. Длину хода и частоту выборов
          по-прежнему задают настройки ниже — они часть контракта.
        </p>
      )}
      {alt?.source === 'drd' && isRp && (
        <p className="text-[11px] text-gray-400 mt-1">
          У Dr. D своё размышление (<code>{'<think>'}</code>, блок «cot.») и виджеты под ответом: часы-HUD,
          лента твитов, заметки, логи, таро, GliTch — каждый включается своим тумблером в блоках ниже. Язык
          {cfg.narrativeLanguage === 'ru' ? ' переключён на русский (⚖︎ rus., стоп-слова rus., русские виджеты)' : ' — английский'}.
        </p>
      )}
    </div>
  );
}
