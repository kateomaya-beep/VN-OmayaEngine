import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useProjectStore } from '../projectStore';
import type { MemoryState, Project, RuntimeState } from '../../../shared/types';
import type { ChapterScope } from '../../../ai/chapterJobs';
import { Markdown } from '../../../shared/markdown';
import { runCompletion } from '../../../ai/providers';
import { NARRATIVE_DIRECTIVE } from '../../../ai/assistantDirective';
import { activePlaythrough } from '../../../storage/playthroughs';
import { normalizeRuntimeState } from '../../../shared/factory';
import { applyAssistantPresetOps, hasPresetOps } from '../../../ai/assistantPreset';
import { getPresetSettings, presetSlotFor, readPresetSlot, writePresetSlot } from '../../../ai/presetSettings';
import { normalizeNarrativeMode } from '../../../shared/types';
import { presetPassThrough, withPresetTail } from '../../../ai/presetPassThrough';
import { assistantConnection, useAssistantConnection } from '../../../ai/assistantConnection';
import { ASSISTANT_MAX_TOKENS, usePresetSettings, type UserProfile } from '../../../ai/presetSettings';
import { pushToast } from '../../../shared/toast';
import { logEvent } from '../../../shared/logStore';
import { MessageMenu, type MessageMenuItem } from '../../../shared/MessageMenu';
import { copyToClipboard } from '../../../shared/utils';
import {
  applyAssistantMemoryOps,
  hasMemoryOps,
  isMemoryChange,
  revertMemoryChanges,
  applyAssistantOps,
  buildAssistantSystem,
  parseAssistantReply,
  revertAssistantChanges,
  streamingAssistantText,
  stripApplyBlock,
  DEFAULT_ASSISTANT_PERSONA,
  type AssistantMessage,
} from '../../../ai/assistant';
import { TokenBadge } from '../../../shared/TokenBadge';

// ЧАТ С АССИСТЕНТОМ-СОАВТОРОМ.
//
// Он видит проект целиком (см. projectDigest) и умеет его править — но каждая
// правка показана строкой «что изменилось» и снабжена откатом. Это не украшение:
// помощник, который молча переписывает то, что вы писали руками, хуже, чем никакой.
//
// Личность ассистента — глобальная настройка (это ваш помощник, а не свойство
// проекта), переписка — проектная (разговор про ЭТОТ сеттинг вне его бессмыслен).

// Быстрые кнопки ИЗ ИГРЫ — про то, чего в конструкторе ещё нет: историю, которая
// уже случилась. Первая закрывает тот самый случай, ради которого ассистенту и
// отдали контекст: в партии появился человек, а карточки на него нет.
const QUICK_IN_GAME: { label: string; text: string }[] = [
  {
    label: 'Завести новых',
    text: 'Посмотри досье движка: кто уже появился в истории, но карточки в проекте не имеет? Перечисли их, а потом заведи карточки по тому, что о них уже написано — имена в точности как в досье. Если кто-то из них проходной и карточка ему не нужна, так и скажи.',
  },
  {
    label: 'Что помнит история',
    text: 'Коротко: где мы сейчас, что было ключевого и какие линии открыты. Только по слепку прохождения, без пересказа последних ходов.',
  },
  {
    label: 'Противоречия',
    text: 'Сверь карточки персонажей в проекте с досье движка и последними ходами. Где история уже разошлась с карточкой (характер, речь, отношения)? Назови расхождения; правь только то, что я подтвержу.',
  },
  {
    label: 'Заполнить меморибук',
    text: 'Посмотри меморибук. Если в нём нет глав за какие-то периоды истории (или он пуст), заполни его: запусти сборку глав для всего, что ещё не описано. Если всё уже покрыто — так и скажи и назови, каких важных фактов (родство, клятвы, тайны) не хватает постоянными записями.',
  },
  {
    label: 'Дописать лор',
    text: 'В истории уже упоминались места, организации или обычаи, которых нет в лорбуке. Найди их по слепку прохождения и предложи записи.',
  },
];

