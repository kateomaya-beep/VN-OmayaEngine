import { create } from 'zustand';
import type { Project, RuntimeState, Beat, Choice, SaveSlot, GameMasterState, MemoryState, AuthorNote, PhoneState, PhoneContact, PhoneChat, AssetMeta, InventoryItem, CharacterRole, RelationshipStats, RandomEventType, TurnWriter } from '../../shared/types';
import { initialPhoneState, PHONE_BALANCE_STAT, defaultImageGenConfig, emptyRelationship, normalizeNarrativeMode } from '../../shared/types';
import type { GeneratedSheet } from '../../ai/gmScan';
import { initialRuntimeState, normalizeRuntimeState } from '../../shared/factory';
import { runTurn, pickTrackForMood, applyTurn } from '../../ai/gameEngine';
import { parseRpResponse, rpTurn } from '../../ai/rpResponse';
import { choiceModeOf, validateChoices } from '../../ai/choiceMode';
import { protagonistName } from '../../ai/macros';
import { getPresetSettings } from '../../ai/presetSettings';
import { generateChatReplies, findContact, nameOfContact, heroNameOf, alreadyInChat, type ChatTurn } from '../../ai/phoneChat';
import { generateContactPhoto, generateAvatarImage, generateGroupAvatarImage } from '../../ai/phonePhoto';
import { generateImage } from '../../ai/imageProvider';
import { renderImage } from '../../ai/imageCast';
import { getApiKey } from '../../ai/keys';
import { resolveSprite } from '../../shared/outfits';
import { formatClock, recordChatEvent } from '../../ai/gameMaster';
import { resolvePerson } from '../../ai/characterRegistry';
import { uploadAsset } from '../../storage/assetOps';
import { expandMacros } from '../../ai/macros';
import { getProject, putSave, saveProject, deleteSave, putAsset, deleteAsset } from '../../storage/db';
import { imageGenFor } from '../../ai/imageConnection';
import { pushBlockOutput } from '../../ai/extBlocks';
import { drawIllustration as paintIllustration, illustrateConfig, illustrationDue, illustrationKey, illustrationMarks, messageIllustrationKey } from '../../ai/illustrations';
import {
  listPlaythroughs,
  activePlaythrough,
  deleteAllPlaythroughs,
  LEGACY_PLAYTHROUGH,
  type PlaythroughInfo,
} from '../../storage/playthroughs';
import { playMusic, playSfx, toggleMute } from './audio';
import { parseSlash, SLASH_HELP } from './slashCommands';
import { logEvent } from '../../shared/logStore';
import { pushToast } from '../../shared/toast';
import { parseArchivedTranscript, maybeCompress, applyFold, lastFoldFailureTurn, resetFoldBackoff } from '../../ai/memoryEngine';
import { archiveRanges } from '../../ai/chapters';
import { uid } from '../../shared/utils';
import { branchState, withMessageIds, type BranchResult } from '../../ai/branching';
import { getTurnState, putTurnState } from '../../storage/turnLedger';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Внутриигровой штамп для сообщения телефона: переписка живёт на той же оси
// времени, что и сюжет, иначе она выпадает из хронологии истории.
function storyStamp(st: { state: RuntimeState | null }) {
  return {
    storyDate: st.state?.gm.clock.date || undefined,
    storyTime: st.state?.gm.clock.time || undefined,
    turn: st.state?.turnCount,
    at: Date.now(),
  };
}
// Пауза «набора» под длину сообщения (живой ритм переписки), с потолком.
const typingDelay = (text: string) => Math.min(1600, 350 + text.length * 18);

// currentMusicAssetId — это id ассета; для проигрывания нужен его blobKey.
function trackBlobKey(project: Project, assetId: string | null): string | null {
  if (!assetId) return null;
  return project.assets.find((a) => a.id === assetId)?.blobKey || null;
}

// Транзиентное «что сейчас играет» — для мид-турн смены музыки (Batch 6 §1). Не сейв:
// при загрузке пересевается из состояния. Позволяет переключать трек по мере
// показа битов с новым настроением, не дёргая один и тот же трек лишний раз.
let playingMood: string | null = null;
let playingAssetId: string | null = null;
function seedPlaying(mood: string | null, assetId: string | null): void {
  playingMood = mood;
  playingAssetId = assetId;
}
function switchMood(project: Project, mood: string | null | undefined): void {
  if (!mood || mood === playingMood) return;
  const t = pickTrackForMood(project, mood, playingAssetId);
  playingMood = mood;
  playingAssetId = t;
  void playMusic(trackBlobKey(project, t));
}

interface PlayerStore {
  project: Project | null;
  state: RuntimeState | null;
  // Beat playback
  queue: Beat[];
  visibleBeats: Beat[]; // beats revealed so far this turn
  phase: 'beats' | 'choices'; // beats still playing vs. choices revealed
  // Ход игрока, который сейчас в полёте. В новелле он не нужен (экран занят
  // спиннером), а в чате РП без него отправленное сообщение исчезало бы с экрана
  // до конца генерации: в историю оно попадает только вместе с ответом.
  pendingMove: string | null;
  // Текст, который печатается прямо сейчас (потоковая генерация, режим РП).
  // null — потока нет: либо он не поддерживается шлюзом, либо ход уже применён.
  streamingText: string | null;
  // Черновик размышления модели, пока идёт генерация: её скрытый reasoning и/или
  // наш блок <thinking>. Показывается свёрнутой панелью над ответом и исчезает,
  // когда ход применён. Единственный смысл — видеть, что модель РАБОТАЕТ: на
  // моделях, думающих минуту-две, до первой буквы прозы экран иначе неотличим
  // от зависшего.
  thinkingText: string | null;
  choices: Choice[];
  cg: string | null; // active cutscene CG assetId
  chapterTitle: string | null;
  // Status
  loading: boolean;
  thinking: boolean;
  error: string | null;
  statFlash: { statId: string; delta: number }[];

  // Черновик строки ввода — живёт в сторе, чтобы при ошибке/отмене ввод НЕ терялся
  // (очищается только после успешного хода).
  draft: string;
  setDraft: (t: string) => void;

  // ---- Прохождения/чекпоинты (Batch 5.2) ----
  // Текущий контекст сохранения: какое прохождение и куда пишется автосейв-курсор.
  playthroughId: string;
  playthroughLabel: string;
  playthroughCreatedAt?: number;
  autosaveSlot: number; // числовой слот файла-курсора текущего прохождения
  currentCheckpointId?: string; // от какого чекпоинта форкнута текущая линия
  autosnapRing: number[]; // кольцо слотов автоснимков (история последних N автосейвов)

  // Продолжить активное прохождение (последний автосейв). false — продолжать нечего.
  continuePlaythrough: (projectId: string) => Promise<boolean>;
  // Начать новое прохождение с первого сообщения. wipe — удалить старый прогресс.
  newPlaythrough: (projectId: string, opts: { wipe: boolean; label?: string }, protagonistName?: string) => Promise<void>;
  // Загрузить конкретный сейв (автосейв прохождения ИЛИ чекпоинт-ветку).
  resumeSave: (projectId: string, save: SaveSlot) => Promise<void>;
  // Создать РУЧНОЙ чекпоинт (полная копия истории до текущей точки).
  createCheckpoint: (name?: string) => Promise<void>;
  renameCheckpoint: (slot: number, name: string) => Promise<void>;
  deleteCheckpoint: (slot: number) => Promise<void>;

  advance: () => void; // reveal next beat
  choose: (choice: Choice) => Promise<void>;
  submitFreeInput: (text: string) => Promise<void>;
  continueStory: () => Promise<void>;
  regenerate: () => Promise<void>;
  cancel: () => void; // отменить текущую генерацию (вернуть прошлый вид + ввод)
  clearError: () => void;
  // Автосейв-курсор текущего прохождения (перезаписывается). Заголовок опционален.
  autosave: (title?: string) => Promise<void>;
  dismissChapter: () => void;
  // Правка проекта прямо в игре — общий источник истины с конструктором.
  // Мутация применяется к живому проекту (влияет на манифест следующего хода)
  // и сохраняется в IndexedDB.
  patchProject: (mutator: (p: Project) => void) => Promise<void>;
  // Правка состояния Game Master (досье/часы/адженда…) прямо в игре — обновляет
  // runtime и автосохраняется.
  patchGm: (mutator: (gm: GameMasterState) => void) => void;
  patchPhone: (mutator: (p: PhoneState) => void) => void;
  // Правка инвентаря (Batch 8 §IV) прямо в игре — добавить/переименовать/кол-во/эмодзи/удалить.
  patchInventory: (mutator: (inv: InventoryItem[]) => void) => void;
  // Гардероб: вручную задать наряд персонажа на текущую сцену (если ИИ не переоделся).
  setSceneOutfit: (characterId: string, outfit: string) => void;
  // Мессенджер телефона (Телефон 2.0): чаты (личные и групповые), контакты, фото.
  phoneTypingFrom: string | null; // id чата, в котором сейчас «печатают» ответ
  // Отправить сообщение в чат (текст и/или фото) и получить ответ ИИ.
  sendChatMessage: (chatId: string, text: string, assetId?: string) => Promise<void>;
  markChatRead: (chatId: string) => void;
  // Контакты: создать/поправить/удалить. Возвращает id созданного контакта.
  createContact: (data: Partial<PhoneContact>) => string;
  updateContact: (id: string, patch: Partial<PhoneContact>) => void;
  // forget=true — стереть и переписку (боты «забудут»); иначе чат уходит в архив.
  deleteContact: (id: string, opts?: { forget?: boolean }) => void;
  // Личный чат с контактом: находит существующий или заводит новый. Возвращает id чата.
  openDirectChat: (contactId: string) => string;
  createGroupChat: (data: {
    title: string;
    participantIds: string[];
    avatarAssetId?: string;
    groupActivity?: number;
    topic?: string;
  }) => string;
  updateChat: (chatId: string, patch: Partial<PhoneChat>) => void;
  deleteChat: (chatId: string, opts?: { forget?: boolean }) => void;
  deleteMessage: (chatId: string, messageId: string) => void;
  // Аватарка (контакт/группа/герой): генерация через image-API. Возвращает assetId.
  // Рисуется в стиле проекта, с референсом человека из CG-студии и описанием его
  // внешности — «аватарка» задаёт только кадр, а не саму внешность.
  avatarBusy: boolean;
  generateAvatar: (subject: AvatarSubject) => Promise<string | null>;
  // Догенерация фото, которые боты «прислали» в этот ход (sms_photo-бит).
  resolvePendingPhotos: () => Promise<void>;
  // Камера (Batch 7 §5): генерация селфи протагониста через image-API + отправка фото.
  cameraBusy: boolean;
  // mode: 'front' — селфи героя (с рефами), 'rear' — снимок того, что вокруг.
  takeSelfie: (userPrompt: string, mode?: 'front' | 'rear') => Promise<void>;
  // Своя картинка с устройства → в галерею телефона. Возвращает assetId.
  uploadPhonePhoto: (file: File) => Promise<string | null>;
  // Тест подключения image-API (для камеры/CG). '' = успех, иначе текст ошибки.
  testImageApi: () => Promise<string>;
  // Ручная правка баланса в «Банке» (Batch 8 §III.1) — записывает корректировку в выписку.
  setBalance: (value: number) => void;
  // Ручная правка статов прямо в игре — если ИИ пропустил изменение по сюжету.
  setStatValue: (statId: string, value: number) => void;
  setRelationshipStat: (charId: string, field: keyof RelationshipStats, value: number) => void;
  // Контакты из сканирования (Batch 8 §V): создать минимальные npc-персонажи + контакты.
  addScannedContacts: (names: string[]) => void;
  // Экспорт анкеты в проект (Batch 8 §VI.3): промоушен существующего npc по имени или новый.
  exportCharacterSheet: (sheet: GeneratedSheet, role: CharacterRole) => void;
  // Склейка дублей персонажей (patch character-registry §3.3): survivor поглощает dup.
  mergeCharacters: (survivorId: string, dupId: string) => void;
  // Правка памяти (список свёрток/саммари) прямо в игре.
  patchMemory: (mutator: (m: MemoryState) => void) => void;
  // Вернуть свёрнутый период из архива обратно в живую историю (дословно).
  restoreArchivedPeriod: (archiveIndex: number) => void;
  // Заметки для ИИ (Author's Notes) — менеджер записей; автосейв.
  setAuthorNotes: (notes: AuthorNote[]) => void;
  setOocNote: (text: string) => void;

