import { storyLanguage } from '../../../ai/storyLanguage';
import { WordLens } from './WordLens';
import { EnglishCheck, type SentCheck } from './EnglishCheck';
import { useConnection } from '../../../ai/connection';
import { useStandin, type WriterChoice } from '../../../ai/standin';
import type { TurnWriter } from '../../../shared/types';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { usePlayerStore } from '../playerStore';
import { Console } from './Console';
import { Markdown } from '../../../shared/markdown';
import { stripMoveTag } from '../../../ai/responseParser';
import { parseRpResponse, visiblePrefill } from '../../../ai/rpResponse';
import { expandMacros, protagonistName } from '../../../ai/macros';
import { applyRegexRules, WIDGET_RE } from '../../../ai/regexRules';
import { settingsForMode, usePresetSettings } from '../../../ai/presetSettings';
import type { Choice, WorldStateUpdate } from '../../../shared/types';
import { StateInfobox } from './StateInfobox';
import { IllustrationCard } from './IllustrationCard';
import { repairChunkBreaks, stripIllustrationMarks } from '../../../ai/rpResponse';
import { messageIllustrationKey } from '../../../ai/illustrations';
import { MessageMenu, type MessageMenuItem } from '../../../shared/MessageMenu';
import { copyToClipboard } from '../../../shared/utils';
import { loadGlobalTheme } from '../playerTheme';
import { useAssetUrl } from '../../../shared/ui';

// ЛЕНТА ПЕРЕПИСКИ — экран режима «классический РП».
//
// Показывает то же самое, что уходит в контекст: state.history. Никакого второго
// хранилища у чата нет намеренно — иначе экран и промпт разъезжались бы после
// правки сообщения, свёртки памяти или загрузки сейва.
//
// Сообщения, свёрнутые в память, здесь не видны: они физически удалены из истории
// и живут в журнале эпизодов (Game Master → Память). Так и должно быть — лента
// показывает ровно то, что модель ещё помнит дословно.
//
// Аватарок здесь НЕТ (сознательно): говорит всегда рассказчик, а не конкретный
// персонаж, и лицо ему приписать нельзя — для «визуала» есть отдельный режим
// новеллы со спрайтами. Вместо аватарки — имя, центрированное над баблом.

// Стартовая сцена — это задание миру от автора, а не реплика героя. В историю она
// как ход игрока уже не попадает (см. applyTurn), но ПРЕДПРОСМОТР отправленного
// хода жил отдельно и всё равно рисовал её баблом «Героя» на всё время генерации —
// а на медленной модели это минуты.
function isGameStart(move: string): boolean {
  return move.trimStart().startsWith('[GAME START]');
}

interface Rendered {
  /** Проза для показа: без служебного блока, после правил-регэкспов. */
  text: string;
  /** Разобранная сводка мира этого хода — из неё рисуется инфобокс. */
  world?: WorldStateUpdate;
  /** HTML-виджеты регулярок пресета (метки на их месте — в text). */
  widgets?: string[];
}