const QUICK: { label: string; text: string }[] = [
  { label: 'Персонаж', text: 'Придумай нового персонажа, который органично вписывается в этот мир, и заведи его в проекте. Спроси, если нужна роль.' },
  { label: 'Дожать карточку', text: 'Посмотри карточки персонажей и скажи, где характер заявлен, но не слышен в манере речи. Предложи правки.' },
  { label: 'Лорбук', text: 'Предложи 3–5 записей лорбука по этому миру: места, обычаи, организации. Ключи подбери так, чтобы они реально встречались в тексте.' },
  { label: 'Мир', text: 'Прочитай описание мира и скажи, чего в нём не хватает, чтобы модель не импровизировала лишнего. Не переписывай без просьбы.' },
  { label: 'Стартовая сцена', text: 'Предложи стартовую сцену: где герой, что только что произошло, с чего начинается первый ход.' },
];

// Компонент используется и в конструкторе (без пропсов — берёт проект из
// projectStore), и в плеере во время игры (Task 15): там своё хранилище
// (playerStore), поэтому проект и мутатор можно передать явно.
export function AssistantChat(props?: {
  project?: Project | null;
  update?: (mutator: (p: Project) => void) => void;
  /** Состояние текущего прохождения — только из плеера. В конструкторе его нет,
   * и ассистент работает как раньше, по одному проекту. */
  state?: RuntimeState | null;
  /** Память прохождения — только из плеера: меморибук, эволюция и сборка глав. */
  memory?: {
    patch: (mutator: (m: MemoryState) => void) => void;
    startJob: (scope: ChapterScope, jobId: string) => void;
    dropJob?: (jobId: string) => void;
  };
}) {
  const store = useProjectStore();
  const project = props?.project !== undefined ? props.project : store.project;
  const update = props?.update ?? store.update;
  // Из игры приходит живое состояние. В конструкторе его нет — тогда подтягиваем
  // последнее прохождение проекта (то, что открывает «Продолжить»), только для
  // чтения: иначе на просьбу «сделай анкету по истории» ассистент не знал ничего.
  const [savedState, setSavedState] = useState<RuntimeState | null>(null);
  const projectId = project?.id;
  useEffect(() => {
    if (props?.state || !projectId) return;
    let alive = true;
    void (async () => {
      try {
        const info = await activePlaythrough(projectId);
        const save = info?.autosave || info?.checkpoints[info.checkpoints.length - 1];
        const proj = project;
        if (alive && save?.state && proj) setSavedState(normalizeRuntimeState(save.state, proj));
      } catch {
        /* нет прохождений — работаем по проекту */
      }
    })();
    return () => {
      alive = false;
    };
  }, [projectId, !!props?.state]);
  const state = props?.state ?? savedState;
  const stateReadOnly = !props?.state && !!savedState;
  const memoryApi = props?.memory;
  const cfg = usePresetSettings((s) => s.settings);
  const patchCfg = usePresetSettings((s) => s.patch);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState('');
  const [personaOpen, setPersonaOpen] = useState(false);
  const [instrOpen, setInstrOpen] = useState(false);
  const asstConn = useAssistantConnection();
  const [editing, setEditing] = useState<number | null>(null);
  const [editText, setEditText] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const chat = (project?.assistantChat as AssistantMessage[] | undefined) ?? [];
  // Режим проекта решает, чей пресет ассистент видит и правит.
  const projectMode = normalizeNarrativeMode(project?.mode);
  const presetCtx = () => {
    const ps = getPresetSettings();
    const slot = presetSlotFor(ps, projectMode);
    const preset = readPresetSlot(ps, slot);
    if (!preset) return null;
    const label =
      slot.kind === 'alt'
        ? `alternative preset, ${projectMode === 'rp' ? 'roleplay' : 'visual novel'} mode`
        : slot.kind === 'vn'
          ? 'visual novel mode'
          : slot.kind === 'rp'
            ? 'roleplay mode'
            : `roleplay mode, ${slot.kind} model profile`;
    return { preset, label };
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.length, stream, busy]);

  // Правка закрывается сама, если сообщение исчезло (удаление, перегенерация,
  // очистка переписки) — иначе открытая форма правила бы чужой текст под тем же
  // индексом.
  useEffect(() => {
    if (editing !== null && editing >= chat.length) setEditing(null);
  }, [chat.length, editing]);

  if (!project) return null;

  const setChat = (next: AssistantMessage[]) =>
    update((p) => {
      p.assistantChat = next;
    });

  // Общий вызов модели: принимает переписку, ЗАКАНЧИВАЮЩУЮСЯ вопросом игрока, и
  // дописывает в неё ответ ассистента. Отдельная функция — чтобы обычная отправка
  // и перегенерация (тот же запрос, без нового сообщения игрока) не расходились.
  async function ask(history: AssistantMessage[]) {
    if (!project) return;
    setBusy(true);
    setStream('');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      // Служебный блок правок в контекст не пересылаем: применённые изменения уже
      // видны в слепке проекта, а второй копией они только путают.
      const ctxPreset = presetCtx();
      // Блоки пресета — те же правила, что у рассказчика (галочка ниже, вкл по умолчанию).
      const pass = cfg.assistantSendPreset ? presetPassThrough(project, state, ctxPreset?.preset ?? null) : null;
      const messages = withPresetTail(
        history.map((m) => ({
          role: m.role,
          content: m.role === 'assistant' ? stripApplyBlock(m.content) : m.content,
        })),
        pass?.tail || ''
      );
      let acc = '';
      const raw = await runCompletion({
        purpose: 'Ассистент',
        system: buildAssistantSystem(project, cfg.assistantPersona, state, cfg.userProfile, cfg.assistantInstructions, stateReadOnly, ctxPreset, pass),
        messages,
        temperature: Math.min(cfg.temperature, 1),
        maxTokens: cfg.assistantMaxTokens,
        // Та же глубина размышления, что выбрана в пресете. Без неё думающая модель
        // берёт свою, глубокую, и тратит на неё весь потолок.
        reasoningEffort: cfg.reasoningEffort,
        // Своё подключение ассистента (🔌 → «Ассистент»), если включено; иначе основное.
        connection: assistantConnection() ?? undefined,
        signal: controller.signal,
        onDelta: (chunk) => {
          acc += chunk;
          setStream(streamingAssistantText(acc));
        },
      });

      const parsed = parseAssistantReply(raw);
      let changes: ReturnType<typeof applyAssistantOps> = [];
      if (parsed.ops.length) {
        update((p) => {
          changes = applyAssistantOps(p, parsed.ops);
        });
        // Память прохождения (меморибук, эволюция, сборка глав) — только из игры.
        if (memoryApi && state && hasMemoryOps(parsed.ops)) {
          let mem: ReturnType<typeof applyAssistantMemoryOps> = { changes: [], jobs: [] };
          memoryApi.patch((m) => {
            mem = applyAssistantMemoryOps(m, parsed.ops, state.turnCount);
          });
          changes = [...changes, ...mem.changes];
          for (const j of mem.jobs) memoryApi.startJob(j.scope, j.jobId);
        } else if (hasMemoryOps(parsed.ops)) {
          logEvent('warn', 'prompt', 'Ассистент прислал правки памяти вне игры — пропущены (меморибук есть только у прохождения)');
        }
        // Пресет промпта — глобальный, не часть проекта: пишем в ячейку того
        // пресета, что реально уходит в запрос режима этого проекта.
        if (hasPresetOps(parsed.ops)) {
          const ps = getPresetSettings();
          const slot = presetSlotFor(ps, projectMode);
          const before = readPresetSlot(ps, slot);
          if (before) {
            const res = applyAssistantPresetOps(before, parsed.ops);
            if (res.labels.length) {
              writePresetSlot(slot, res.preset);
              changes = [
                ...changes,
                ...res.labels.map((label, i) => ({
                  label,
                  revert: i === 0 ? { kind: 'restorePreset' as const, slot, before } : { kind: 'presetNote' as const },
                })),
              ];
            }
          }
        }
        if (changes.length) logEvent('info', 'prompt', `Ассистент внёс правок: ${changes.length}`);
      }
      setChat([
        ...history,
        { role: 'assistant', content: raw, changes: changes.length ? changes : undefined },
      ]);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') {
        // Отмена — не ошибка: вопрос остаётся в переписке, ответа просто нет.
        logEvent('info', 'prompt', 'Ответ ассистента отменён');
      } else {
        pushToast('error', 'Ассистент не ответил: ' + (e as Error).message);
        logEvent('error', 'prompt', 'Ассистент: ' + (e as Error).message);
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
      setStream('');
    }
  }

  // Откат правок одного ответа: проектные — в проекте, памяти — в прохождении.
  function revertChanges(changes: NonNullable<AssistantMessage['changes']>) {
    for (const c of changes) if (c.revert.kind === 'restorePreset') writePresetSlot(c.revert.slot, c.revert.before);
    const mem = changes.filter(isMemoryChange);
    if (mem.length && memoryApi) {
      for (const c of mem) if (c.revert.kind === 'dropJob') memoryApi.dropJob?.(c.revert.jobId);
      memoryApi.patch((m) => revertMemoryChanges(m, mem));
    }
  }

  async function send(text: string) {
    const body = text.trim();
    if (!body || busy || !project) return;
    const history: AssistantMessage[] = [...chat, { role: 'user', content: body }];
    setChat(history);
    setDraft('');
    await ask(history);
  }

  // Перегенерация — только для последнего ответа ассистента: откатить правки,
  // применённые прежним ответом (иначе они осядут в проекте без сообщения, к
  // которому привязана кнопка отмены), убрать его из переписки и спросить заново.
  async function regenerate(index: number) {
    const msg = chat[index];
    if (busy || !project || msg?.role !== 'assistant' || index !== chat.length - 1) return;
    if (msg.changes?.length && !msg.reverted) {
      update((p) => revertAssistantChanges(p, msg.changes!));
      revertChanges(msg.changes);
    }
    const history = chat.slice(0, index);
    setChat(history);
    await ask(history);
  }

  // Ответа нет (ошибка, «Стоп», перезагрузка): последним осталось сообщение игрока.
  // Спрашиваем заново по той же переписке, без дубля; правка текста уже в ней.
  const canRetry = !busy && chat[chat.length - 1]?.role === 'user';
  function retry() {
    if (canRetry && editing === null) void ask(chat);
  }

  function deleteMessage(index: number) {
    const msg = chat[index];
    if (!msg) return;
    if (!confirm('Удалить это сообщение из переписки?')) return;
    if (msg.changes?.length && !msg.reverted) {
      update((p) => revertAssistantChanges(p, msg.changes!));
      revertChanges(msg.changes);
    }
    setChat(chat.filter((_, i) => i !== index));
    if (editing === index) setEditing(null);
  }

  function startEdit(index: number) {
    setEditing(index);
    setEditText(chat[index]?.content ?? '');
  }

  function commitEdit() {
    if (editing === null) return;
    setChat(chat.map((m, i) => (i === editing ? { ...m, content: editText } : m)));
    setEditing(null);
  }

  function undo(index: number) {
    const msg = chat[index];
    if (!msg?.changes?.length || msg.reverted) return;
    update((p) => {
      revertAssistantChanges(p, msg.changes!);
      const next = [...((p.assistantChat as AssistantMessage[]) ?? [])];
      next[index] = { ...next[index], reverted: true };
      p.assistantChat = next;
    });
    revertChanges(msg.changes);
    pushToast('success', 'Правки отменены — всё вернулось к тому, что было.');
  }

  return (
    <div className="grid lg:grid-cols-[1fr_280px] gap-4">
      <div className="card flex flex-col" style={{ minHeight: '60vh' }}>
        <div ref={scrollRef} className="flex-1 overflow-y-auto space-y-3 pr-1" style={{ maxHeight: '60vh' }}>
          {chat.length === 0 && !busy && (
            <div className="text-sm text-gray-500 py-8 text-center">
              Спросите совета или попросите что-нибудь завести — персонажа, запись лорбука, стартовую
              сцену. Ассистент видит весь проект и меняет его только явно, показывая, что именно
              изменил.
            </div>
          )}

          {chat.map((m, i) => {
            const displayText = m.role === 'assistant' ? stripApplyBlock(m.content) : m.content;
            const menuItems: MessageMenuItem[] = [
              { label: 'Редактировать', icon: '✎', onClick: () => startEdit(i) },
              { label: 'Копировать', icon: '⧉', onClick: () => copyToClipboard(displayText) },
            ];
            if (m.role === 'assistant' && i === chat.length - 1) {
              menuItems.push({ label: 'Перегенерировать', icon: '↻', onClick: () => void regenerate(i) });
            }
            if (canRetry && i === chat.length - 1) {
              menuItems.push({ label: 'Повторить', icon: '↻', onClick: retry });
            }
            menuItems.push({ label: 'Удалить', icon: '✕', onClick: () => deleteMessage(i), danger: true });
            return (
            <div
              key={i}
              className={`group relative rounded-xl px-3.5 py-2.5 border ${
                m.role === 'user'
                  ? 'bg-accent2/10 border-accent2/25'
                  : 'bg-panel2 border-white/10'
              }`}
            >
              <div className="flex items-center justify-between mb-1">
                <div className="text-[11px] font-semibold tracking-wide text-gray-400">
                  {m.role === 'user' ? 'Вы' : 'Ассистент'}
                </div>
                {editing !== i && (
                  <div className="hover-only opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                    <MessageMenu items={menuItems} disabled={busy} />
                  </div>
                )}
              </div>
              {editing === i ? (
                <div>
                  <textarea
                    className="input w-full h-32 text-sm font-mono"
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                  />
                  <div className="flex gap-2 justify-end mt-2">
                    <button className="btn-ghost !py-1 !px-3 text-xs" onClick={() => setEditing(null)}>
                      Отмена
                    </button>
                    <button className="btn-primary !py-1 !px-3 text-xs" onClick={commitEdit}>
                      Сохранить
                    </button>
                  </div>
                </div>
              ) : (
              <Markdown
                text={displayText}
                className="block text-sm leading-relaxed whitespace-pre-wrap"
              />
              )}
              {!!m.changes?.length && (
                <div
                  className={`mt-2.5 rounded-lg border p-2.5 ${
                    m.reverted
                      ? 'border-white/10 bg-black/20 opacity-60'
                      : 'border-emerald-400/30 bg-emerald-500/10'
                  }`}
                >
                  <div className="text-[11px] font-semibold mb-1 text-emerald-300">
                    {m.reverted ? 'Правки отменены' : `Изменено в проекте (${m.changes.length})`}
                  </div>
                  <ul className="text-xs space-y-0.5 text-gray-300">
                    {m.changes.map((c, j) => (
                      <li key={j}>• {c.label}</li>
                    ))}
                  </ul>
                  {!m.reverted && (
                    <button className="btn-ghost !py-1 !px-2.5 text-xs mt-2" onClick={() => undo(i)}>
                      ↩ Отменить эти правки
                    </button>
                  )}
                </div>
              )}
            </div>
            );
          })}

          {canRetry && editing === null && (
            <div className="flex items-center gap-2 flex-wrap text-xs text-gray-400 nf-asst-retry">
              <button className="btn-ghost !py-1.5 !px-3 text-xs" onClick={retry}>
                ↻ Повторить
              </button>
              Ответа нет. Сообщение можно сначала поправить: ⋯ → «Редактировать».
            </div>
          )}

          {busy && (
            <div className="rounded-xl px-3.5 py-2.5 border bg-panel2 border-white/10">
              <div className="text-[11px] font-semibold tracking-wide mb-1 text-gray-400">Ассистент</div>
              {stream ? (
                <Markdown text={stream} className="block text-sm leading-relaxed whitespace-pre-wrap" />
              ) : (
                <div className="text-sm text-gray-500">думает…</div>
              )}
            </div>
          )}
        </div>

        <div className="pt-3 mt-3 border-t border-white/10">
          <div className="flex gap-1.5 flex-wrap mb-2">
            {(state ? [...QUICK_IN_GAME, ...QUICK] : QUICK).map((q) => (
              <button
                key={q.label}
                className="chip !px-2.5 !py-1 text-xs"
                disabled={busy}
                title={q.text}
                onClick={() => send(q.text)}
              >
                {q.label}
              </button>
            ))}
          </div>
          <div className="flex gap-2 items-end">
            <textarea
              className="input flex-1 h-20 text-sm"
              placeholder="Что обсудим? (Enter — отправить, Shift+Enter — перенос строки)"
              value={draft}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send(draft);
                }
              }}
            />
            {busy ? (
              <button className="btn-ghost !py-2" onClick={() => abortRef.current?.abort()}>
                ✕ Стоп
              </button>
            ) : (
              <button className="btn-primary !py-2" onClick={() => void send(draft)}>
                Отправить
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="space-y-3">
        <UserProfileCard />

        <div className="card">
          <button
            className="w-full text-left font-semibold text-sm flex items-center justify-between"
            onClick={() => setPersonaOpen((v) => !v)}
          >
            <span>Личность ассистента</span>
            <span className="text-gray-500">{personaOpen ? '▲' : '▼'}</span>
          </button>
          <p className="text-xs text-gray-500 mt-1">
            Общая для всех проектов — это ваш помощник, а не свойство сеттинга.
          </p>
          {personaOpen && (
            <>
              <div className="flex justify-end mt-2">
                <TokenBadge text={cfg.assistantPersona || DEFAULT_ASSISTANT_PERSONA} />
              </div>
              <textarea
                className="input h-44 text-sm"
                placeholder={DEFAULT_ASSISTANT_PERSONA}
                value={cfg.assistantPersona}
                onChange={(e) => patchCfg({ assistantPersona: e.target.value })}
              />
              <div className="flex gap-2 mt-2">
                <button
                  className="btn-ghost !py-1 !px-2.5 text-xs"
                  onClick={() => patchCfg({ assistantPersona: DEFAULT_ASSISTANT_PERSONA })}
                >
                  Вписать дефолтную
                </button>
                {!!cfg.assistantPersona && (
                  <button className="btn-ghost !py-1 !px-2.5 text-xs" onClick={() => patchCfg({ assistantPersona: '' })}>
                    Очистить
                  </button>
                )}
              </div>
              <p className="text-[11px] text-gray-500 mt-2">
                Пусто — работает дефолтная: спокойный редактор без воды. Правила про то, КАК он
                правит проект, добавляются поверх и не отключаются.
              </p>
            </>
          )}
        </div>

        {/* ПОСТОЯННЫЕ ИНСТРУКЦИИ — правила работы ассистента, которые действуют в
            каждом ответе. По умолчанию — директива о персонажах, лоре и сюжете. */}
        <div className="card">
          <button
            className="w-full text-left font-semibold text-sm flex items-center justify-between"
            onClick={() => setInstrOpen((v) => !v)}
          >
            <span>Постоянные инструкции</span>
            <span className="flex items-center gap-2">
              <TokenBadge text={cfg.assistantInstructions} />
              <span className="text-gray-500">{instrOpen ? '▲' : '▼'}</span>
            </span>
          </button>
          <p className="text-xs text-gray-500 mt-1">
            {cfg.assistantInstructions.trim()
              ? 'Действуют во всём, что ассистент придумывает и правит: персонажи, лорбук, мир, сюжет.'
              : 'Пусто — ассистент работает без постоянных инструкций.'}
          </p>
          {instrOpen && (
            <>
              <textarea
                className="input h-72 text-xs font-mono mt-2"
                value={cfg.assistantInstructions}
                placeholder="Например: как придумывать персонажей, чего избегать, каких правил держаться…"
                onChange={(e) => patchCfg({ assistantInstructions: e.target.value })}
              />
              <div className="flex gap-2 mt-2">
                <button
                  className="btn-ghost !py-1 !px-2.5 text-xs"
                  onClick={() => patchCfg({ assistantInstructions: NARRATIVE_DIRECTIVE })}
                  title="Вписать директиву о персонажах, лоре и сюжете заново"
                >
                  Вернуть директиву
                </button>
                {!!cfg.assistantInstructions && (
                  <button
                    className="btn-ghost !py-1 !px-2.5 text-xs"
                    onClick={() => confirm('Стереть постоянные инструкции?') && patchCfg({ assistantInstructions: '' })}
                  >
                    Очистить
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        <label className="card flex items-start gap-2 text-sm cursor-pointer nf-asst-send-preset">
          <input
            type="checkbox"
            className="mt-1"
            checked={cfg.assistantSendPreset}
            onChange={(e) => patchCfg({ assistantSendPreset: e.target.checked })}
          />
          <span>
            Отправлять блоки пресета
            <span className="block text-xs text-gray-500 mt-0.5">
              Включённые текстовые блоки активного пресета (правила, разрешения, тон) уходят ассистенту с каждым запросом — как
              рассказчику, на тех же местах: выше «Истории переписки» — в начало, ниже — после вопроса. Блоки движка (мир, память,
              история) не уходят — у ассистента свой контекст. Правила о том, как рассказчик пишет ход, ассистент не применяет к
              своим ответам.
            </span>
          </span>
        </label>

        <AssistantMaxTokens value={cfg.assistantMaxTokens} onChange={(n) => patchCfg({ assistantMaxTokens: n })} />

        <p className="text-[11px] text-gray-500 px-1">
          Модель ассистента:{' '}
          {asstConn.enabled && asstConn.conn.model ? (
            <b className="text-gray-300">{asstConn.conn.model}</b>
          ) : (
            'та же, что пишет историю'
          )}{' '}
          — меняется в «🔌 Подключение к ИИ» → «🪄 Ассистент».
        </p>

        <div className="card">
          <h4 className="font-semibold text-sm mb-1">Что он видит</h4>
          <p className="text-xs text-gray-500">
            Описание мира, арку, стартовую сцену, правила повествования, все карточки персонажей,
            заголовки и ключи лорбука, статы. Содержимое записей лорбука — по запросу: иначе каждый
            вопрос стоил бы как целый ход игры.
          </p>
          {state && (
            <p className="text-xs text-gray-500 mt-1.5">
              Плюс {stateReadOnly ? <b>последнее прохождение проекта (только чтение)</b> : <b>текущая партия</b>}: часы и место,
              саммари, ключевые факты, досье движка на всех, кто в ней появился, меморибук с главами и эволюция персонажей,
              ключевые события, связи, открытые линии и последние ходы. Отдельной пометкой — кто уже есть в истории, но
              карточки в проекте не имеет.
              {stateReadOnly && ' Править память отсюда нельзя — это делается из игры (меню → 🪄 Ассистент).'}
            </p>
          )}
        </div>

        <div className="card">
          <h4 className="font-semibold text-sm mb-1">Что он может изменить</h4>
          <ul className="text-xs text-gray-500 space-y-0.5">
            <li>• завести и править персонажей</li>
            <li>• добавлять и править записи лорбука</li>
            <li>• заменять описание мира, арку, стартовую сцену, правила</li>
            <li>• заводить статы</li>
            <li>• видеть и править пресет промпта ({projectMode === 'rp' ? 'РП' : 'новеллы'}, тот, что сейчас выбран): текст блоков, вкл/выкл, свои блоки, порядок</li>
          </ul>
          {state && (
            <p className="text-[11px] text-gray-500 mt-2">
              Правки уходят <b>в проект</b>, не в текущую партию: новая карточка повлияет на
              следующие ходы, а не на уже написанные. Досье движка, часы и статусы он не трогает —
              они принадлежат прохождению и меняются игрой или вручную в Game Master.
            </p>
          )}
          <p className="text-[11px] text-gray-500 mt-2">
            Каждая правка показана списком и отменяется кнопкой. Ассеты, спрайты и настройки
            подключения он не трогает.
          </p>
        </div>

        {chat.length > 0 && (
          <button
            className="btn-ghost w-full !py-1.5 text-xs"
            onClick={() => {
              if (confirm('Очистить переписку с ассистентом? Внесённые правки останутся в проекте.'))
                setChat([]);
            }}
          >
            Очистить переписку
          </button>
        )}
      </div>
    </div>
  );
}

// МОЙ ПРОФИЛЬ. Один на все проекты и чаты, видит его только ассистент (рассказчику
// в игре он не уходит). Имя, обращение, «о себе» и пожелания действуют всегда;
// заметки — справка, которую ассистент берёт только когда на неё сослались.
function UserProfileCard() {
  const profile = usePresetSettings((s) => s.settings.userProfile);
  const patch = usePresetSettings((s) => s.patch);
  const set = (k: keyof UserProfile, v: string) => patch({ userProfile: { ...profile, [k]: v } });
  const filled = [profile.name, profile.address, profile.about, profile.wishes, profile.notes].some((x) => x.trim());
  const [open, setOpen] = useState(!filled);
  return (
    <div className="card">
      <button
        className="w-full text-left font-semibold text-sm flex items-center justify-between"
        onClick={() => setOpen((v) => !v)}
      >
        <span>👤 Мой профиль{profile.name.trim() ? ` · ${profile.name.trim()}` : ''}</span>
        <span className="text-gray-500">{open ? '▲' : '▼'}</span>
      </button>
      <p className="text-xs text-gray-500 mt-1">
        Один на все проекты и чаты. Его видит только ассистент — в игру рассказчику не уходит.
      </p>
      {open && (
        <div className="space-y-2 mt-2">
          <label className="block">
            <span className="text-xs text-gray-400">Имя</span>
            <input className="input text-sm" value={profile.name} onChange={(e) => set('name', e.target.value)} placeholder="Кейт" />
          </label>
          <label className="block">
            <span className="text-xs text-gray-400">Как ко мне обращаться</span>
            <input
              className="input text-sm"
              value={profile.address}
              onChange={(e) => set('address', e.target.value)}
              placeholder="По имени, на «ты»"
            />
          </label>
          <label className="block">
            <span className="text-xs text-gray-400">О себе</span>
            <textarea
              className="input text-sm h-16"
              value={profile.about}
              onChange={(e) => set('about', e.target.value)}
              placeholder="Девушка. Пишу ролевые истории, люблю дарк-романс."
            />
          </label>
          <label className="block">
            <span className="text-xs text-gray-400">Пожелания к общению — действуют всегда</span>
            <textarea
              className="input text-sm h-16"
              value={profile.wishes}
              onChange={(e) => set('wishes', e.target.value)}
              placeholder="Коротко и по делу. Без смайликов. Спорь, если идея слабая."
            />
          </label>
          <label className="block">
            <span className="text-xs text-gray-400">Заметки для ассистента — только по просьбе</span>
            <textarea
              className="input text-sm h-28"
              value={profile.notes}
              onChange={(e) => set('notes', e.target.value)}
              placeholder="Моя постоянная героиня: имя, внешность, характер, прошлое… Попросишь «сделай как в моих заметках» — ассистент возьмёт отсюда."
            />
          </label>
          <p className="text-[11px] text-gray-500">
            Заметки ассистент сам не применяет: они лежат под рукой, пока вы не сошлётесь на них —
            «как в моём профиле», «помнишь, я писала», «возьми мою героиню, но под этот сеттинг».
          </p>
        </div>
      )}
    </div>
  );
}

// Набираемое держим отдельно и сохраняем при выходе из поля: иначе первая же цифра
// «меньше минимума» и поле сбрасывается под руками.
function AssistantMaxTokens({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    const n = Math.round(Number(text));
    if (text !== null) onChange(text.trim() && Number.isFinite(n) ? Math.max(256, n) : ASSISTANT_MAX_TOKENS);
    setText(null);
  };
  return (
    <div className="card nf-asst-max-tokens">
      <h4 className="font-semibold text-sm mb-2">Потолок ответа (max_tokens)</h4>
      <div className="flex items-center gap-1.5 flex-wrap">
        {[8000, 16000, 24000, 32000].map((n) => (
          <button key={n} className={`chip !px-2.5 !py-1 text-xs ${value === n ? 'bg-accent2 text-white' : ''}`} onClick={() => onChange(n)}>
            {n / 1000}k
          </button>
        ))}
        <input
          type="number"
          min={256}
          step={500}
          className="input !py-1 w-24 text-sm"
          aria-label="Потолок ответа ассистента, токенов"
          value={text ?? value}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
        />
      </div>
      <p className="text-xs text-gray-500 mt-1.5">
        Только для ассистента. Сюда входит и размышление модели, поэтому на думающих ставьте с запасом. Глубина размышления
        берётся из пресета: «Размышление и выборка».
      </p>
    </div>
  );
}