  // Правка ленты переписки (режим классического РП). Игрок редактирует и удаляет
  // сообщения прямо в чате — в новелле для этого нет места, там ход показывается
  // битами. Обе операции меняют state.history и сразу автосохраняются.
  editHistoryMessage: (index: number, text: string) => void;
  deleteHistoryMessage: (index: number) => void;
  // Ветка от сообщения: прежняя линия уходит в чекпоинт, а игра продолжается так,
  // будто это сообщение последнее, — мир на тот момент, память без «будущего».
  branchFromMessage: (index: number) => Promise<void>;
  // Свайпы: сгенерировать ЕЩЁ один вариант последнего ответа, не выбрасывая
  // предыдущие, и переключаться между уже сгенерированными.
  /** who — от какой модели нужен вариант; пусто — решает движок. */
  addSwipe: (who?: 'main' | 'standin') => Promise<void>;
  setSwipe: (index: number) => Promise<void>;
  // ИЛЛЮСТРАЦИИ В РП (см. ai/illustrations.ts). prompt — свой текст для художника
  // (правка в карточке); без него промпт собирает воркер CG-студии.
  // key — своя ячейка (иллюстрация по просьбе к сообщению), recent — текст, по
  // которому рисовать (по умолчанию — последний ответ).
  drawIllustration: (caption: string, opts?: { prompt?: string; key?: string; recent?: string }) => Promise<void>;
  /** Свернуть память сейчас (кнопка): сразу, даже если прошлая свёртка не удалась. */
  foldMemoryNow: () => Promise<FoldOutcome>;
  removeIllustration: (caption: string, key?: string) => Promise<void>;
  illustrationToGallery: (caption: string, key?: string) => Promise<void>;
}

// Сколько последних автосейвов хранить в кольце (история для отката, если прогресс
// слетел). Каждый ход пишется один автоснимок; старые вытесняются.
const AUTOSNAP_MAX = 15;

// Монотонный аллокатор числовых слотов для новых записей (курсоры новых прохождений,
// чекпоинты). Строго возрастающий, не пересекается с легаси-слотами 0..10.
let slotSeq = 0;
function nextSlot(): number {
  slotSeq = Math.max(Date.now(), slotSeq + 1);
  return slotSeq;
}

// Кого рисуем на аватарке: человека (с рефом и описанием) или группу (символ).
export interface AvatarSubject {
  kind: 'person' | 'group';
  name: string;
  /** id, по которому в CG-студии закреплены референсы (персонаж/реестр/контакт). */
  personId?: string;
  /** Своё описание; для группы — о чём чат. Пусто → берём из карточки/досье. */
  description?: string;
}

// Снимок вида сцены, к которому откатываемся при отмене/ошибке хода.
type PrevView = Pick<PlayerStore, 'visibleBeats' | 'queue' | 'phase' | 'choices' | 'cg'>;

// Состояние ДО применения последнего хода — база для реролла. Реролл обязан
// откатывать ВЕСЬ ход, а не только историю: иначе статы, инвентарь, деньги, часы,
// досье GM и счётчик свёртки от отклонённого варианта остаются применёнными, а
// новый ход накладывается поверх — состояние уплывает (двойные списания, «уже
// был в Нью-Йорке, а после реролла снова в Китае»). Живёт только в памяти
// вкладки: после перезагрузки честно откатываемся хотя бы по истории.
// ПРАВКИ ИГРОКА, КОТОРЫЕ ХОД НЕ ВПРАВЕ ОТКАТЫВАТЬ.
//
// Ход пересобирает состояние мира целиком из снимка, снятого ДО запроса, — так и
// должно быть — часы, досье, статы и память принадлежат ходу. Но OOC-записка и
// авторские заметки принадлежат ИГРОКУ, а не ходу: их правят между ходами и,
// главное, ПОКА ХОД ИДЁТ. Отредактировал записку, дожидаясь ответа, — и ответ,
// приехав, возвращал её к тому, что было в снимке. Со стороны это выглядит как
// «записка сама откатывается к первой версии», причём ровно после каждого хода.
//
// То же самое при перегенерации и переключении вариантов: там состояние
// восстанавливается из preTurnState, и записка откатывалась вместе с ним.
function carryPlayerEdits(next: RuntimeState, live: RuntimeState | null): RuntimeState {
  if (!live) return next;
  return { ...next, oocNote: live.oocNote, authorNotes: live.authorNotes };
}

// ПАМЯТЬ ТОЖЕ МЕНЯЕТСЯ, ПОКА ХОД ИДЁТ. Ход собирается из снимка состояния на
// момент отправки, а за время генерации в живом состоянии могли появиться:
// результат фоновой свёртки (глава, снапшот, кусок архива, срез истории), главы
// из сборки по архиву, правки меморибука и ленты эволюции. Приезжая, ход затирал
// всё это снимком — глава, собранная за минуту ожидания, пропадала бесследно.
// Поэтому поля, которыми владеет память, берём из ЖИВОГО состояния, а от хода —
// только его собственное (факты, вехи, счётчик до свёртки). То же при реролле и
// переключении вариантов: снимок откатывает ход, но не отменяет сделанное памятью.
function carryEngineMemory(next: RuntimeState, base: RuntimeState, live: RuntimeState | null): RuntimeState {
  if (!live || live.memory === base.memory) return next;
  const lm = live.memory;
  const bm = base.memory;
  const nm = next.memory;
  const folded = Math.max(0, lm.foldedMsgCount - bm.foldedMsgCount);
  const baseIds = new Set(bm.memorybook.map((e) => e.id));
  const liveIds = new Set(lm.memorybook.map((e) => e.id));
  // Что добавил сам этот ход (веха CG-момента).
  const turnAdds = nm.memorybook.filter((e) => !baseIds.has(e.id) && !liveIds.has(e.id));
  // Вехи отклонённого варианта (реролл): созданы ходом после снимка — не переносим.
  const liveBook = lm.memorybook.filter(
    (e) => !(e.source === 'auto' && e.kind === 'event' && !baseIds.has(e.id) && e.turn > base.turnCount)
  );
  return {
    ...next,
    history: folded > 0 ? next.history.slice(folded) : next.history,
    memory: {
      ...nm,
      memorybook: [...liveBook, ...turnAdds],
      arcs: lm.arcs,
      chronicle: lm.chronicle,
      storyState: lm.storyState,
      storyStateAtTurn: lm.storyStateAtTurn,
      rawArchive: lm.rawArchive,
      foldedMsgCount: lm.foldedMsgCount,
      liveSummary: lm.liveSummary,
      messagesSinceSummary: folded > 0 ? lm.messagesSinceSummary + 2 : nm.messagesSinceSummary,
    },
  };
}

let preTurnState: { move: string; state: RuntimeState } | null = null;

// Счётчик линий: растёт при откате хвоста и ветке. Фоновая свёртка, начатая на
// прежней линии, сворачивала сообщения, которых в новой уже нет, — её результат
// по этому счётчику отбрасывается.
let lineEpoch = 0;

// Состояние, в котором сообщение anchor последнее. Мир — из снимка этого
// сообщения; нет его — из ближайшего более раннего; нет и того — текущий с
// подчисткой (см. branchState). Ответ модели снимка не имеет только у хода,
// сыгранного до появления снимков.
async function rebuildAt(project: Project, live: RuntimeState, anchor: number): Promise<BranchResult> {
  let precision: 'exact' | 'earlier' = 'exact';
  for (let i = anchor; i >= 0 && i >= anchor - 80; i--) {
    const m = live.history[i];
    // Реплика игрока мир не меняет: снимок ответа перед ней — всё ещё точный.
    if (m.role !== 'assistant') continue;
    const snap = await getTurnState(project.id, m.id);
    if (snap) return branchState(live, anchor, { state: normalizeRuntimeState(snap, project), precision });
    precision = 'earlier';
  }
  return branchState(live, anchor, null);
}

// Состояние ровно перед ходом, ответ на который стоит последним, — для реролла и
// вариантов, когда снимка в памяти вкладки нет (перезагрузка, откат хвоста).
// null — снимков нет и честно откатить мир нечем.
async function preTurnFromLedger(project: Project, state: RuntimeState): Promise<RuntimeState | null> {
  const anchor = state.history.length - 3; // ответ перед репликой игрока
  if (anchor < 0) return null;
  const res = await rebuildAt(project, state, anchor);
  return res.precision === 'none' ? null : res.state;
}

// Текущая генерация в полёте (для «Отменить»/регенерации). Модульная переменная, а не
// поле стора — чтобы не гонять ре-рендеры и не сериализовать в сейв.
// `prevView` держим здесь же, чтобы cancel() мог откатить UI МГНОВЕННО, не дожидаясь,
// пока прервётся сеть и раскрутится промис. `handled` = вид уже восстановлен
// (оптимистичная отмена) или ход вытеснен новым — тогда catch/успех его не трогают.
interface InFlight {
  controller: AbortController;
  prevView: PrevView;
  handled: boolean;
}
let inFlight: InFlight | null = null;

// Свёртка памяти идёт В ФОНЕ, уже после того как ход показан игроку: это отдельный
// запрос к модели с большим входом и потолком ответа в 8000 токенов, и раньше
// игрок ждал его вместе со своим ходом (16 секунд превращались в полторы минуты).
// Флаг не даёт запустить вторую свёртку поверх идущей.
let compressing = false;

export type FoldOutcome =
  | { status: 'folded'; count: number }
  | { status: 'nothing' }
  | { status: 'failed' }
  | { status: 'busy' };

async function compressInBackground(
  get: () => PlayerStore,
  set: (partial: Partial<PlayerStore>) => void,
  force: boolean
): Promise<FoldOutcome> {
  if (compressing) return { status: 'busy' };
  const st = get();
  const project = st.project;
  const snapshot = st.state;
  if (!project || !snapshot) return { status: 'nothing' };
  compressing = true;
  const failedBefore = lastFoldFailureTurn(project.id);
  const t0 = Date.now();
  const epoch = lineEpoch;
  try {
    const before = snapshot.history.length;
    const result = await maybeCompress(project, snapshot, force);
    if (epoch !== lineEpoch) {
      logEvent('info', 'memory', 'Свёртка с прежней линии отброшена: был откат или ветка');
      return { status: 'nothing' };
    }
    const folded = before - result.history.length;
    if (!folded && result.memory === snapshot.memory) {
      // Ничего не свернулось: либо не потребовалось, либо запрос свёртки упал
      // (maybeCompress сам показал ошибку и запомнил ход неудачи).
      const failedNow = lastFoldFailureTurn(project.id);
      return failedNow !== null && failedNow !== failedBefore ? { status: 'failed' } : { status: 'nothing' };
    }
    // Пока шла свёртка, игрок мог сделать ещё ход. Сворачивание УДАЛЯЕТ сообщения
    // ТОЛЬКО С НАЧАЛА истории, а новые ходы приписываются в конец — поэтому к
    // текущему состоянию применяем ровно то же: срезаем свёрнутые с начала и берём
    // обновлённую память. Иначе фоновая свёртка затёрла бы ход, сделанный за это время.
    const cur = get().state;
    if (!cur) return { status: 'nothing' };
    const addedSince = cur.memory.messagesSinceSummary - snapshot.memory.messagesSinceSummary;
    set({ state: applyFold(cur, folded, result.memory, snapshot.memory, addedSince) });
    if (folded) {
      logEvent('info', 'memory', `Свёртка в фоне заняла ${Math.round((Date.now() - t0) / 1000)} с — ход игрока её не ждал`);
      void get().autosave();
    }
    return { status: 'folded', count: folded };
  } catch (e) {
    logEvent('error', 'memory', 'Фоновая свёртка памяти не удалась: ' + (e as Error).message);
    return { status: 'failed' };
  } finally {
    compressing = false;
  }
}