export function RpChat({ hasNotes, onOpenNotes }: { hasNotes: boolean; onOpenNotes: () => void }) {
  const s = usePlayerStore();
  const standin = useStandin();
  const mainModel = useConnection((x) => x.connection.model);
  // С альтернативным пресетом РП к своим регуляркам добавляются его (виджеты).
  const baseCfg = usePresetSettings((x) => x.settings);
  const cfg = useMemo(() => settingsForMode(baseCfg, 'rp'), [baseCfg]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [editText, setEditText] = useState('');
  const [sentCheck, setSentCheck] = useState<SentCheck | null>(null);

  const state = s.state;
  const project = s.project;
  const history = state?.history ?? [];
  const lastIndex = history.length - 1;
  const heroName = project && state ? protagonistName(project, state) : 'Герой';
  // Рассказчик подписывается именем проекта — у него нет своего лица и голоса,
  // это условность, а не персонаж; называть его «Рассказчик» всюду было безликим
  // ярлыком там, где уже есть куда более осмысленное имя.
  const narratorName = project?.meta.title?.trim() || 'Рассказчик';
  // Тот же фолбэк, что и в PlayerPage: у проекта своя тема, а нет — прежняя
  // глобальная (localStorage), чтобы старый выбор не терялся.
  const theme = project?.playerTheme ?? loadGlobalTheme();
  const bgKey = project?.assets.find((a) => a.id === theme.chatBgAssetId)?.blobKey;
  const bgUrl = useAssetUrl(bgKey);

  // Разбор всей ленты — заметная работа (регэкспы плюс JSON сводки на каждое
  // сообщение), поэтому считаем один раз на изменение истории, а не на каждый кадр
  // перерисовки: во время стриминга кадров десятки в секунду.
  // Глубина — как в Таверне: последнее сообщение 0. По ней правила пресета
  // рисуют виджеты только на свежих ходах и прячут их на старых.
  const expand = useMemo(
    () => (project && state ? (t: string) => expandMacros(t, { project, state }) : undefined),
    // Макросы виджетов — имена ({{user}}, {{char}}); пересобирать ленту на каждое
    // изменение состояния ради них незачем.
    [project, state?.protagonistName]
  );
  const rendered: Rendered[] = useMemo(() => {
    return history.map((m, i) => {
      const depth = history.length - 1 - i;
      const widgets: string[] = [];
      if (m.role === 'user') {
        return {
          text: applyRegexRules(stripMoveTag(m.content).replace(/\n?\[COST ALREADY CHARGED BY ENGINE:[^\]]*\]/g, '').trim(), cfg.regexRules, {
            role: 'user',
            scope: 'display',
            depth,
            expand,
            widgets,
          }),
          widgets,
        };
      }
      // guard: false — обрезать «письмо за игрока» на показе поздно и вредно: ход
      // уже применён, и текст на экране разошёлся бы с текстом в контексте.
      const rp = parseRpResponse(m.content, {
        guard: false,
        prefill: cfg.hidePrefill ? visiblePrefill(cfg.prefill) : undefined,
      });
      return {
        // Ответы, сохранённые «лесенкой» до починки, — склеиваем и на показе.
        text: applyRegexRules(repairChunkBreaks(rp.prose), cfg.regexRules, { role: 'ai', scope: 'display', depth, expand, widgets }),
        world: rp.worldState,
        widgets,
      };
    });
  }, [history, cfg.regexRules, cfg.hidePrefill, cfg.prefill, expand]);
  const streamWidgets: string[] = [];
  const streamText =
    s.thinking && s.streamingText
      ? applyRegexRules(repairChunkBreaks(s.streamingText), cfg.regexRules, { role: 'ai', scope: 'display', depth: 0, expand, widgets: streamWidgets })
      : '';

  // Прокрутка вниз при новом сообщении и по мере набора текста. useLayoutEffect, а
  // не useEffect: иначе кадр между вёрсткой и прокруткой видно как рывок вверх.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history.length, s.thinking, s.pendingMove, s.streamingText]);

  // Правка закрывается сама, если сообщение исчезло (свайп, свёртка, загрузка
  // сейва) — иначе открытая форма начала бы редактировать чужой текст под тем же
  // индексом.
  useEffect(() => {
    if (editing !== null && editing >= history.length) setEditing(null);
  }, [history.length, editing]);

  // Секундомер ожидания: неясно, ждём модель или она уже печатает — особенно на
  // медленных моделях, где счёт идёт на десятки секунд, а не на «думает…» без
  // единого ориентира. Считает от начала ЛЮБОЙ фазы (думает/печатает) до конца хода.
  const [elapsedSec, setElapsedSec] = useState(0);
  useEffect(() => {
    if (!s.thinking) {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const id = setInterval(() => setElapsedSec(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(id);
  }, [s.thinking]);

  if (!project || !state) return null;
  const english = storyLanguage(project) === 'en';
  // Проза ближайшего ответа рассказчика перед этим местом — чтобы проверка знала, о чём речь.
  const replyBefore = (i: number) => {
    for (let k = i - 1; k >= 0; k--) if (history[k].role === 'assistant') return (rendered[k]?.text ?? '').replace(WIDGET_RE, '');
    return '';
  };
  const checkSent = (i: number) => {
    const { content } = history[i];
    const text = rendered[i]?.text.replace(WIDGET_RE, '').trim() ?? '';
    // Метку хода и служебные пометки не трогаем: меняем только сам текст внутри.
    setSentCheck({
      text,
      before: replyBefore(i),
      apply: (fixed) => {
        if (usePlayerStore.getState().state?.history[i]?.content !== content || !text || !content.includes(text)) return false;
        usePlayerStore.getState().editHistoryMessage(i, content.replace(text, () => fixed));
        return true;
      },
    });
  };

  const startEdit = (i: number, text: string) => {
    setEditing(i);
    setEditText(text);
  };
  const commitEdit = () => {
    if (editing === null) return;
    s.editHistoryMessage(editing, editText);
    setEditing(null);
  };

  const last = history[lastIndex];
  const standinReady = standin.enabled && !!standin.conn.baseUrl && !!standin.conn.model;
  const swipeCount = last?.role === 'assistant' ? last.swipes?.length ?? 0 : 0;
  const swipeAt = last?.swipe ?? 0;

  return (
    <div
      className="absolute inset-0 flex flex-col"
      style={{ background: 'var(--pl-chat-bg)', paddingTop: 'var(--topbar-h)' }}
    >
      {/* Своя картинка на фон. Отдельным слоем под лентой, а не background у неё:
          так она не съезжает вместе с прокруткой и не перерисовывается на каждом
          куске потока. Затемнение — сверху, чтобы текст оставался читаемым. */}
      {bgUrl && (
        <div className="absolute inset-0 pointer-events-none" aria-hidden>
          <img src={bgUrl} alt="" className="w-full h-full object-cover" />
          <div className="absolute inset-0" style={{ background: `rgba(0,0,0,${theme.chatBgDim})` }} />
        </div>
      )}
      <div ref={scrollRef} className="relative flex-1 overflow-y-auto px-3 sm:px-4 py-5 inset-x-safe">
        <div className="max-w-3xl mx-auto flex flex-col" style={{ gap: 'var(--pl-msg-gap)' }}>
          {history.length === 0 && !s.pendingMove && (
            <p className="text-center text-sm text-gray-500 py-10">
              История пустая. Напишите первую реплику — или нажмите ▶ в строке ввода, и мир начнёт сам.
            </p>
          )}

          {history.map((m, i) => {
            const mine = m.role === 'user';
            const r = rendered[i];
            const isLast = i === lastIndex;
            // Нулевое сообщение — авторская стартовая сцена, а не ответ модели:
            // вариантов у неё нет и быть не может (менять её нужно в проекте).
            const canSwipe = !mine && isLast && i > 0 && !s.thinking;
            return (
              <Message
                key={i}
                mine={mine}
                who={mine ? heroName : narratorName}
                number={theme.showMessageNumbers ? i + 1 : undefined}
                text={r?.text ?? ''}
                widgets={r?.widgets}
                // Иллюстрация по просьбе — у любого ответа рассказчика, в том числе
                // у стартовой сцены: момент не обязан быть «важным».
                illustrate={!mine ? { key: messageIllustrationKey(m.content), recent: m.content } : undefined}
                infobox={
                  !mine && cfg.showStateInfobox && r?.world ? <StateInfobox state={r.world} /> : null
                }
                editing={editing === i}
                editText={editText}
                onEditText={setEditText}
                onStartEdit={() => startEdit(i, m.content)}
                onCommitEdit={commitEdit}
                onCancelEdit={() => setEditing(null)}
                onDelete={() => {
                  const ask = isLast
                    ? 'Удалить последнее сообщение? Мир (часы, досье, статы, телефон) откатится к предыдущему.'
                    : 'Удалить это сообщение из истории? Модель перестанет его помнить. ' +
                      'Чтобы играть с этого места, будто дальше ничего не было, — «⑂ Играть отсюда».';
                  if (confirm(ask)) s.deleteHistoryMessage(i);
                }}
                // У последнего ответа ветка бессмысленна — дальше и так ничего нет.
                onBranch={
                  isLast && !mine
                    ? undefined
                    : () => {
                        const after = history.length - 1 - i;
                        const ask = mine
                          ? `Играть заново с этой реплики? Сообщения после неё (${after + 1} вместе с ней) уйдут в чекпоинт, ` +
                            'мир вернётся к ответу перед ней, а сама реплика встанет в строку ввода.'
                          : `Играть с этого сообщения? ${after} сообщ. после него уйдут в чекпоинт, ` +
                            'а мир, память и телефон вернутся к этому моменту.';
                        if (confirm(ask)) void s.branchFromMessage(i);
                      }
                }
                onCopy={() => copyToClipboard(stripIllustrationMarks((r?.text ?? '').replace(WIDGET_RE, '')))}
                // Варианты — только у последнего ответа. Вернуться к сообщению в
                // середине ленты — «⑂ Играть отсюда».
                swipes={canSwipe ? { count: Math.max(1, swipeCount), at: swipeAt } : undefined}
                onSwipe={(dir) => {
                  if (dir === 1 && swipeAt >= swipeCount - 1) void s.addSwipe();
                  else void s.setSwipe(swipeAt + dir);
                }}
                onNewSwipe={canSwipe ? () => void s.addSwipe() : undefined}
                rivals={canSwipe && standinReady ? { main: mainModel || 'основная', standin: standin.conn.model!, ask: (who) => void s.addSwipe(who) } : undefined}
                writer={m.writer?.standin || m.swipeBy ? m.writer : undefined}
                busy={s.thinking}
                translate={english && !mine}
                onCheck={english && mine ? () => checkSent(i) : undefined}
              />
            );
          })}

          {/* Отправленный ход, пока идёт генерация: в историю он попадёт только
              вместе с ответом, а исчезать с экрана на полминуты ему нельзя. */}
          {s.pendingMove && s.thinking && !isGameStart(s.pendingMove) && (
            <Message mine who={heroName} text={stripMoveTag(s.pendingMove)} pending busy />
          )}

          {/* Ответ, который набирается прямо сейчас. */}
          {s.thinking && !!s.streamingText && (
            <Message
              mine={false}
              who={narratorName}
              text={streamText}
              widgets={streamWidgets}
              streaming
              busy
            />
          )}

          {/* Живой черновик размышления. Показывается ДО первой буквы прозы —
              именно ради этого и существует: на модели, думающей минуту-две, иначе
              не отличить работу от зависания. Свёрнут по умолчанию: это черновик,
              а не часть истории, и разворачивать его нужно не всем и не всегда. */}
          {s.thinking && !!s.thinkingText && <ThinkingDraft text={s.thinkingText} />}

          {/* Режим выбора: кнопки под последним ответом. Своё — в строке ввода. */}
          {!s.thinking && !s.pendingMove && s.choices.length > 0 && last?.role === 'assistant' && s.project && s.state && (
            <ChoiceButtons
              choices={s.choices}
              balance={(id) => s.state!.statValues[id] ?? 0}
              costName={(id) =>
                id === 'phone_balance'
                  ? s.project!.phone?.currencyName || '$'
                  : s.project!.stats.find((x) => x.id === id)?.name || id
              }
              onChoose={(c) => void s.choose(c)}
            />
          )}

          {s.thinking && (
            <div className="flex items-center gap-2 text-sm text-gray-400 pl-1">
              <span className="inline-block w-3 h-3 border-2 border-[var(--pl-accent)] border-t-transparent rounded-full animate-spin" />
              <span>
                {s.streamingText ? 'печатает…' : s.thinkingText ? 'размышляет…' : 'думает…'} {elapsedSec} с{standin.now ? ` · ${standin.now}` : ''}
              </span>
              <button
                className="ml-1 rounded-full bg-white/10 hover:bg-white/20 px-2.5 py-1 text-xs"
                onClick={() => s.cancel()}
              >
                ✕ Отменить
              </button>
            </div>
          )}
        </div>
      </div>

      {english && (
        <div className="relative">
          <WordLens feed={scrollRef} />
        </div>
      )}
      {standinReady && (
        <div className="relative px-3 sm:px-4 py-1.5 bg-[var(--pl-bubble-bg)] border-t border-[rgba(180,150,255,0.14)]">
          <label className="max-w-4xl mx-auto flex items-center gap-2 text-xs text-gray-400 nf-writer-choice">
            Пишет
            <select className="input !w-auto !py-0.5 !px-2 text-xs min-w-0" value={standin.choice} onChange={(e) => useStandin.setState({ choice: e.target.value as WriterChoice })}>
              <option value="auto">Авто: по сцене</option>
              <option value="main">Только {mainModel || 'основная'}</option>
              <option value="standin">Только {standin.conn.model}</option>
            </select>
          </label>
        </div>
      )}
      {english && (
        <EnglishCheck draft={s.draft} before={replyBefore(history.length)} onReplace={(t) => s.setDraft(t)} sent={sentCheck} onSentDone={() => setSentCheck(null)} />
      )}
      <Console
        disabled={s.thinking}
        value={s.draft}
        onValueChange={(t) => s.setDraft(t)}
        canContinue={!s.thinking}
        onSubmit={(txt) => s.submitFreeInput(txt)}
        onContinue={() => s.continueStory()}
        hasNotes={hasNotes}
        onOpenNotes={onOpenNotes}
      />
    </div>
  );
}

// ЧЕРНОВИК РАЗМЫШЛЕНИЯ, пока идёт генерация.
//
// Свёрнут по умолчанию, но НЕ пуст даже свёрнутым: в заголовке идёт последняя
// строка черновика, и она обновляется на каждом куске. Это и есть доказательство
// жизни — по бегущей строке видно, что модель пишет, не требуя ничего открывать.
// Развёрнутый вид сам прокручивается вниз: читать интересно именно конец.
function ThinkingDraft({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (open && el) el.scrollTop = el.scrollHeight;
  }, [text, open]);
  // Последняя непустая строка — «что модель думает прямо сейчас».
  const lines = text.split('\n').filter((l) => l.trim());
  const tail = lines[lines.length - 1] ?? '';

  return (
    <div className="rounded-xl border border-dashed border-[rgba(180,150,255,0.25)] bg-black/20 overflow-hidden">
      <button
        className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-white/[0.03]"
        onClick={() => setOpen((v) => !v)}
        title={open ? 'Свернуть размышление' : 'Показать размышление целиком'}
      >
        <span className="text-xs shrink-0 opacity-60">💭</span>
        <span className="flex-1 min-w-0 text-[11px] text-gray-400 truncate italic">
          {open ? 'черновик размышления' : tail || 'модель размышляет…'}
        </span>
        <span className="text-[11px] text-gray-500 shrink-0">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div
          ref={boxRef}
          className="px-3 pb-2.5 max-h-56 overflow-y-auto border-t border-white/[0.06] pt-2"
        >
          <p className="m-0 text-[12px] leading-relaxed text-gray-400 whitespace-pre-wrap italic">
            {text}
          </p>
        </div>
      )}
    </div>
  );
}