export const usePlayerStore = create<PlayerStore>((set, get) => ({
  project: null,
  state: null,
  queue: [],
  visibleBeats: [],
  phase: 'beats',
  pendingMove: null,
  streamingText: null,
  thinkingText: null,
  choices: [],
  cg: null,
  chapterTitle: null,
  loading: true,
  thinking: false,
  error: null,
  statFlash: [],
  draft: '',
  playthroughId: LEGACY_PLAYTHROUGH,
  playthroughLabel: '',
  playthroughCreatedAt: undefined,
  autosaveSlot: 0,
  currentCheckpointId: undefined,
  autosnapRing: [],
  phoneTypingFrom: null,
  cameraBusy: false,
  avatarBusy: false,

  setDraft(t) {
    set({ draft: t });
  },

  async foldMemoryNow() {
    resetFoldBackoff();
    return compressInBackground(get, set, true);
  },

  cancel() {
    const cur = inFlight;
    if (!cur) return;
    // Оптимистично: возвращаем прошлый вид сцены СРАЗУ (не ждём обрыва сети/раскрутки
    // промиса). Помечаем ход обработанным, чтобы его catch не перезаписал UI повторно.
    cur.handled = true;
    set({ thinking: false, error: null, pendingMove: null, streamingText: null, thinkingText: null, ...cur.prevView });
    // Реальный обрыв сетевого запроса — в фоне.
    cur.controller.abort();
  },

  async continuePlaythrough(projectId) {
    set({ loading: true, error: null });
    const project = await getProject(projectId);
    if (!project) {
      set({ loading: false, error: 'Проект не найден' });
      return false;
    }
    const info = await activePlaythrough(projectId);
    const save = info?.autosave || info?.checkpoints[info.checkpoints.length - 1];
    if (!info || !save) {
      set({ loading: false });
      return false;
    }
    applyResumedSave(set, project, info, save);
    set({ loading: false });
    return true;
  },

  async newPlaythrough(projectId, opts, protagonistName = '') {
    set({ loading: true, error: null });
    const project = await getProject(projectId);
    if (!project) {
      set({ loading: false, error: 'Проект не найден' });
      return;
    }
    const existing = await listPlaythroughs(projectId);
    if (opts.wipe) await deleteAllPlaythroughs(projectId);
    const id = uid('pt');
    const createdAt = Date.now();
    const label = opts.label?.trim() || `Прохождение ${opts.wipe ? 1 : existing.length + 1}`;
    const state = initialRuntimeState(project, protagonistName);
    set({
      project,
      state,
      loading: false,
      queue: [],
      visibleBeats: [],
      choices: [],
      cg: null,
      playthroughId: id,
      playthroughLabel: label,
      playthroughCreatedAt: createdAt,
      autosaveSlot: nextSlot(),
      currentCheckpointId: undefined,
      autosnapRing: [],
    });
    // Стартовая сцена (макросы раскрываются).
    const opening = expandMacros(project.lore.openingScene, { project, state }).trim();

    // В РП стартовая сцена — ЭТО САМО ПЕРВОЕ СООБЩЕНИЕ, дословно то, что автор
    // написал в проекте. Ровно как first_mes у карточки в Таверне.
    //
    // Раньше она уходила модели директивой «[GAME START] …», и модель по ней
    // СОЧИНЯЛА открытие. Получалось не то, что задумал автор: текст каждый раз
    // выходил другой, а по ощущению — будто ИИ отвечает на сообщение игрока,
    // которого тот не писал. Здесь генерировать нечего: сцена уже написана,
    // её надо просто показать и ждать хода игрока.
    if (normalizeNarrativeMode(project.mode) === 'rp') {
      // Сцены нет — лента открывается пустой, первым пишет игрок. Прохождение
      // всё равно сохраняем: иначе оно жило бы только до перезагрузки вкладки.
      if (opening) {
        set({
          state: { ...state, history: [{ role: 'assistant', content: opening }] },
          phase: 'beats',
          visibleBeats: [],
          queue: [],
        });
      }
      await get().autosave();
      return;
    }

    await runAndApply(set, get, project, state, `[GAME START] ${opening}`.trim());
  },

  async resumeSave(projectId, save) {
    set({ loading: true, error: null });
    const project = await getProject(projectId);
    if (!project) {
      set({ loading: false, error: 'Проект не найден' });
      return;
    }
    const infos = await listPlaythroughs(projectId);
    const info = infos.find((i) => i.id === (save.playthroughId || LEGACY_PLAYTHROUGH)) || null;
    applyResumedSave(set, project, info, save);
    set({ loading: false });
  },

  async createCheckpoint(name) {
    const { project, state, playthroughId, playthroughLabel, playthroughCreatedAt, currentCheckpointId } = get();
    if (!project || !state) return;
    const snapshot: RuntimeState = JSON.parse(JSON.stringify(state));
    const cpId = uid('cp');
    const title = name?.trim() || `Чекпоинт · ход ${state.turnCount}`;
    const save: SaveSlot = {
      slot: nextSlot(),
      projectId: project.id,
      savedAt: Date.now(),
      title,
      state: snapshot,
      kind: 'checkpoint',
      playthroughId,
      playthroughLabel,
      playthroughCreatedAt,
      checkpointId: cpId,
      parentCheckpointId: currentCheckpointId,
      branchName: title,
    };
    await putSave(save);
    // Дальнейшая линия считается форкнутой от этого чекпоинта (для родословной).
    set({ currentCheckpointId: cpId });
    logEvent('info', 'save', `Чекпоинт создан: «${title}» (ход ${state.turnCount})`);
  },

  async renameCheckpoint(slot, name) {
    const { project } = get();
    if (!project) return;
    const infos = await listPlaythroughs(project.id);
    for (const info of infos) {
      const cp = info.checkpoints.find((c) => c.slot === slot);
      if (cp) {
        await putSave({ ...cp, title: name, branchName: name, savedAt: cp.savedAt });
        return;
      }
    }
  },

  async deleteCheckpoint(slot) {
    const { project } = get();
    if (!project) return;
    await deleteSave(project.id, slot);
  },

  advance() {
    const { queue, visibleBeats, phase } = get();
    if (phase !== 'beats') return;
    if (queue.length === 0) {
      // Last beat already shown — reveal choices.
      set({ phase: 'choices' });
      return;
    }
    const [next, ...rest] = queue;
    set({ queue: rest, visibleBeats: [...visibleBeats, next] });
    // Мид-турн смена музыки: этот бит принёс новое настроение (Batch 6 §1).
    const proj = get().project;
    if (proj && 'mood' in next && next.mood) switchMood(proj, next.mood);
  },

  async choose(choice) {
    const { state, project } = get();
    if (!state || !project) return;
    // Стоимость платного выбора списывает ДВИЖОК (авторитетно, оптимистично). Модели
    // передаём пометку, что списание уже сделано — иначе она нередко списывает его
    // повторно через statChanges (двойная оплата).
    let move = `[CHOICE] ${choice.text}`;
    // Списание — на КОПИИ состояния, а не в живом. Живое уходит в снимок мира под
    // прошлым ответом (откат, «Играть отсюда»), и списанные деньги оказались бы там:
    // удалил платный ход — а деньги не вернулись.
    let base: RuntimeState = state;
    if (choice.cost) {
      const cur = state.statValues[choice.cost.statId] ?? 0;
      if (cur < choice.cost.amount) {
        set({ error: 'Недостаточно ресурса для этого выбора.' });
        return;
      }
      base = { ...state, statValues: { ...state.statValues, [choice.cost.statId]: cur - choice.cost.amount } };
      const isPhoneCost = choice.cost.statId === PHONE_BALANCE_STAT;
      const statName = isPhoneCost
        ? project.phone?.currencyName || '$'
        : project.stats.find((s) => s.id === choice.cost!.statId)?.name || choice.cost!.statId;
      move += `\n[COST ALREADY CHARGED BY ENGINE: -${choice.cost.amount} ${statName} — do NOT include this in statChanges]`;
      // Платный выбор за баланс телефона автоматически создаёт транзакцию-выписку
      // (ревизия блока 6 §2) — без отдельного beat от ИИ.
      if (isPhoneCost && base.phone) {
        base.phone = {
          ...base.phone,
          transactions: [
            ...base.phone.transactions,
            {
              amount: -choice.cost.amount,
              reason: choice.text.replace(/[*_`]/g, '').slice(0, 60),
              item: choice.text.replace(/[*_`]/g, '').slice(0, 60),
              at: Date.now(),
            },
          ],
        };
      }
    }
    // Выбор кнопкой → ИИ разворачивает его в реплику/действие героя (Блок B.1).
    await runAndApply(set, get, project, base, move);
  },

  async continueStory() {
    const { state, project } = get();
    if (!state || !project) return;
    // Последней стоит реплика игрока без ответа (ответ удалили) — ▶ отвечает на
    // неё, а не добавляет «[CONTINUE]» второй репликой подряд.
    if (state.history[state.history.length - 1]?.role === 'user') {
      await answerDanglingMove(set, get, project, state);
      return;
    }
    // Игрок продвигает историю без реплики (Блок I.1) — мир движется сам.
    await runAndApply(set, get, project, state, '[CONTINUE]');
  },

  async submitFreeInput(text) {
    const { state, project } = get();
    if (!state || !project || !text.trim()) return;

    // Слэш-команды (Блок B.3). Обработанная команда очищает черновик ввода.
    const slash = parseSlash(text, project);
    switch (slash.kind) {
      case 'none':
        break;
      case 'regen':
        set({ draft: '' });
        await get().regenerate();
        return;
      case 'mute':
        toggleMute();
        set({ draft: '' });
        return;
      case 'help':
        set({ error: SLASH_HELP, draft: '' });
        return;
      case 'setBackground':
        usePlayerStore.setState((st) => ({
          state: st.state ? { ...st.state, currentBackgroundId: slash.assetId } : st.state,
          draft: '',
        }));
        await get().autosave();
        return;
      case 'move': {
        const ok = await runAndApply(set, get, project, state, slash.text);
        if (ok) set({ draft: '' });
        return;
      }
      // Событие ПРЯМО СЕЙЧАС. Текст после команды (если он есть) — обычный дословный
      // ход героя, просто в этот ход гарантированно вплетается событие; без текста
      // сцена просто продолжается, как по кнопке «дальше».
      case 'event': {
        const move = slash.text.trim() ? `[VERBATIM] ${slash.text.trim()}` : '[CONTINUE]';
        const ok = await runAndApply(
          set,
          get,
          project,
          state,
          move,
          undefined,
          undefined,
          slash.type ?? true
        );
        if (ok) set({ draft: '' });
        return;
      }
    }

    // Обычный ввод — ДОСЛОВНАЯ реплика героя (Блок B.2): ИИ не пишет за протагониста.
    // Черновик очищаем ТОЛЬКО при успехе — при ошибке/отмене ввод остаётся в строке.
    const ok = await runAndApply(set, get, project, state, `[VERBATIM] ${text.trim()}`);
    if (ok) set({ draft: '' });
  },

  async regenerate() {
    const { project } = get();
    const state = get().state;
    if (!project || !state) return;
    const hist = state.history;
    // Последней стоит реплика игрока (ответ на неё удалили) — отвечаем на неё.
    if (hist[hist.length - 1]?.role === 'user') {
      await answerDanglingMove(set, get, project, state);
      return;
    }
    // Roll back the last exchange from history and replay the same player move.
    if (hist.length < 2) return;
    const lastMove = hist[hist.length - 2];
    // Отклонённый вариант передаём движку: без него реролл возвращал то же самое
    // (контекст не изменился), и «нежелательное событие» повторялось раз за разом.
    // Но если реплику игрока переписали, это уже ответ на другой ход: старый текст
    // тянул бы модель к уже отменённым событиям.
    const lastReply = hist[hist.length - 1];
    const rejected = lastReply?.moveEdited ? undefined : lastReply?.content;
    // ПОЛНЫЙ откат хода. Снимок есть — берём его: он снимает ВСЕ последствия
    // отклонённого варианта (статы, деньги, инвентарь, часы/локация GM, реестр,
    // память, счётчик свёртки). Снимка нет (перезагрузили вкладку) — откатываем
    // хотя бы историю, как раньше, и предупреждаем в логе.
    const snap =
      preTurnState && preTurnState.move === lastMove.content
        ? preTurnState.state
        : await preTurnFromLedger(project, state);
    if (!snap) {
      logEvent(
        'warn',
        'turn',
        'Реролл без снимка состояния (ход сыгран до обновления): откатываю только историю — ' +
          'статы/инвентарь/часы от прошлой версии хода могли остаться применёнными.'
      );
    }
    const rolledBack: RuntimeState = carryPlayerEdits(
      snap ? JSON.parse(JSON.stringify(snap)) : { ...state, history: hist.slice(0, -2) },
      state
    );
    await runAndApply(set, get, project, rolledBack, lastMove.content, rejected);
  },

  editHistoryMessage(index, text) {
    const st = get().state;
    if (!st || index < 0 || index >= st.history.length) return;
    const edited = st.history[index];
    const history = st.history.map((m, i) => {
      if (i === index) return { ...m, content: text };
      // Переписали реплику игрока — ответ после неё отвечал на старый текст.
      if (i === index + 1 && edited.role === 'user' && m.role === 'assistant' && text !== edited.content)
        return { ...m, moveEdited: true };
      return m;
    });
    set({ state: { ...st, history } });
    void get().autosave();
  },

  deleteHistoryMessage(index) {
    const { project } = get();
    const st = get().state;
    if (!st || index < 0 || index >= st.history.length) return;
    const isTail = index === st.history.length - 1;
    const history = st.history.filter((_, i) => i !== index);
    // Счётчик «сколько сообщений накопилось с прошлой свёртки» считает ровно эти
    // сообщения. Не уменьшить его — и свёртка сработает раньше срока, на воздухе.
    const memory = {
      ...st.memory,
      messagesSinceSummary: Math.max(0, st.memory.messagesSinceSummary - 1),
    };
    const trimmed: RuntimeState = { ...st, history, memory };
    // Кнопки выбора принадлежали удалённому ответу — убираем сразу.
    set({ state: trimmed, ...(isTail ? { choices: [] } : {}) });
    if (!isTail || !project || !history.length) {
      void get().autosave();
      return;
    }
    // Удалён ПОСЛЕДНИЙ: мир откатываем к новому последнему сообщению — иначе часы,
    // досье и статы остаются от вырезанного хода. Автосейв — только ПОСЛЕ отката:
    // он перезаписывает снимок последнего сообщения, и мир «из будущего» лёг бы
    // в снимок как настоящий.
    lineEpoch++;
    preTurnState = null;
    void (async () => {
      const res = await rebuildAt(project, trimmed, history.length - 1);
      // Пока искали снимок, удалили ещё одно — тот вызов откатит сам.
      if (get().state !== trimmed) return;
      // Кнопки — от нового последнего ответа (из снимка мира, где хранится его ход).
      const last = history[history.length - 1];
      set({
        state: carryPlayerEdits(res.state, get().state),
        choices: last?.role === 'assistant' ? res.state.lastTurn?.choices ?? [] : [],
      });
      if (res.precision === 'none') {
        logEvent('warn', 'turn', 'Откат без снимка мира (ход сыгран до обновления): главы и телефон подчищены, часы/досье/статы проверьте в Game Master');
      } else {
        logEvent('info', 'turn', `Мир откатан к сообщению ${history.length} (ход ${res.cutTurn})`);
      }
      await get().autosave();
    })();
  },

  async branchFromMessage(index) {
    const { project } = get();
    let live = get().state;
    if (!project || !live || index < 0 || index >= live.history.length) return;
    const msg = live.history[index];
    // От реплики игрока: мир — на ответе перед ней, а сама реплика уходит в строку
    // ввода, чтобы её можно было отправить заново или переписать.
    const anchor = msg.role === 'user' ? index - 1 : index;
    const draft = msg.role === 'user' ? msg.content : '';
    if (anchor < 0) {
      pushToast('info', 'Перед этой репликой нет ни одного ответа — начните новое прохождение.');
      return;
    }
    if (anchor === live.history.length - 1 && !draft) {
      pushToast('info', 'Это и так последнее сообщение — играйте дальше.');
      return;
    }
    if (inFlight) get().cancel();
    // Сборка глав могла описывать вырезаемый кусок — останавливаем и отменяем.
    const cj = await import('./chapterJob');
    const job = cj.useChapterJob.getState();
    if (job.running && job.jobId) cj.cancelChapterJob(job.jobId);
    lineEpoch++;
    live = get().state!;
    const cpName = `До ветки от сообщения ${index + 1} · ход ${live.turnCount}`;
    await get().createCheckpoint(cpName);
    const res = await rebuildAt(project, live, anchor);
    set({
      state: carryPlayerEdits(res.state, get().state),
      draft,
      visibleBeats: [],
      queue: [],
      phase: 'choices',
      choices: draft ? [] : res.state.lastTurn?.choices ?? [],
      cg: null,
      pendingMove: null,
      error: null,
      streamingText: null,
      thinkingText: null,
      statFlash: [],
    });
    preTurnState = null;
    await get().autosave(`Ветка от сообщения ${index + 1}`);
    const where =
      res.precision === 'exact'
        ? 'мир восстановлен на момент этого сообщения'
        : res.precision === 'earlier'
          ? 'точного снимка нет — мир взят с чуть более раннего сообщения'
          : 'снимка мира нет (ход сыгран до обновления): главы и телефон подчищены, часы, досье и статы проверьте в Game Master';
    pushToast(
      res.precision === 'none' ? 'info' : 'success',
      `⑂ Ветка от сообщения ${index + 1}: ${where}. Прежняя линия — в чекпоинте «${cpName}».`
    );
  },

  // ЕЩЁ ОДИН ВАРИАНТ последнего ответа. От реролла отличается ровно тем, что
  // предыдущий вариант не выбрасывается: оба остаются, между ними можно ходить.
  async addSwipe(who) {
    const { project } = get();
    const state = get().state;
    if (!project || !state) return;
    // В новелле свайпов нет: там ход — это биты, спрайты и выборы, и «пролистать»
    // его как реплику в чате не выйдет. Обычный реролл работает как работал.
    if (normalizeNarrativeMode(project.mode) !== 'rp') {
      await get().regenerate();
      return;
    }
    const hist = state.history;
    if (!hist.length) return;
    const last = hist[hist.length - 1];
    if (last.role !== 'assistant') return;
    // Стартовая сцена вариантов не имеет и иметь не может: это АВТОРСКИЙ текст,
    // дословно взятый из проекта, а не сочинение модели. Перегенерировать нечего —
    // «другой вариант» здесь означал бы выдумать вместо автора.
    if (hist.length === 1) {
      logEvent(
        'info',
        'turn',
        'Стартовая сцена написана автором и вариантов не имеет — менять её нужно в проекте (Лор → Стартовая сцена).'
      );
      return;
    }
    const lastMove = hist[hist.length - 2]?.content;
    if (lastMove === undefined) return;
    // Реплику игрока переписали: прежние варианты отвечали на старый текст. Это
    // новый ответ, а не ещё один вариант — без старого текста и без старых свайпов.
    if (last.moveEdited) {
      const snapE = await preTurnFromLedger(project, state);
      const baseE: RuntimeState = carryPlayerEdits(
        snapE ? JSON.parse(JSON.stringify(snapE)) : { ...state, history: hist.slice(0, -2) },
        state
      );
      await runAndApply(set, get, project, baseE, lastMove, undefined, undefined, undefined, who);
      return;
    }
    // Копим варианты. У ответа, сгенерированного до появления свайпов, списка нет —
    // тогда первым вариантом считаем его самого.
    const keep = last.swipes?.length ? [...last.swipes] : [last.content];
    const by = last.swipeBy ?? keep.map((_, i) => (i === (last.swipe ?? 0) ? last.writer ?? null : null));
    const snap =
      preTurnState && preTurnState.move === lastMove ? preTurnState.state : await preTurnFromLedger(project, state);
    if (!snap) {
      logEvent(
        'warn',
        'turn',
        'Новый вариант без снимка состояния (ход сыгран до обновления): откатываю только историю — ' +
          'часы и досье от прошлого варианта могли остаться применёнными.'
      );
    }
    const rolledBack: RuntimeState = carryPlayerEdits(
      snap ? JSON.parse(JSON.stringify(snap)) : { ...state, history: hist.slice(0, -2) },
      state
    );
    await runAndApply(set, get, project, rolledBack, lastMove, last.content, { texts: keep, by }, undefined, who);
  },

  // Переключение на уже сгенерированный вариант. Не просто подмена текста: вариант
  // хранится сырым, вместе со своей сводкой мира, поэтому состояние пересобирается
  // из дохода снимка — иначе часы и досье остались бы от соседнего варианта.
  async setSwipe(index) {
    const { project } = get();
    const state = get().state;
    if (!project || !state) return;
    const hist = state.history;
    const li = hist.length - 1;
    const last = hist[li];
    if (!last || last.role !== 'assistant' || !last.swipes?.length) return;
    if (index < 0 || index >= last.swipes.length || index === (last.swipe ?? 0)) return;

    const ps = getPresetSettings();
    const rp = parseRpResponse(last.swipes[index], {
      userName: protagonistName(project, state),
      guard: ps.impersonationGuard,
    });
    if (!rp.prose.trim()) return;
    // У стартовой сцены вариантов нет по построению (см. addSwipe), так что
    // li === 0 сюда не доходит; берём ход, стоящий перед ответом.
    const move = hist[li - 1]?.content ?? '';
    const snap = preTurnState && preTurnState.move === move ? preTurnState.state : await preTurnFromLedger(project, state);

    if (!snap) {
      // Снимка нет (перезагружали вкладку) — честно меняем только текст и говорим
      // об этом в лог. Подделывать откат состояния хуже, чем не делать его.
      logEvent(
        'warn',
        'turn',
        'Переключение варианта без снимка состояния: меняю только текст ответа, ' +
          'часы и досье остаются от текущего варианта.'
      );
      const h = [...hist];
      h[li] = { ...last, content: last.swipes[index], swipe: index, writer: last.swipeBy?.[index] ?? undefined };
      set({ state: { ...state, history: h } });
      void get().autosave();
      return;
    }

    const base: RuntimeState = carryPlayerEdits(JSON.parse(JSON.stringify(snap)), state);
    const choiceCfg = choiceModeOf(project);
    const turn = rpTurn(base, rp.prose, rp.worldState, choiceCfg ? validateChoices(rp.choices, project, choiceCfg) : []);
    const applied = await applyTurn(project, base, move, turn, last.swipes[index], {});
    const next = carryEngineMemory(applied.state, base, get().state);
    const h = [...next.history];
    h[h.length - 1] = { ...h[h.length - 1], swipes: last.swipes, swipe: index, swipeBy: last.swipeBy, writer: last.swipeBy?.[index] ?? undefined };
    const [first, ...rest] = turn.beats;
    set({
      state: { ...next, history: h },
      queue: rest,
      visibleBeats: first ? [first] : [],
      phase: 'beats',
      choices: turn.choices,
      error: null,
    });
    void get().autosave();
  },

  clearError() {
    set({ error: null });
  },

  async drawIllustration(caption, opts) {
    const { project, state } = get();
    if (!project || !state) return;
    const key = opts?.key || illustrationKey(caption);
    const prev = project.imageGen?.illustrations?.[key];
    if (prev?.status === 'drawing') return;
    const patchRec = (rec: Partial<NonNullable<typeof prev>> | null) =>
      get().patchProject((p) => {
        const ig = p.imageGen ?? defaultImageGenConfig();
        const map = { ...(ig.illustrations || {}) };
        if (rec === null) delete map[key];
        else map[key] = { ...map[key], caption, at: map[key]?.at ?? Date.now(), ...rec } as NonNullable<typeof prev>;
        p.imageGen = { ...ig, illustrations: map };
      });
    await patchRec({ status: 'drawing', error: undefined });
    const t0 = Date.now();
    try {
      const { blob, prompt, blockOutput } = await paintIllustration(project, state, caption, { prompt: opts?.prompt, recent: opts?.recent });
      const blobKey = uid('blob');
      await putAsset(blobKey, blob);
      const asset: AssetMeta = {
        id: uid('ill'),
        // 'icon', а не 'cg': кат-сцены уходят модели списком ассетов, и подписи
        // иллюстраций (а с ними и прошлые метки) ехали бы в каждый запрос.
        type: 'icon',
        name: `Иллюстрация: ${(caption || 'по просьбе').slice(0, 40)}`,
        generated: true,
        blobKey,
        mime: blob.type || 'image/png',
      };
      // Прежняя картинка (перерисовка) уходит — если её не сохранили в галерею.
      const old = prev?.assetId;
      await get().patchProject((p) => {
        const ig = p.imageGen ?? defaultImageGenConfig();
        p.assets.push(asset);
        if (old && !ig.gallery.includes(old)) {
          const a = p.assets.find((x) => x.id === old);
          p.assets = p.assets.filter((x) => x.id !== old);
          if (a) void deleteAsset(a.blobKey);
        }
        p.imageGen = {
          ...(blockOutput ? pushBlockOutput(ig, blockOutput.blockId, blockOutput.output) : ig),
          illustrations: { ...(ig.illustrations || {}), [key]: { caption, status: 'done', assetId: asset.id, prompt, at: Date.now() } },
        };
      });
      logEvent('info', 'image', `Иллюстрация нарисована за ${Math.round((Date.now() - t0) / 1000)} с: «${(caption || 'по просьбе').slice(0, 60)}»`, prompt);
    } catch (e) {
      const msg = (e as Error).message;
      // Перерисовка не удалась — прежняя картинка остаётся.
      await patchRec(prev?.assetId ? { status: 'done', error: undefined } : { status: 'error', error: msg });
      logEvent('error', 'image', 'Иллюстрация не нарисована: ' + msg);
      if (prev?.assetId) pushToast('error', 'Не удалось перерисовать: ' + msg);
    }
  },

  async removeIllustration(caption, k) {
    const project = get().project;
    if (!project) return;
    const key = k || illustrationKey(caption);
    await get().patchProject((p) => {
      const ig = p.imageGen ?? defaultImageGenConfig();
      const rec = ig.illustrations?.[key];
      const map = { ...(ig.illustrations || {}) };
      delete map[key];
      if (rec?.assetId && !ig.gallery.includes(rec.assetId)) {
        const a = p.assets.find((x) => x.id === rec.assetId);
        p.assets = p.assets.filter((x) => x.id !== rec.assetId);
        if (a) void deleteAsset(a.blobKey);
      }
      p.imageGen = { ...ig, illustrations: map };
    });
  },

  async illustrationToGallery(caption, k) {
    const rec = get().project?.imageGen?.illustrations?.[k || illustrationKey(caption)];
    if (!rec?.assetId) return;
    await get().patchProject((p) => {
      const ig = p.imageGen ?? defaultImageGenConfig();
      if (!ig.gallery.includes(rec.assetId!)) p.imageGen = { ...ig, gallery: [...ig.gallery, rec.assetId!] };
    });
    pushToast('success', 'Иллюстрация сохранена в галерею');
  },

  async autosave(title) {
    // id сообщениям — до всего остального: по ним лежат снимки мира для отката.
    const raw = get().state;
    if (raw) {
      const withIds = withMessageIds(raw);
      if (withIds !== raw) set({ state: withIds });
    }
    const { project, state, autosaveSlot, playthroughId, playthroughLabel, playthroughCreatedAt, currentCheckpointId, autosnapRing } = get();
    if (!project || !state) return;
    // Снимок мира под последним ответом: пока он последний, каждый автосейв его
    // обновляет (ход, правки Game Master, телефон между ходами).
    const lastMsg = state.history[state.history.length - 1];
    if (lastMsg?.role === 'assistant' && lastMsg.id) void putTurnState(project.id, lastMsg.id, state);
    // Глубокий снимок на момент сохранения — чтобы последующие мутации живого
    // состояния (напр. списание стоимости выбора) не могли задним числом исказить
    // уже отданный на запись сейв.
    const snapshot: RuntimeState = JSON.parse(JSON.stringify(state));
    const savedAt = Date.now();
    const meta = {
      projectId: project.id,
      playthroughId,
      playthroughLabel,
      playthroughCreatedAt,
      parentCheckpointId: currentCheckpointId,
    };
    // 1) Курсор «последнее состояние» (для «Продолжить») — фиксированный слот.
    const cursor: SaveSlot = {
      slot: autosaveSlot,
      savedAt,
      title: title || `Автосейв · ход ${state.turnCount}`,
      state: snapshot,
      kind: 'autosave',
      ...meta,
    };
    await putSave(cursor);
    // 2) Автоснимок в кольцо последних N — чтобы можно было откатиться на несколько
    // ходов назад, если прогресс слетел. Кольцо переиспользует самый старый слот.
    let ring = [...autosnapRing];
    let snapSlot: number;
    if (ring.length < AUTOSNAP_MAX) {
      snapSlot = nextSlot();
      ring.push(snapSlot);
    } else {
      snapSlot = ring.shift()!; // самый старый слот — под перезапись новым снимком
      ring.push(snapSlot);
    }
    set({ autosnapRing: ring });
    const snap: SaveSlot = {
      slot: snapSlot,
      savedAt,
      title: `Ход ${state.turnCount}`,
      state: snapshot,
      kind: 'autosnap',
      ...meta,
    };
    await putSave(snap);
    const firstBeat = snapshot.lastTurn?.beats?.map((b) => ('text' in b ? b.text : ''))?.find((t) => t) || '';
    logEvent('debug', 'save', `Автосейв ход ${snapshot.turnCount}, beats: ${snapshot.lastTurn?.beats?.length ?? 0} · «${firstBeat.slice(0, 40)}»`);
  },

  dismissChapter() {
    set({ chapterTitle: null });
  },

  async patchProject(mutator) {
    const cur = get().project;
    if (!cur) return;
    const next: Project = JSON.parse(JSON.stringify(cur));
    mutator(next);
    set({ project: next });
    await saveProject(next);
  },

  patchGm(mutator) {
    const st = get();
    if (!st.state) return;
    const gm: GameMasterState = JSON.parse(JSON.stringify(st.state.gm));
    mutator(gm);
    const nextState = { ...st.state, gm };
    set({ state: nextState });
    // Автосейв (fire-and-forget) — правки GM переживают перезагрузку.
    void get().autosave();
  },

  // Правка состояния телефона (Batch 7) — контакты/переписки/транзакции/инвентарь.
  patchPhone(mutator) {
    const st = get();
    if (!st.state) return;
    const phone: PhoneState = JSON.parse(JSON.stringify(st.state.phone ?? initialPhoneState()));
    mutator(phone);
    set({ state: { ...st.state, phone } });
    void get().autosave();
  },

  markChatRead(chatId) {
    const st = get();
    const chat = st.state?.phone?.chats.find((c) => c.id === chatId);
    if (!chat) return;
    if (!chat.unread) return;
    get().patchPhone((p) => {
      const c = p.chats.find((x) => x.id === chatId);
      if (c) c.unread = false;
    });
  },

  openDirectChat(contactId) {
    const st = get();
    const existing = st.state?.phone?.chats.find(
      (c) => c.kind === 'direct' && c.participantIds[0] === contactId && !c.archived
    );
    if (existing) return existing.id;
    const id = uid('chat');
    get().patchPhone((p) => {
      p.chats.push({ id, kind: 'direct', participantIds: [contactId], messages: [] });
    });
    return id;
  },

  createContact(data) {
    const id = data.id || uid('ct');
    get().patchPhone((p) => {
      if (p.contacts.some((c) => c.id === id)) return;
      p.contacts.push({
        id,
        characterId: data.characterId,
        registryId: data.registryId,
        name: data.name?.trim() || undefined,
        avatarAssetId: data.avatarAssetId,
        chattiness: typeof data.chattiness === 'number' ? data.chattiness : 50,
      });
    });
    return id;
  },

  updateContact(id, patch) {
    get().patchPhone((p) => {
      const c = p.contacts.find((x) => x.id === id);
      if (!c) return;
      Object.assign(c, patch);
      if (!c.name?.trim()) c.name = undefined;
    });
  },

  deleteContact(id, opts) {
    get().patchPhone((p) => {
      p.contacts = p.contacts.filter((c) => c.id !== id);
      for (const chat of p.chats) {
        chat.participantIds = chat.participantIds.filter((x) => x !== id);
      }
      // Личный чат с удалённым контактом: либо стираем совсем (боты забудут),
      // либо прячем в архив — переписка остаётся в памяти истории.
      if (opts?.forget) {
        p.chats = p.chats.filter((c) => !(c.kind === 'direct' && !c.participantIds.length));
      } else {
        for (const c of p.chats) if (c.kind === 'direct' && !c.participantIds.length) c.archived = true;
      }
    });
  },

  createGroupChat(data) {
    const id = uid('grp');
    get().patchPhone((p) => {
      p.chats.push({
        id,
        kind: 'group',
        title: data.title.trim() || 'Новая группа',
        avatarAssetId: data.avatarAssetId,
        participantIds: [...data.participantIds],
        messages: [],
        groupActivity: typeof data.groupActivity === 'number' ? data.groupActivity : 50,
        topic: data.topic?.trim() || undefined,
      });
    });
    return id;
  },

  updateChat(chatId, patch) {
    get().patchPhone((p) => {
      const c = p.chats.find((x) => x.id === chatId);
      if (!c) return;
      Object.assign(c, patch);
    });
  },

  deleteChat(chatId, opts) {
    get().patchPhone((p) => {
      if (opts?.forget) p.chats = p.chats.filter((c) => c.id !== chatId);
      else {
        const c = p.chats.find((x) => x.id === chatId);
        if (c) {
          c.archived = true;
          c.unread = false;
        }
      }
    });
  },

  deleteMessage(chatId, messageId) {
    get().patchPhone((p) => {
      const c = p.chats.find((x) => x.id === chatId);
      if (!c) return;
      c.messages = c.messages.filter((m) => m.id !== messageId);
    });
  },

  async sendChatMessage(chatId, text, assetId) {
    const st = get();
    const trimmed = text.trim();
    if (!st.project || !st.state || st.phoneTypingFrom) return;
    if (!trimmed && !assetId) return;
    const chat = st.state.phone?.chats.find((c) => c.id === chatId);
    if (!chat) return;
    // Кладём сообщение игрока сразу (оптимистично) и чистим непрочитанное.
    get().patchPhone((p) => {
      const c = p.chats.find((x) => x.id === chatId);
      if (!c) return;
      c.messages.push({
        id: uid('msg'),
        from: 'protagonist',
        text: trimmed,
        attachedAssetId: assetId,
        ...storyStamp(get()),
      });
      c.unread = false;
    });
    set({ phoneTypingFrom: chatId });
    try {
      await runChatReplies(get, set, chatId, {});
    } finally {
      set({ phoneTypingFrom: null });
    }
  },

  async generateAvatar(subject) {
    const st = get();
    if (!st.project || !st.state || st.avatarBusy) return null;
    if (!getApiKey('image')) {
      set({ error: 'Настройте генерацию изображений (🎬 CG-студия → подключение).' });
      return null;
    }
    set({ avatarBusy: true, error: null });
    try {
      const asset =
        subject.kind === 'group'
          ? await generateGroupAvatarImage(st.project, st.state, subject.name, subject.description)
          : await generateAvatarImage(st.project, st.state, {
              name: subject.name,
              personId: subject.personId,
              description: subject.description,
            });
      if (!asset) return null;
      await get().patchProject((p) => {
        if (!p.assets.some((a) => a.id === asset.id)) p.assets.push(asset);
      });
      return asset.id;
    } catch (e) {
      set({ error: 'Не удалось сгенерировать аватарку: ' + (e as Error).message });
      return null;
    } finally {
      set({ avatarBusy: false });
    }
  },

  async resolvePendingPhotos() {
    const st = get();
    if (!st.project || !st.state?.phone) return;
    // Собираем все «висящие» фото: сообщение уже видно, картинки ещё нет.
    const pending: { chatId: string; msgId: string; senderId?: string; prompt: string }[] = [];
    for (const chat of st.state.phone.chats) {
      for (const m of chat.messages) {
        if (m.pendingPhoto && m.photoPrompt && m.id && !m.attachedAssetId) {
          pending.push({ chatId: chat.id, msgId: m.id, senderId: m.senderId, prompt: m.photoPrompt });
        }
      }
    }
    for (const p of pending) {
      const cur = get();
      if (!cur.project || !cur.state) return;
      const contact = p.senderId ? cur.state.phone?.contacts.find((c) => c.id === p.senderId) : undefined;
      const asset = await generateContactPhoto(cur.project, cur.state, contact, p.prompt);
      if (asset) {
        await get().patchProject((proj) => {
          if (!proj.assets.some((a) => a.id === asset.id)) proj.assets.push(asset);
        });
      }
      get().patchPhone((ph) => {
        const chat = ph.chats.find((c) => c.id === p.chatId);
        const msg = chat?.messages.find((m) => m.id === p.msgId);
        if (!msg) return;
        msg.pendingPhoto = false;
        if (asset) {
          msg.attachedAssetId = asset.id;
          ph.gallery = [...ph.gallery, asset.id];
        } else {
          msg.photoFailed = true;
        }
      });
    }
  },

  async takeSelfie(userPrompt, mode = 'front') {
    const st = get();
    if (!st.project || !st.state || st.cameraBusy) return;
    const project = st.project;
    const state = st.state;
    const protagonist = project.characters.find((c) => c.role === 'protagonist');
    const spriteAssetId = protagonist ? resolveSprite(protagonist, undefined, 'neutral') : undefined;
    const rear = mode === 'rear';
    // Fallback (Batch 7 §5.5): нет ключа image-API — мягкий отказ. Спрайт нужен
    // только фронталке: основная камера снимает мир, а не героя.
    if (!getApiKey('image') || (!rear && (!protagonist || !spriteAssetId))) {
      set({
        error: rear
          ? 'Настройте генерацию изображений (🎬 CG-студия → подключение).'
          : 'Настройте генерацию изображений и загрузите спрайт протагониста.',
      });
      return;
    }
    set({ cameraBusy: true, error: null });
    try {
      const heroName = state.protagonistName || protagonist?.name || 'the hero';
      const tmpl = rear
        ? project.phone?.rearCameraPromptTemplate || 'photo taken on a phone by {protagonist_name}: {user_prompt}'
        : project.phone?.cameraPromptTemplate || 'selfie photo of {protagonist_name}, {user_prompt}';
      const basePrompt = tmpl
        .replace(/\{protagonist_name\}/g, heroName)
        .replace(/\{user_prompt\}/g, userPrompt.trim() || (rear ? 'what is in front of the hero right now' : 'casual selfie'))
        .replace(/\{location\}/g, state.gm.clock.location || 'wherever the hero is now')
        .replace(/\{time\}/g, formatClock(state.gm.clock) || 'now');
      // Кто в кадре. Фронталка — сам герой; плюс все, кого игрок назвал в
      // запросе («селфи с Дэмианом»). Раньше по имени рядом с героем рисовался
      // случайный человек: движок просто не связывал имя с персонажем.
      // Основной камере герой не нужен — она снимает мир, а не его.
      const { blob } = await renderImage(project, state, {
        prompt: basePrompt,
        cast: rear ? [] : [{ id: protagonist?.id, name: heroName }],
        scanText: userPrompt,
        withOutfit: true,
        // Кадр как у телефона: селфи вертикальное, основная камера — горизонтальная.
        aspectRatio: rear ? '4:3' : '3:4',
      });
      const blobKey = uid('blob');
      await putAsset(blobKey, blob);
      const asset: AssetMeta = {
        id: uid('cg'),
        type: 'cg',
        name: `${rear ? 'Фото' : 'Селфи'}: ${(userPrompt.trim() || 'фото').slice(0, 24)}`,
        generated: true,
        blobKey,
        mime: blob.type || 'image/png',
      };
      // В манифест проекта (переиспользуемо) + в галерею телефона.
      await get().patchProject((p) => {
        if (!p.assets.some((a) => a.id === asset.id)) p.assets.push(asset);
      });
      get().patchPhone((p) => {
        p.gallery = [...p.gallery, asset.id];
      });
    } catch (e) {
      logEvent('error', 'camera', e instanceof Error ? e.message : String(e));
      set({ error: 'Не удалось сделать фото. Проверьте настройки генерации изображений.' });
    } finally {
      set({ cameraBusy: false });
    }
  },

  setStatValue(statId, value) {
    const st = get();
    if (!st.state || !st.project) return;
    const def = st.project.stats.find((s) => s.id === statId);
    if (!def) return;
    const v = Math.max(def.min, Math.min(def.max, Math.round(value)));
    if ((st.state.statValues[statId] ?? def.initial) === v) return;
    set({ state: { ...st.state, statValues: { ...st.state.statValues, [statId]: v } } });
    void get().autosave();
  },

  setRelationshipStat(charId, field, value) {
    const st = get();
    if (!st.state) return;
    const v = Math.max(-100, Math.min(100, Math.round(value)));
    const cur = st.state.relationship[charId] ?? emptyRelationship();
    if (cur[field] === v) return;
    set({
      state: {
        ...st.state,
        relationship: { ...st.state.relationship, [charId]: { ...cur, [field]: v } },
      },
    });
    void get().autosave();
  },

  setBalance(value) {
    const st = get();
    if (!st.state) return;
    const target = Math.round(value);
    const cur = st.state.statValues[PHONE_BALANCE_STAT] ?? 0;
    const delta = target - cur;
    if (delta === 0) return;
    const nextState: RuntimeState = JSON.parse(JSON.stringify(st.state));
    nextState.statValues[PHONE_BALANCE_STAT] = target;
    if (st.project?.phone?.enabled) {
      const phone = nextState.phone ?? initialPhoneState();
      phone.transactions.push({
        amount: delta,
        reason: 'Корректировка',
        vendor: 'Корректировка',
        date: nextState.gm.clock.date || undefined,
        at: Date.now(),
      });
      nextState.phone = phone;
    }
    set({ state: nextState });
    void get().autosave();
  },

  addScannedContacts(names) {
    const st = get();
    if (!st.project || !st.state) return;
    const project = st.project;
    const state = st.state;
    // ФАБРИКА ДУБЛЕЙ, КОТОРОЙ БОЛЬШЕ НЕТ. Раньше имя сверялось только с точным
    // именем анкеты: сканер возвращает «того, как его зовёт история» — «Дэм»
    // вместо «Дэмиан», «Мама» вместо «мама Кейт» — и движок заводил ВТОРУЮ
    // анкету на того же человека плюс контакт на неё. Теперь имя проходит то же
    // опознание, что и везде: анкета → запись реестра → досье.
    //
    // И второе: если человека знает только реестр (анкеты у него нет — мама,
    // сестра парня, коллега), контакт привязывается К ЗАПИСИ РЕЕСТРА. Пустая
    // npc-анкета «на всякий случай» — это ещё одна запись о том же человеке,
    // то есть тот же дубль, просто заведённый нами самими.
    const created: { id: string; name: string }[] = [];
    const bind = (name: string): { characterId?: string; registryId?: string; contactId: string } => {
      const known = resolvePerson(project, state, { name });
      if (known?.contact) return { contactId: known.contact.id, characterId: known.contact.characterId, registryId: known.contact.registryId };
      if (known?.char) return { contactId: known.char.id, characterId: known.char.id };
      if (known?.entry) return { contactId: known.entry.id, registryId: known.entry.id };
      const already = created.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (already) return { contactId: already.id, characterId: already.id };
      const id = uid('char');
      created.push({ id, name });
      return { contactId: id, characterId: id };
    };
    const contactIds = names.map((n) => ({ name: n, ...bind(n) }));
    if (created.length) {
      void get().patchProject((p) => {
        for (const c of created) {
          if (!p.characters.some((x) => x.id === c.id)) {
            p.characters.push({
              id: c.id,
              name: c.name,
              role: 'npc',
              card: { appearance: '', personality: '', backstory: '', speechStyle: '' },
              sprites: {},
              relationship: emptyRelationship(),
              importedFrom: 'scanned_contact',
            });
          }
        }
      });
    }
    // Добавляем контакты в телефон (только для включённого расширения).
    if (project.phone?.enabled) {
      get().patchPhone((ph) => {
        for (const c of contactIds) {
          const dup = ph.contacts.some(
            (x) =>
              x.id === c.contactId ||
              (!!c.characterId && x.characterId === c.characterId) ||
              (!!c.registryId && x.registryId === c.registryId)
          );
          if (dup) continue;
          ph.contacts.push({
            id: c.contactId,
            characterId: c.characterId,
            registryId: c.registryId,
            // Имя нужно тем, у кого нет анкеты: иначе контакт остаётся безымянным.
            name: c.characterId ? undefined : c.name,
          });
        }
      });
    }
  },

  exportCharacterSheet(sheet, role) {
    const st = get();
    if (!st.project || !st.state) return;
    const project = st.project;
    // Анкету ищем тем же опознанием: «Дэм» и «Дэмиан» — один человек, и экспорт
    // сгенерированной анкеты не должен заводить второго.
    const existing = resolvePerson(project, st.state, { name: sheet.name })?.char;
    const cid = existing?.id ?? uid('char');
    void get().patchProject((p) => {
      const card = {
        appearance: sheet.appearance || '',
        personality: sheet.personality || '',
        backstory: sheet.backstory || '',
        speechStyle: sheet.speechStyle || '',
      };
      const target = p.characters.find((c) => c.id === cid);
      if (target) {
        // Промоушен существующего (в т.ч. сканированного контакта) — без дубля.
        target.role = role;
        target.card = card;
        if (!target.relationship) target.relationship = emptyRelationship();
      } else {
        p.characters.push({
          id: cid,
          name: sheet.name,
          role,
          card,
          sprites: {},
          relationship: emptyRelationship(),
          importedFrom: 'gm_sheet',
        });
      }
    });
    // Сидим живые значения отношений, чтобы стат сразу работал в текущей игре.
    if (role !== 'npc') {
      usePlayerStore.setState((s2) => ({
        state: s2.state
          ? { ...s2.state, relationship: { ...s2.state.relationship, [cid]: s2.state.relationship[cid] ?? emptyRelationship() } }
          : s2.state,
      }));
    }
  },

  mergeCharacters(survivorId, dupId) {
    const st = get();
    if (!st.project || !st.state || survivorId === dupId) return;
    // Обновляем состояние (отношения/gm/телефон) и проект (персонажи) согласованно.
    const next: RuntimeState = JSON.parse(JSON.stringify(st.state));

    // Статы отношений — берём максимум по каждому полю, дубль удаляем.
    const rel = next.relationship;
    if (rel[dupId]) {
      const s = rel[survivorId] || emptyRelationship();
      const d = rel[dupId];
      rel[survivorId] = {
        affection: Math.max(s.affection, d.affection),
        passion_stat: Math.max(s.passion_stat, d.passion_stat),
        friendship: Math.max(s.friendship, d.friendship),
        respect: Math.max(s.respect, d.respect),
      };
      delete rel[dupId];
    }

    // Реестр: survivor поглощает алиасы/merged дубля; запись дубля убираем.
    const reg = (next.gm.registry ||= []);
    const surv = reg.find((e) => e.id === survivorId);
    const dup = reg.find((e) => e.id === dupId);
    if (surv && dup) {
      for (const a of [dup.canonicalName, ...dup.aliases]) {
        if (!surv.aliases.some((x) => x.toLowerCase() === a.toLowerCase())) surv.aliases.push(a);
      }
      surv.merged = [...(surv.merged || []), dupId, ...(dup.merged || [])];
      surv.status = surv.status || dup.status;
    }
    next.gm.registry = reg.filter((e) => e.id !== dupId);
    // GM-досье дубля убираем (survivor остаётся).
    next.gm.characters = next.gm.characters.filter((c) => c.charId !== dupId);

    // Телефон: контакты/переписки дубля → survivor.
    if (next.phone) {
      const dupChat = next.phone.chats.find((c) => c.kind === 'direct' && c.participantIds[0] === dupId);
      if (dupChat) {
        const survChat = next.phone.chats.find((c) => c.kind === 'direct' && c.participantIds[0] === survivorId);
        if (survChat) {
          survChat.messages = [...survChat.messages, ...dupChat.messages].sort((a, b) => a.at - b.at);
          next.phone.chats = next.phone.chats.filter((c) => c !== dupChat);
        } else {
          dupChat.participantIds = [survivorId];
          for (const m of dupChat.messages) if (m.senderId === dupId) m.senderId = survivorId;
        }
      }
      for (const c of next.phone.chats) {
        c.participantIds = c.participantIds.map((id) => (id === dupId ? survivorId : id)).filter((id, i, a) => a.indexOf(id) === i);
        for (const m of c.messages) if (m.senderId === dupId) m.senderId = survivorId;
      }
      next.phone.contacts = next.phone.contacts.filter((c) => c.characterId !== dupId && c.id !== dupId);
    }

    set({ state: next });
    // Проект: удаляем персонажа-дубль.
    void get().patchProject((p) => {
      p.characters = p.characters.filter((c) => c.id !== dupId);
    });
    void get().autosave();
  },

  async testImageApi() {
    const st = get();
    if (!st.project) return 'Проект не загружен.';
    if (!getApiKey('image')) return 'Не задан ключ image-API (🔌 Подключение к ИИ → Картинки, или 🎬 Студия).';
    try {
      const ig = imageGenFor(st.project);
      // Единственная картинка в игре мимо renderImage — и намеренно: это проверка
      // связи, а не кадр истории. Стиль и рефы здесь только мешали бы диагностике.
      const blob = await generateImage(ig, {
        prompt: 'a tiny simple test image of a single red apple on a plain white background',
      });
      if (!blob || blob.size === 0) return 'Пустой ответ от image-API.';
      return '';
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  },

  // Скрепка в мессенджере: своя картинка с устройства (галерея/камера телефона)
  // кладётся в ассеты проекта и в галерею телефона — дальше её видно как любое фото.
  async uploadPhonePhoto(file) {
    try {
      const asset = await uploadAsset(file, 'cg');
      asset.name = `Фото: ${file.name.replace(/\.[^.]+$/, '').slice(0, 24) || 'из галереи'}`;
      await get().patchProject((p) => {
        if (!p.assets.some((a) => a.id === asset.id)) p.assets.push(asset);
      });
      get().patchPhone((p) => {
        p.gallery = [...p.gallery, asset.id];
      });
      return asset.id;
    } catch (e) {
      logEvent('error', 'phone', 'Не удалось загрузить фото: ' + (e as Error).message);
      set({ error: 'Не удалось загрузить фото.' });
      return null;
    }
  },

  patchInventory(mutator) {
    const st = get();
    if (!st.state) return;
    const inventory: InventoryItem[] = JSON.parse(JSON.stringify(st.state.inventory ?? []));
    mutator(inventory);
    set({ state: { ...st.state, inventory } });
    void get().autosave();
  },

  setSceneOutfit(characterId, outfit) {
    const st = get();
    if (!st.state) return;
    // Меняем наряд в уже показанных битах (спрайт сменится сразу) и в onScreen
    // (сохранится + уйдёт в контекст ИИ на следующий ход).
    const visibleBeats = st.visibleBeats.map((b) =>
      b.type === 'dialogue' && b.characterId === characterId ? { ...b, outfit } : b
    );
    const queue = st.queue.map((b) =>
      b.type === 'dialogue' && b.characterId === characterId ? { ...b, outfit } : b
    );
    const onScreen = st.state.onScreen.some((o) => o.characterId === characterId)
      ? st.state.onScreen.map((o) => (o.characterId === characterId ? { ...o, outfit } : o))
      : [...st.state.onScreen, { characterId, emotion: 'neutral', outfit, position: 'center' as const }];
    set({ visibleBeats, queue, state: { ...st.state, onScreen } });
    void get().autosave();
  },

  patchMemory(mutator) {
    const st = get();
    if (!st.state) return;
    const memory: MemoryState = JSON.parse(JSON.stringify(st.state.memory));
    mutator(memory);
    const nextState = { ...st.state, memory };
    set({ state: nextState });
    void get().autosave();
  },

  // Возврат свёрнутого периода в живую историю. Архив хранит текст периода
  // построчно («ИГРОК: …» / «ИГРА: …»), поэтому сообщения восстанавливаются
  // дословно и встают в начало истории — ИИ снова их видит. Нужно, когда свёртка
  // не удалась и период выпал из памяти: пересказ уже не восстановить, а текст —
  // можно. Повторный клик ничего не дублирует.
  restoreArchivedPeriod(archiveIndex) {
    const st = get();
    if (!st.state) return;
    const chunk = st.state.memory.rawArchive[archiveIndex];
    if (!chunk?.text?.trim()) {
      pushToast('error', 'В архиве нет текста этого периода.');
      return;
    }
    const msgs = parseArchivedTranscript(chunk.text);
    if (!msgs.length) {
      pushToast('error', 'Не удалось разобрать архив периода.');
      return;
    }
    if (st.state.history.some((h) => h.content === msgs[0].content)) {
      pushToast('info', 'Этот период уже в живой истории.');
      return;
    }
    // Период вернулся ДОСЛОВНО — значит его пересказ в журнале и копия в архиве
    // больше не нужны. Если их оставить, движок рано или поздно свернёт период
    // заново и в журнале появится второй пересказ тех же событий: для модели это
    // выглядит как «всё это случилось дважды». При следующей свёртке период будет
    // пересказан один раз и заново ляжет в архив — ничего не теряется.
    const memory: MemoryState = JSON.parse(JSON.stringify(st.state.memory));
    // Глава этого периода (и её этапы эволюции) уходит вместе с ним: период
    // снова живой, и при следующей свёртке глава о нём напишется заново.
    // Глава может охватывать несколько кусков архива — ищем и по диапазону.
    const r = archiveRanges(st.state)[archiveIndex];
    const linked = new Set(
      memory.memorybook
        .filter(
          (e) =>
            e.kind === 'chapter' &&
            (e.archiveTurn === chunk.turn ||
              (!!r?.count && typeof e.fromMsg === 'number' && typeof e.toMsg === 'number' && e.fromMsg <= r.toMsg && e.toMsg >= r.fromMsg))
        )
        .map((e) => e.id)
    );
    const chronIdx = linked.size ? 0 : -1;
    memory.memorybook = memory.memorybook.filter((e) => !linked.has(e.id));
    memory.arcs = (memory.arcs || []).map((a) => ({
      ...a,
      stages: a.stages.filter((x) => !x.chapterId || !linked.has(x.chapterId)),
    }));
    // Период, примыкавший к живой истории, возвращается ровно на своё место — счёт
    // свёрнутых сообщений уменьшается на него. Из середины архива — порядок и так
    // нарушен, счёт не трогаем.
    if (archiveIndex === memory.rawArchive.length - 1) {
      memory.foldedMsgCount = Math.max(0, memory.foldedMsgCount - msgs.length);
    }
    memory.rawArchive = memory.rawArchive.filter((_, i) => i !== archiveIndex);
    const next: RuntimeState = { ...st.state, history: [...msgs, ...st.state.history], memory };
    set({ state: next });
    logEvent(
      'info',
      'memory',
      `Период (ход ${chunk.turn}) возвращён в живую историю: ${msgs.length} сообщений; ` +
        `его глава убрана из меморибука${chronIdx >= 0 ? '' : ' (главы не было)'}, чтобы не задвоиться`
    );
    pushToast('success', `Вернула ${msgs.length} сообщений периода в живую историю.`);
    void get().autosave();
  },

  setAuthorNotes(notes) {
    const st = get();
    if (!st.state) return;
    const nextState = { ...st.state, authorNotes: notes };
    set({ state: nextState });
    void get().autosave();
  },

  setOocNote(text) {
    const st = get();
    if (!st.state) return;
    set({ state: { ...st.state, oocNote: text.trim() ? text : undefined } });
    void get().autosave();
  },
}));

// Ответ ИИ в чате: один запрос → пачка «пузырей» с живыми паузами набора.
// Общая для лички и групп (в группе ИИ сам решает, кто отвечает). Фото, которое
// бот решил приложить, генерируется после того, как пузырь уже показан.
async function runChatReplies(
  get: () => PlayerStore,
  set: (partial: Partial<PlayerStore>) => void,
  chatId: string,
  opts: { spontaneous?: boolean }
): Promise<void> {
  const cur = get();
  const chat = cur.state?.phone?.chats.find((c) => c.id === chatId);
  if (!cur.project || !cur.state || !chat) return;
  let turn: ChatTurn = { replies: [], events: [] };
  try {
    turn = await generateChatReplies(cur.project, cur.state, chat, { spontaneous: opts.spontaneous });
  } catch (e) {
    logEvent('error', 'phone', e instanceof Error ? e.message : String(e));
    if (!opts.spontaneous) {
      get().patchPhone((p) => {
        const c = p.chats.find((x) => x.id === chatId);
        c?.messages.push({ id: uid('msg'), from: 'contact', text: '…(нет связи)', ...storyStamp(get()) });
      });
    }
    return;
  }
  const replies = turn.replies;
  if (!replies.length) {
    // Модель вернула пустоту даже после повтора — не мусорим в переписке
    // пузырём-заглушкой, честно сообщаем и даём переотправить.
    if (!opts.spontaneous) set({ error: 'Собеседник не ответил (пустой ответ модели). Попробуйте ещё раз.' });
    return;
  }
  for (const r of replies) {
    // Собеседник видит собственную переписку в контексте и умеет повторить уже
    // отправленное дословно — та же проверка, что и на СМС из основной игры.
    const before = get().state?.phone?.chats.find((x) => x.id === chatId);
    if (before && alreadyInChat(before, r.senderId, { text: r.text, photo: r.photoPrompt })) {
      logEvent('warn', 'phone', `Повтор реплики собеседника отброшен: «${(r.text || '').slice(0, 60)}»`);
      continue;
    }
    await sleep(typingDelay(r.text || '📷'));
    const msgId = uid('msg');
    get().patchPhone((p) => {
      const c = p.chats.find((x) => x.id === chatId);
      if (!c) return;
      c.messages.push({
        id: msgId,
        from: 'contact',
        senderId: r.senderId,
        text: r.text,
        photoPrompt: r.photoPrompt,
        pendingPhoto: !!r.photoPrompt,
        ...storyStamp(get()),
      });
      if (opts.spontaneous) c.unread = true;
    });
  }
  // Случилось ли в переписке что-то, что история обязана запомнить. Пишем в ТУ ЖЕ
  // ленту событий Game Master, что и события сцены: телефон — не отдельный мирок,
  // и сказанное в чате должно помниться после того, как сообщения уедут из окна
  // контекста. Оттуда оно возвращается и в промпт рассказчика, и самим ботам.
  if (turn.events.length) {
    const after = get();
    if (after.state && after.project) {
      const chars = [
        heroNameOf(after.project, after.state),
        ...chat.participantIds
          .map((id) => findContact(after.state!, id))
          .filter((c): c is PhoneContact => !!c)
          .map((c) => nameOfContact(after.project!, after.state!, c)),
      ];
      let gm = after.state.gm;
      for (const ev of turn.events) gm = recordChatEvent(gm, ev, chars, after.state.turnCount);
      set({ state: { ...after.state, gm } });
      void get().autosave();
    }
  }

  // Фото — уже после того, как переписка показана целиком.
  if (replies.some((r) => r.photoPrompt)) await get().resolvePendingPhotos();
}

// Групповые чаты живут сами по себе: после хода группа с некоторой вероятностью
// (её «оживлённость», 0..100) сама заводит разговор — кто-то кидает новость, шутку
// или фото. Пишет не больше одной группы за ход, чтобы телефон не взрывался.
async function maybeGroupChatter(
  get: () => PlayerStore,
  set: (partial: Partial<PlayerStore>) => void
): Promise<void> {
  const st = get();
  if (!st.project?.phone?.enabled || !st.state?.phone || st.phoneTypingFrom) return;
  const groups = st.state.phone.chats.filter(
    (c) => c.kind === 'group' && !c.archived && c.participantIds.length > 0
  );
  if (!groups.length) return;
  // Кандидаты по своей же вероятности; из прошедших ролл берём одну случайную.
  const rolled = groups.filter((g) => Math.random() * 100 < (g.groupActivity ?? 50) / 3);
  if (!rolled.length) return;
  const chat = rolled[Math.floor(Math.random() * rolled.length)];
  // Не встреваем, если последним в группе и так писал бот, а герой не отвечал.
  const last = chat.messages[chat.messages.length - 1];
  if (last && last.from === 'contact' && chat.unread) return;
  set({ phoneTypingFrom: chat.id });
  try {
    await runChatReplies(get, set, chat.id, { spontaneous: true });
    if (get().project?.phone?.popupNotifications) {
      pushToast('info', `💬 Новые сообщения в «${chat.title || 'группе'}»`);
    }
  } finally {
    set({ phoneTypingFrom: null });
  }
}

// Загружает конкретный сейв (автосейв ИЛИ чекпоинт), выставляя контекст прохождения
// так, чтобы дальнейший автосейв-курсор писался в это прохождение. При загрузке
// чекпоинта курсор прохождения перезаписывается этим состоянием (продолжаем ветку,
// не теряя сам чекпоинт-снимок). См. Batch 5.2.
function applyResumedSave(
  set: (partial: Partial<PlayerStore>) => void,
  project: Project,
  info: PlaythroughInfo | null,
  save: SaveSlot
) {
  const isCheckpoint = save.kind === 'checkpoint';
  const playthroughId = save.playthroughId || LEGACY_PLAYTHROUGH;
  const playthroughLabel = save.playthroughLabel || info?.label || '';
  const playthroughCreatedAt = save.playthroughCreatedAt ?? info?.createdAt;
  // Куда писать курсор: только сам автосейв-курсор переиспользует свой слот. Чекпоинт
  // и автоснимок грузятся В курсор прохождения (существующий или новый) — не в их слот.
  const autosaveSlot = save.kind === 'autosave' ? save.slot : info?.autosave?.slot ?? nextSlot();
  const currentCheckpointId = isCheckpoint ? save.checkpointId : save.parentCheckpointId;
  // Продолжаем то же кольцо автоснимков прохождения (последние N слотов).
  const autosnapRing = (info?.autosnaps || [])
    .slice()
    .sort((a, b) => a.savedAt - b.savedAt)
    .map((a) => a.slot)
    .slice(-AUTOSNAP_MAX);

  set({
    playthroughId,
    playthroughLabel,
    playthroughCreatedAt,
    autosaveSlot,
    currentCheckpointId,
    autosnapRing,
  });
  applyLoadedState(set, project, save.state);

  // Сразу фиксируем курсор этого прохождения на загруженном состоянии — чтобы
  // «Продолжить» возобновляло отсюда (особенно после захода в чекпоинт). В фоне.
  const cursor: SaveSlot = {
    slot: autosaveSlot,
    projectId: project.id,
    savedAt: Date.now(),
    title: save.title || `Автосейв · ход ${save.state.turnCount}`,
    state: JSON.parse(JSON.stringify(save.state)),
    kind: 'autosave',
    playthroughId,
    playthroughLabel,
    playthroughCreatedAt,
    parentCheckpointId: currentCheckpointId,
  };
  void putSave(cursor).catch((e) => logEvent('error', 'save', 'Курсор не записан: ' + (e as Error).message));
}

// Reveal a loaded state without replaying beats (show last turn fully).
function applyLoadedState(
  set: (partial: Partial<PlayerStore>) => void,
  project: Project,
  state: RuntimeState
) {
  const last = state.lastTurn;
  const firstBeat = last?.beats?.map((b) => ('text' in b ? b.text : ''))?.find((t) => t) || '';
  logEvent('info', 'load', `Загружен ход ${state.turnCount}, beats: ${last?.beats?.length ?? 0} · «${firstBeat.slice(0, 40)}»`);
  seedPlaying(state.currentMusicMood, state.currentMusicAssetId);
  playMusic(trackBlobKey(project, state.currentMusicAssetId));
  set({
    project,
    state,
    queue: [],
    visibleBeats: last?.beats ?? [],
    phase: 'choices',
    choices: last?.choices ?? [],
    cg: last?.scene.cutsceneCgId ?? null,
    thinking: false,
    error: null,
    chapterTitle: null,
  });
}

// Core: run a turn against the LLM and apply its result to the store.
// Возвращает true при успехе; false при ошибке или отмене (тогда прошлый вид сцены
// восстанавливается, а черновик ввода вызывающий сохраняет).
// Ответ на реплику игрока, стоящую последней без ответа. Реплику снимаем с ленты
// и отправляем заново как ход: мир — на ответе перед ней (из снимка), иначе
// реплика ушла бы в запрос дважды, а реролл принимал бы за ход чужое сообщение.
async function answerDanglingMove(
  set: (partial: Partial<PlayerStore>) => void,
  get: () => PlayerStore,
  project: Project,
  state: RuntimeState
): Promise<boolean> {
  const hist = state.history;
  const move = hist[hist.length - 1];
  if (!move || move.role !== 'user') return false;
  const anchor = hist.length - 2;
  let base: RuntimeState = { ...state, history: hist.slice(0, -1) };
  if (anchor >= 0) {
    const res = await rebuildAt(project, state, anchor);
    if (res.precision !== 'none') base = carryPlayerEdits(res.state, state);
  }
  return runAndApply(set, get, project, base, move.content);
}

// Рисуем первую метку нового ответа — если режим включён и срок вышел. Лишние
// метки (и метки до срока) не рисуются и в ленте не видны.
function maybeIllustrate(get: () => PlayerStore): void {
  const { project, state } = get();
  if (!project || !state || !illustrateConfig(project)) return;
  const last = state.history[state.history.length - 1];
  if (last?.role !== 'assistant') return;
  // «Каждые N ответов»: картинка ко всему ответу, без метки рассказчика.
  if (illustrateConfig(project)?.mode === 'every') {
    const key = messageIllustrationKey(last.content);
    if (project.imageGen?.illustrations?.[key]) return;
    if (!illustrationDue(project, state.history.slice(0, -1))) return;
    void get().drawIllustration('', { key, recent: last.content });
    return;
  }
  const marks = illustrationMarks(last.content);
  if (!marks.length) return;
  if (project.imageGen?.illustrations?.[illustrationKey(marks[0])]) return;
  if (!illustrationDue(project, state.history.slice(0, -1))) {
    logEvent('info', 'image', 'Метка иллюстрации до срока — не рисую');
    return;
  }
  void get().drawIllustration(marks[0]);
}

async function runAndApply(
  set: (partial: Partial<PlayerStore>) => void,
  get: () => PlayerStore,
  project: Project,
  baseState: RuntimeState,
  playerMove: string,
  rejectedTurn?: string,
  // Варианты ответа, накопленные до этого хода (свайпы). Пусто — обычный ход.
  keepSwipes?: { texts: string[]; by: (TurnWriter | null)[] },
  // Событие по требованию (/event): true — тип выберет движок, иначе конкретный тип.
  forceEvent?: RandomEventType | true,
  force?: 'main' | 'standin'
): Promise<boolean> {
  // Новый ход вытесняет предыдущий: если что-то ещё в полёте (напр. регенерация
  // поверх текущей генерации) — сразу абортим его, не дожидаясь завершения. Помечаем
  // handled, чтобы его catch не тронул UI, который мы сейчас перезапишем своим видом.
  if (inFlight) {
    inFlight.handled = true;
    inFlight.controller.abort();
  }

  // Снимок текущего вида — чтобы вернуть его при отмене/ошибке (последний ответ ИИ
  // и его выборы остаются на экране, как будто хода не было).
  const prevView: PrevView = {
    visibleBeats: get().visibleBeats,
    queue: get().queue,
    phase: get().phase,
    choices: get().choices,
    cg: get().cg,
  };
  const controller = new AbortController();
  const self: InFlight = { controller, prevView, handled: false };
  inFlight = self;
  // Ход из живого состояния (обычная реплика), а не собранный откат для реролла.
  const fromLive = get().state === baseState;
  // id сообщениям — чтобы снимок мира ниже лёг под тот же id, что и в живой ленте.
  const withIds = withMessageIds(baseState);
  if (withIds !== baseState) {
    if (fromLive) set({ state: withIds });
    baseState = withIds;
  }
  // База для будущего реролла: состояние ровно перед этим ходом.
  const turnBase: RuntimeState = JSON.parse(JSON.stringify(baseState));
  // Снимок мира под ответом, на который сейчас отвечают. Автосейв пишет его, пока
  // ответ последний, но после загрузки игры автосейва могло ещё не быть — тогда
  // удалить новый ответ было бы не к чему откатиться, и мир оставался «из будущего».
  const baseLast = baseState.history[baseState.history.length - 1];
  // Только для хода из живого состояния: собранный для реролла мир без снимка мог
  // остаться «из будущего», и записать его как точный значило бы закрепить ошибку.
  if (fromLive && baseLast?.role === 'assistant' && baseLast.id) void putTurnState(project.id, baseLast.id, turnBase);
  set({
    thinking: true,
    error: null,
    choices: [],
    statFlash: [],
    queue: [],
    visibleBeats: [],
    pendingMove: playerMove,
    streamingText: null, thinkingText: null,
  });
  // Потоковый показ — только для текстового РП: там ответ и есть проза, её видно
  // по мере набора. В новелле ход приезжает одним JSON-объектом, и «печатать» его
  // нечем — показывать сырую схему игроку бессмысленно.
  const streaming = normalizeNarrativeMode(project.mode) === 'rp' && getPresetSettings().streamingEnabled;
  const onStream = streaming
    ? (s: { prose: string; thinking: string }) => {
        // Вытесненный ход (отмена/новая генерация) не должен дорисовывать свой
        // текст поверх уже перерисованного экрана.
        if (self.handled) return;
        set({ streamingText: s.prose, thinkingText: s.thinking || null });
      }
    : undefined;
  logEvent('info', 'turn', `Ход: ${playerMove.slice(0, 60)}`);
  try {
    // Обычная (нестриминговая) генерация — один ход целиком, затем показ.
    const askedAt = Date.now();
    const { turn, raw, state, compressDue, writer, draft } = await runTurn(
      project,
      baseState,
      playerMove,
      controller.signal,
      rejectedTurn,
      onStream,
      forceEvent,
      force
    );
    const waited = Math.round((Date.now() - askedAt) / 1000);

    // Ход вытеснен (отмена/регенерация) пока ждали ответ — результат игнорируем,
    // UI уже приведён в нужное состояние тем, кто нас вытеснил.
    if (self.handled) return false;

    // Compute stat flashes vs. the pre-turn values.
    const flash: { statId: string; delta: number }[] = [];
    for (const s of project.stats) {
      const before = baseState.statValues[s.id] ?? s.initial;
      const after = state.statValues[s.id] ?? s.initial;
      if (after !== before) flash.push({ statId: s.id, delta: after - before });
    }

    // Музыка: играем настроение ПЕРВОГО бита хода; мид-турн смены доиграет advance()
    // (Batch 6 §1). Сеем «что играет» из состояния ДО хода — если настроение не
    // сменилось, трек продолжается без рестарта.
    seedPlaying(baseState.currentMusicMood, baseState.currentMusicAssetId);
    const openMood = ('mood' in (turn.beats[0] || {}) ? (turn.beats[0] as { mood?: string }).mood : undefined) ?? state.currentMusicMood;
    switchMood(project, openMood);
    if (turn.scene.sfxId) void playSfx(trackBlobKey(project, turn.scene.sfxId));

    // Свайпы: приписываем новый вариант к накопленным и делаем его активным.
    // Список живёт на самом сообщении, поэтому переживает и свёртку памяти, и
    // загрузку сейва — в отличие от параллельного хранилища по индексам.
    let applied = state;
    // Черновик основной модели — тоже вариант: стрелками видно, что написала каждая.
    if (keepSwipes?.texts.length || draft) {
      const h = [...state.history];
      const li = h.length - 1;
      if (h[li]?.role === 'assistant') {
        const swipes = [...(keepSwipes?.texts ?? []), ...(draft ? [draft.raw] : []), raw];
        const swipeBy = [...(keepSwipes?.by ?? []), ...(draft ? [draft.writer] : []), writer ?? null];
        h[li] = { ...h[li], swipes, swipe: swipes.length - 1, ...(swipeBy.some(Boolean) ? { swipeBy } : {}) };
        applied = { ...state, history: h };
      }
    }

    const [first, ...rest] = turn.beats;
    set({
      // Записка и заметки — из ЖИВОГО состояния, а не из результата хода: игрок мог
      // поправить их, пока мы ждали ответ (см. carryPlayerEdits).
      state: carryPlayerEdits(carryEngineMemory(applied, baseState, get().state), get().state),
      queue: rest,
      visibleBeats: first ? [first] : [],
      phase: turn.beats.length ? 'beats' : 'choices',
      choices: turn.choices,
      thinking: false,
      pendingMove: null,
      streamingText: null, thinkingText: null,
      cg: turn.scene.cutsceneCgId,
      statFlash: flash,
      chapterTitle: turn.chapterEvent === 'chapter_end' ? 'Сюжетная веха' : null,
    });

    // Автосейв — в ФОНЕ: UI уже обновлён, запись на диск не должна его блокировать.
    // Ошибка записи не откатывает показанное состояние (в худшем случае — тихий лог).
    void get()
      .autosave()
      .catch((err) => logEvent('error', 'save', 'Фоновое автосохранение не удалось: ' + (err as Error).message));
    preTurnState = { move: playerMove, state: turnBase };
    // Время ожидания — в лог каждым ходом. Без него «стало дольше» невозможно
    // ни подтвердить, ни опровергнуть: видно только субъективное ощущение.
    logEvent(
      'info',
      'turn',
      `Ход применён за ${waited} с (ход ${state.turnCount}, beats: ${turn.beats.length})`
    );
    // Память сворачиваем ПОСЛЕ показа хода, в фоне: игроку незачем ждать второй
    // запрос к модели.
    void compressInBackground(get, set, compressDue);
    // Иллюстрация: модель поставила метку, и срок «не чаще раза в N ходов» вышел.
    maybeIllustrate(get);
    // Телефон живёт своей жизнью параллельно сцене: догенерируем фото, которые
    // боты прислали этим ходом, и даём группам шанс написать самим. Всё в фоне —
    // ход игрока это не задерживает и падать из-за этого не должно.
    void get()
      .resolvePendingPhotos()
      .then(() => maybeGroupChatter(get, set))
      .catch((err) => logEvent('warn', 'phone', 'Фоновая жизнь телефона: ' + (err as Error).message));
    return true;
  } catch (e) {
    // Ход уже обработан (оптимистичная отмена или вытеснение новым ходом) — не трогаем UI.
    if (self.handled) return false;
    const aborted = (e as Error)?.name === 'AbortError';
    if (aborted) {
      // Отмена: возвращаем прошлый вид сцены; ошибку не показываем.
      logEvent('info', 'turn', 'Генерация отменена — возвращён прошлый ход');
      set({ thinking: false, error: null, pendingMove: null, streamingText: null, thinkingText: null, ...prevView });
    } else {
      // Ошибка: тоже возвращаем прошлый вид (сцена не пустеет), показываем тост.
      logEvent('error', 'turn', 'Не удалось выполнить ход: ' + (e as Error).message, (e as Error).stack);
      set({ thinking: false, error: (e as Error).message, pendingMove: null, streamingText: null, thinkingText: null, ...prevView });
    }
    return false;
  } finally {
    if (inFlight === self) inFlight = null;
  }
}