function Message({
  mine,
  who,
  number,
  text,
  widgets,
  infobox,
  pending,
  streaming,
  busy,
  editing,
  editText,
  onEditText,
  onStartEdit,
  onCommitEdit,
  onCancelEdit,
  onDelete,
  onBranch,
  onCopy,
  swipes,
  onSwipe,
  onNewSwipe,
  rivals,
  writer,
  illustrate,
  translate,
  onCheck,
}: {
  mine: boolean;
  who: string;
  /** Порядковый номер в ленте (1-based) — тумблер «Счётчик сообщений» в оформлении. */
  number?: number;
  text: string;
  widgets?: string[];
  infobox?: React.ReactNode;
  pending?: boolean;
  streaming?: boolean;
  busy?: boolean;
  editing?: boolean;
  editText?: string;
  onEditText?: (t: string) => void;
  onStartEdit?: () => void;
  onCommitEdit?: () => void;
  onCancelEdit?: () => void;
  onDelete?: () => void;
  onBranch?: () => void;
  onCopy?: () => void;
  swipes?: { count: number; at: number };
  onSwipe?: (dir: -1 | 1) => void;
  onNewSwipe?: () => void;
  /** Вариант того же хода от конкретной модели (включён сменщик). */
  rivals?: { main: string; standin: string; ask: (who: 'main' | 'standin') => void };
  /** Кто написал — подпись рядом с именем. */
  writer?: TurnWriter;
  /** Ячейка иллюстрации «по просьбе» и текст, по которому её рисовать. */
  illustrate?: { key: string; recent: string };
  /** Слова в тексте переводятся по нажатию (см. WordLens). */
  translate?: boolean;
  onCheck?: () => void;
}) {
  const drawIllustration = usePlayerStore((x) => x.drawIllustration);
  const manual = usePlayerStore((x) => (illustrate ? x.project?.imageGen?.illustrations?.[illustrate.key] : undefined));
  const [askArt, setAskArt] = useState(false);
  const [artWhat, setArtWhat] = useState('');
  const menuItems: MessageMenuItem[] = [];
  if (onStartEdit) menuItems.push({ icon: '✎', label: 'Редактировать', onClick: onStartEdit });
  if (onCopy) menuItems.push({ icon: '⧉', label: 'Копировать', onClick: onCopy });
  if (onCheck) menuItems.push({ icon: '✓', label: 'Проверить английский', onClick: onCheck });
  if (onNewSwipe) menuItems.push({ icon: '↻', label: 'Другой вариант', onClick: onNewSwipe });
  if (rivals) {
    menuItems.push({ icon: '✍', label: `Вариант от ${rivals.main}`, onClick: () => rivals.ask('main') });
    menuItems.push({ icon: '🔞', label: `Вариант от ${rivals.standin}`, onClick: () => rivals.ask('standin') });
  }
  if (onBranch && !busy) menuItems.push({ icon: '⑂', label: 'Играть отсюда', onClick: onBranch });
  if (illustrate && !streaming && !pending && manual?.status !== 'drawing')
    menuItems.push({
      icon: '🎨',
      label: manual ? 'Проиллюстрировать заново' : 'Проиллюстрировать',
      onClick: () => {
        setArtWhat(manual?.caption || '');
        setAskArt(true);
      },
    });
  if (onDelete) menuItems.push({ icon: '✕', label: 'Удалить', onClick: onDelete, danger: true });

  return (
    <div
      className={`group relative rounded-2xl px-4 pt-8 pb-3 border ${pending ? 'opacity-60' : ''} ${
        mine
          ? 'bg-[var(--pl-user-bg)] border-[rgba(180,150,255,0.28)]'
          : 'bg-[var(--pl-narrator-bg)] border-[rgba(180,150,255,0.14)]'
      }`}
    >
      {/* Имя — центрировано вверху бабла, без аватарки: в РП говорит всегда
          рассказчик или герой, а не конкретный персонаж с лицом. */}
      <div className="absolute top-2 inset-x-0 flex items-center justify-center gap-1.5">
        <span
          className={`text-xs font-semibold tracking-wide ${mine ? '' : 'opacity-70'}`}
          style={{
            color: mine ? 'var(--pl-accent-bright)' : 'var(--pl-text)',
            fontSize: 'calc(0.75rem * var(--pl-name-scale, 1))',
          }}
        >
          {who}
        </span>
        {writer && <span className="text-[10px] text-gray-400 truncate max-w-[40%] nf-writer" title="Какая модель написала этот вариант">✍ {writer.after ? `${writer.after} → ` : ''}{writer.model}</span>}
        {number !== undefined && <span className="text-[10px] text-gray-500 tabular-nums">#{number}</span>}
      </div>

      {!pending && !streaming && (
        <div className="hover-only absolute top-1.5 right-1.5 flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          {swipes && (
            <span className="flex items-center gap-0.5">
              <button
                className="text-xs px-1.5 py-0.5 rounded hover:bg-white/10 disabled:opacity-30"
                title="Предыдущий вариант"
                disabled={swipes.at <= 0}
                onClick={() => onSwipe?.(-1)}
              >
                ‹
              </button>
              <span className="text-[11px] text-gray-500 tabular-nums">
                {swipes.at + 1}/{swipes.count}
              </span>
              <button
                className="text-xs px-1.5 py-0.5 rounded hover:bg-white/10"
                title={swipes.at >= swipes.count - 1 ? 'Сгенерировать новый вариант' : 'Следующий вариант'}
                onClick={() => onSwipe?.(1)}
              >
                ›
              </button>
            </span>
          )}
          {!editing && <MessageMenu items={menuItems} disabled={busy} />}
        </div>
      )}

      {editing ? (
        <div>
          {/* Правим СЫРОЙ текст сообщения — с технической пометкой хода и со
              служебной сводкой. Именно он уходит в контекст, и прятать его в
              редакторе значило бы молча стирать при сохранении. */}
          <textarea
            className="input w-full h-40 text-sm font-mono"
            value={editText ?? ''}
            onChange={(e) => onEditText?.(e.target.value)}
          />
          <div className="flex gap-2 justify-end mt-2">
            <button className="btn-ghost !py-1 !px-3 text-xs" onClick={onCancelEdit}>
              Отмена
            </button>
            <button className="btn-primary !py-1 !px-3 text-xs" onClick={onCommitEdit}>
              Сохранить
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* md-content ОБЯЗАТЕЛЕН, а не украшение: Tailwind обнуляет отступы у всех
              элементов, и без этого класса абзацы слипались в сплошную простыню, а
              заодно молча не работали три настройки оформления — отступ между
              абзацами, цвет прямой речи и цвет курсива (все они висят на .md-content).
              lineAsParagraph — разбивка по одиночным переводам строк, как в Таверне. */}
          {/* Метки иллюстраций режут прозу на куски: картинка встаёт ровно туда,
              где её поставил рассказчик. Недописанная метка на потоке не видна. */}
          <div {...(translate ? { 'data-translate': '' } : {})}>
          {splitIllustrations(text).map((part, k) =>
            part.caption !== undefined ? (
              <IllustrationCard key={k} caption={part.caption} recent={illustrate?.recent} interactive={!streaming && !pending} />
            ) : (
              <Markdown
                key={k}
                text={part.text}
                widgets={widgets}
                lineAsParagraph
                className="block md-content text-[color:var(--pl-text)]"
                style={{
                  lineHeight: 'var(--pl-line-height)',
                  fontSize: 'calc(15px * var(--pl-font-scale, 1))',
                }}
              />
            )
          )}
          </div>
          {streaming && (
            <span className="inline-block w-1.5 h-4 align-text-bottom ml-0.5 bg-[var(--pl-accent)] animate-pulse" />
          )}
          {/* Иллюстрация по просьбе — в конце сообщения: момент выбран не
              рассказчиком, места в тексте у неё нет. */}
          {askArt && illustrate && (
            <div className="mt-3 rounded-xl border border-white/10 bg-black/20 p-2.5 space-y-2">
              <div className="text-xs text-gray-300">🎨 Что нарисовать?</div>
              <input
                className="input !py-1 text-sm"
                autoFocus
                value={artWhat}
                placeholder="Необязательно — ИИ возьмёт самый яркий момент сообщения"
                onChange={(e) => setArtWhat(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setAskArt(false);
                    void drawIllustration(artWhat.trim(), { key: illustrate.key, recent: illustrate.recent });
                  } else if (e.key === 'Escape') setAskArt(false);
                }}
              />
              <div className="flex gap-2 justify-end">
                <button className="btn-ghost !py-1 !px-3 text-xs" onClick={() => setAskArt(false)}>
                  Отмена
                </button>
                <button
                  className="btn-primary !py-1 !px-3 text-xs"
                  onClick={() => {
                    setAskArt(false);
                    void drawIllustration(artWhat.trim(), { key: illustrate.key, recent: illustrate.recent });
                  }}
                >
                  Нарисовать
                </button>
              </div>
            </div>
          )}
          {illustrate && manual && (
            <IllustrationCard caption={manual.caption} ikey={illustrate.key} recent={illustrate.recent} interactive={!streaming && !pending} />
          )}
          {infobox}
        </>
      )}
    </div>
  );
}

// КНОПКИ РЕЖИМА ВЫБОРА. Как в новелле, только под прозой: вариант — действие героя,
// платный показывает цену и гаснет, если ресурса не хватает. Своё по-прежнему
// пишется в строке ввода.
function ChoiceButtons({
  choices,
  balance,
  costName,
  onChoose,
}: {
  choices: Choice[];
  balance: (statId: string) => number;
  costName: (statId: string) => string;
  onChoose: (c: Choice) => void;
}) {
  return (
    <div className="flex flex-col gap-2 mt-1" role="group" aria-label="Варианты">
      {choices.map((c) => {
        const short = !!c.cost && balance(c.cost.statId) < c.cost.amount;
        return (
          <button
            key={c.id}
            disabled={short}
            onClick={() => onChoose(c)}
            title={short ? 'Не хватает ресурса' : undefined}
            className={`text-left rounded-xl px-4 py-2.5 border transition text-[15px] leading-snug ${
              short
                ? 'opacity-50 cursor-not-allowed border-white/10 bg-white/[0.03]'
                : 'border-[rgba(180,150,255,0.35)] bg-[rgba(160,110,255,0.10)] hover:bg-[rgba(160,110,255,0.2)] hover:border-[rgba(190,150,255,0.6)]'
            }`}
          >
            <span className="opacity-60 mr-1.5">▸</span>
            {c.text}
            {c.cost && (
              <span className="ml-2 text-xs rounded-full px-2 py-0.5 bg-amber-400/15 text-amber-200 whitespace-nowrap">
                {c.cost.amount} {costName(c.cost.statId)}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

// Проза → куски текста и метки иллюстраций по порядку.
function splitIllustrations(text: string): { text: string; caption?: string }[] {
  const t = text.replace(/<illustration>(?![\s\S]*<\/illustration>)[\s\S]*$/i, '');
  const out: { text: string; caption?: string }[] = [];
  const re = /<illustration>\s*([\s\S]*?)\s*<\/illustration>/gi;
  let at = 0;
  for (const m of t.matchAll(re)) {
    const before = t.slice(at, m.index).trim();
    if (before) out.push({ text: before });
    if (m[1].trim()) out.push({ text: '', caption: m[1].trim() });
    at = (m.index ?? 0) + m[0].length;
  }
  const rest = t.slice(at).trim();
  if (rest || !out.length) out.push({ text: rest });
  return out;
}
