import { storyLanguage, withStoryLanguage } from './storyLanguage';
import type { ApiConnection, TurnWriter, Project, RuntimeState, AiTurn, CanonicalFact, AudioMood, MemoryBookEntry, PhoneState, InventoryItem, RandomEventType } from '../shared/types';
import { RELATIONSHIP_META, PHONE_BALANCE_STAT, initialPhoneState, RANDOM_EVENT_LABELS, normalizeNarrativeMode } from '../shared/types';
import { pushToast } from '../shared/toast';
import { logEvent } from '../shared/logStore';
import { resolveEmoji } from '../shared/emojiDict';
import { parseDate, addDays, diffDays, formatDate } from '../shared/gameDate';
import { syncRegistry, findRegistryMatch, newRegistryId, normName, resolvePerson, nameHit } from './characterRegistry';
import { findItemForAdd, findItemForRemove } from './inventory';
import { buildRequest, condenseAssistantTurn, type BuiltRequest } from './promptBuilder';
import { notePlan } from './requestTrace';
import { runCompletion, modelTakesPrefill, previewRequest } from './providers';
import { getConnection } from './connection';
import { isFilterError } from './memoryEngine';
import { heatOf, HandOver, hideHand, looksRefused, pickWriter, standinConnection, takeHand, useStandin, writerOf } from './standin';
import { markMainUsage, takeLastUsage } from './tokenCalibration';
import { getPresetSettings, presetForMode, settingsForMode, type PresetSettings } from './presetSettings';
import { parseAiResponse, applyStatChanges, applyRelationshipChanges, extractThinking } from './responseParser';
import { mergeWorldState, recordChatEvent } from './gameMaster';
import { selectAssets } from './assetSelector';
import { rollRandomEvent, forcedEvent, rollRandomSms } from './randomEvents';
import { dropPrefill, visiblePrefill, parseRpResponse, rpTurn, streamingProse, streamingThinking, storyText, repairChunkBreaks } from './rpResponse';
import { choiceModeOf, validateChoices } from './choiceMode';
import { RP_STATE_OPEN, RP_STATE_BLOCK_KEY } from './rpPreset';
import { protagonistName } from './macros';
import { presentPersonIds } from './presence';
import { generateIncomingSms, alreadyInChat } from './phoneChat';
import { uid } from '../shared/utils';
import { ContextOverflowError, learnUsage } from './gatewayLimit';
import { turnMaxTokens } from './turnLimits';

export interface TurnResult {
  turn: AiTurn;
  // Сырой ответ модели — как пришёл, до разбора и до вырезания служебных блоков.
  // Нужен свайпам: вариант хранится целиком, чтобы при возврате к нему можно было
  // восстановить и текст, и состояние мира из его собственной сводки.
  raw: string;
  state: RuntimeState;
  // Подошёл срок свёртки памяти. Сама свёртка НЕ выполняется внутри хода: это
  // отдельный запрос к модели, и ждать его игроку незачем (см. applyTurn).
  compressDue: boolean;
  /** Кто написал ход. */
  writer?: TurnWriter;
  /** Черновик основной модели, если ход доводил сменщик. */
  draft?: { raw: string; writer: TurnWriter };
}

const RETRY_HINT =
  '\n\nInvalid response. Reply with exactly one JSON object per the schema; nothing outside it.';

// То же для текстового РП: там схемы нет, и пустой ответ значит либо съеденный
// reasoning-бюджет, либо срабатывание фильтра — просим просто написать сцену.
const RP_RETRY_HINT =
  '\n\nYour reply was empty. Write the scene now: plain prose, no planning, no preamble, nothing for the player.';

// Подбор трека под настроение: ротация среди треков этого настроения; нет треков →
// пробуем 'calm'; ничего нет → null (тишина). Не крашит.
export function pickTrackForMood(
  project: Project,
  mood: AudioMood | string | null,
  prevAssetId: string | null
): string | null {
  if (!mood) return prevAssetId;
  const pool = project.assets.filter((a) => a.type === 'music' && a.audioMood === mood);
  const chosen = pool.length ? pool : project.assets.filter((a) => a.type === 'music' && a.audioMood === 'calm');
  if (!chosen.length) return null;
  if (chosen.length === 1) return chosen[0].id;
  // Ротация: избегаем повтора текущего трека.
  const candidates = chosen.filter((a) => a.id !== prevAssetId);
  const pickFrom = candidates.length ? candidates : chosen;
  return pickFrom[Math.floor(Math.random() * pickFrom.length)].id;
}

// Регулярные начисления за прошедший период (Batch 8 §III.3). Без сохранения
// состояния: считаем, сколько дат вида anchor + k*period попадают в (oldDate, newDate].
// Каждая — отдельная транзакция со своей датой. Долг (баланс < 0) не блокируется.
export interface Accrual {
  amount: number; // со знаком (доход +, расход −)
  name: string;
  date: string; // ДД/ММ/ГГГГ
}
export function computeAccruals(project: Project, oldDate: string, newDate: string): Accrual[] {
  const fin = project.finance;
  if (!fin) return [];
  const oldY = parseDate(oldDate);
  const newY = parseDate(newDate);
  if (!oldY || !newY) return [];
  if (diffDays(oldY, newY) <= 0) return []; // время не шло вперёд
  const out: Accrual[] = [];
  for (const e of fin.recurringEntries) {
    if (!e.enabled) continue;
    const anchor = parseDate(e.nextChargeDate);
    const p = e.periodDays;
    if (!anchor || !p || p <= 0) continue;
    const dOld = diffDays(anchor, oldY);
    const dNew = diffDays(anchor, newY);
    // k*p ∈ (dOld, dNew], k ≥ 0
    const kMin = Math.max(0, Math.floor(dOld / p) + 1);
    const kMax = Math.floor(dNew / p);
    for (let k = kMin; k <= kMax; k++) {
      const when = addDays(anchor, k * p);
      out.push({
        amount: e.kind === 'expense' ? -e.amount : e.amount,
        name: e.name,
        date: formatDate(when),
      });
    }
  }
  return out;
}

// Запасные выборы, когда модель прислала пустой choices. Формулировки намеренно
// нейтральные (подходят любой сцене) и разные по намерению: заговорить / выждать /
// уйти. Зависят от того, чем закончился ход: репликой персонажа или описанием.
const FALLBACK_CHOICE_TEXTS: Record<'ru' | 'en', { afterDialogue: string[]; afterNarration: string[] }> = {
  ru: {
    afterDialogue: ['Ответить прямо', 'Уйти от ответа', '*Промолчать и наблюдать*'],
    afterNarration: ['*Действовать первым*', '*Осмотреться и выждать*', 'Заговорить'],
  },
  en: {
    afterDialogue: ['Answer straight', 'Dodge the question', '*Stay silent and watch*'],
    afterNarration: ['*Make the first move*', '*Look around and wait*', 'Speak up'],
  },
};

export function fallbackChoices(turn: AiTurn, project?: Project): AiTurn['choices'] {
  const lang = storyLanguage(project);
  const lastContent = [...turn.beats]
    .reverse()
    .find((b) => b.type === 'dialogue' || b.type === 'narration' || b.type === 'thought');
  const texts =
    lastContent?.type === 'dialogue'
      ? FALLBACK_CHOICE_TEXTS[lang].afterDialogue
      : FALLBACK_CHOICE_TEXTS[lang].afterNarration;
  return texts.map((text) => ({ id: uid('ch'), text, cost: null }));
}

// Применяет разобранный ход к state: статы, отношения, канон-факты, меморибук,
// спрайты на сцене, музыку, историю, память. Общая часть для обычного и
// потокового пути (см. Batch 3 §7). `raw` — сырой ответ ИИ для истории.
export async function applyTurn(
  project: Project,
  state: RuntimeState,
  playerMove: string,
  turn: AiTurn,
  raw: string,
  opts?: {
    eventFired?: boolean;
    smsFired?: boolean;
    forceCompress?: boolean;
    stateBlock?: 'ok' | 'repaired' | 'lost';
  }
): Promise<{ state: RuntimeState; compressDue: boolean }> {
  const nextTurnNumber = state.turnCount + 1;

  // Частота выборов: если задан минимальный интервал (choiceMinGap) и с прошлого
  // показа выбора прошло меньше N ходов — глушим choices этого хода. Модель считать
  // ходы не умеет, поэтому решает движок (детерминированно). turn.choices мутируем,
  // чтобы и немедленный рендер, и сохранённый lastTurn отражали троттлинг.
  const choiceGap = getPresetSettings().choiceMinGap ?? 0;
  // В текстовом РП выборов нет вообще: игрок всегда пишет сам, и подставленный
  // «запасной набор» был бы не страховкой, а мусором на экране.
  const rpMode = normalizeNarrativeMode(project.mode) === 'rp';
  // ГАРАНТИЯ ВЫБОРОВ: при дефолтной настройке (gap = 0) ход обязан заканчиваться
  // выборами. Промпт этого требует, но модель иногда всё равно присылает []; тогда
  // подставляем нейтральный набор, чтобы игрок никогда не упирался в пустой экран.
  if (!rpMode && choiceGap === 0 && turn.choices.length === 0) {
    turn.choices = fallbackChoices(turn, project);
    logEvent('warn', 'turn', 'ИИ не прислал выборы — подставлен запасной набор');
  }
  let lastChoiceTurn = state.lastChoiceTurn ?? -1e9;
  if (choiceGap > 0 && turn.choices.length > 0 && nextTurnNumber - lastChoiceTurn < choiceGap) {
    turn.choices = [];
  }
  if (turn.choices.length > 0) lastChoiceTurn = nextTurnNumber;

  // Apply stat changes (clamped) and collect canonical facts (turn-indexed, not chapter-indexed).
  const { values, effective } = applyStatChanges(project, state.statValues, turn.statChanges);
  // Баланс телефона — виртуальный стат (не в project.stats), applyStatChanges его
  // пропускает; если ИИ прислал дельту на него — применяем вручную (учтётся ниже,
  // после подготовки phone-состояния).
  const economyOn = !!project.phone?.enabled || !!project.finance;
  const balanceDeltas = economyOn
    ? turn.statChanges.filter((ch) => ch.statId === PHONE_BALANCE_STAT)
    : [];
  const rel = applyRelationshipChanges(project, state.relationship, turn.statChanges);
  // Гарантируем запись отношений для КАЖДОГО персонажа проекта — чтобы персонажи,
  // добавленные по ходу игры, сразу отслеживались, эволюционировали и сохранялись
  // (а не оставались статичными). Протагонист статов отношений не имеет.
  for (const c of project.characters) {
    if (c.role !== 'protagonist' && !rel.relationship[c.id]) {
      rel.relationship[c.id] = { ...c.relationship };
    }
  }
  // Реплики игрока в факты больше не пишутся: «выбор: <ход>» каждый ход занимал
  // все сорок мест блока фактов, вытесняя настоящие факты. Сами реплики и так
  // есть в истории и в главах.
  const facts: CanonicalFact[] = [...state.memory.facts];
  const memorybookAdds: MemoryBookEntry[] = [];
  for (const ch of turn.statChanges) {
    const orig = effective.find((e) => e.statId === ch.statId);
    if (orig) {
      const name = project.stats.find((s) => s.id === ch.statId)?.name || ch.statId;
      facts.push({
        turn: nextTurnNumber,
        kind: 'stat',
        text: `${name} ${orig.delta > 0 ? '+' : ''}${orig.delta} (${ch.reason})`,
      });
    }
  }
  for (const e of rel.effective) {
    const cName = project.characters.find((c) => c.id === e.charId)?.name || e.charId;
    const text = `${cName}: ${RELATIONSHIP_META[e.field].ru} ${e.delta > 0 ? '+' : ''}${e.delta}`;
    // Сдвиги отношений — только в факты. Раньше заметные ещё и ложились в
    // меморибук записями вида «Имя: привязанность +6»: для памяти это шум, а
    // движение отношений со всеми причинами теперь описывает глава.
    facts.push({ turn: nextTurnNumber, kind: 'stat', text });
  }
  if (turn.chapterEvent === 'cg_moment') {
    const gist = turn.beats.find((b) => b.type === 'narration')?.text || 'Ключевой момент сюжета';
    memorybookAdds.push({
      id: uid('mem'),
      kind: 'event',
      title: gist.replace(/\s+/g, ' ').slice(0, 60),
      text: gist.slice(0, 200),
      keys: [],
      // CG-момент — крупная веха: постоянная запись, всегда в контексте.
      mode: 'constant',
      turn: nextTurnNumber,
      source: 'auto',
    });
  }

  // Единый проход по beats (Batch 6 §1): управляющие биты scene_change/outfit_change
  // применяются В ТОЧКЕ появления в потоке, их эффект «протягивается» на последующие
  // content-биты (эффективные bg/mood), а сами управляющие биты убираются из потока
  // (текста не несут). Наряд персонажа — СОСТОЯНИЕ: сеем из onScreen, обновляем сменами,
  // сохраняем вперёд (персонаж остаётся в новом наряде и на следующие ходы).
  const outfitByChar = new Map<string, string | undefined>();
  for (const os of state.onScreen) outfitByChar.set(os.characterId, os.outfit);
  const onScreenMap = new Map(state.onScreen.map((s) => [s.characterId, s]));

  // Телефон (Batch 7): состояние правится управляющими битами. Мутируем копию только
  // если расширение включено.
  const phoneOn = !!project.phone?.enabled;
  const phone: PhoneState = JSON.parse(JSON.stringify(state.phone ?? initialPhoneState()));
  // Добавление контакта. ФИКС: протагонист контактом НЕ становится — иначе в
  // мессенджере появлялся чат героя с самим собой (каждая его реплика на сцене
  // вызывала addContact). Себе не пишут.
  const protagonistId = project.characters.find((c) => c.role === 'protagonist')?.id;
  // Возвращает id КОНТАКТА этого человека — существующего или только что
  // заведённого. Раньше совпадение искали только по characterId/id самого
  // контакта: у человека, заведённого в телефон через запись реестра, движок
  // этого не видел и заводил ВТОРОЙ контакт на того же. Теперь спрашиваем общее
  // опознание — оно знает про все привязки сразу.
  const addContact = (cid: string): string | null => {
    if (!phoneOn || !cid || cid === protagonistId) return null;
    const who = resolvePerson(project, state, { id: cid });
    const known = phone.contacts.find((c) => who?.ids.includes(c.id) || (!!c.characterId && who?.ids.includes(c.characterId)));
    if (known) return known.id;
    phone.contacts.push({ id: cid, characterId: cid });
    return cid;
  };
  // Чат с контактом: находим личный или заводим новый (переписка живёт в чатах).
  // Штамп внутриигрового времени для сообщений телефона: переписка должна лежать
  // на той же оси времени, что и сюжет, а не отдельно.
  const stamp = () => ({
    storyDate: state.gm.clock.date || undefined,
    storyTime: state.gm.clock.time || undefined,
    turn: nextTurnNumber,
    at: Date.now(),
  });
  // Чат ключуется id КОНТАКТА — так же, как его заводит интерфейс. Ключ по id
  // персонажа разводил одного человека на две переписки: одну видел игрок,
  // другую — движок.
  const directChat = (contactId: string) => {
    let chat = phone.chats.find((c) => c.kind === 'direct' && c.participantIds[0] === contactId);
    if (!chat) {
      chat = { id: contactId, kind: 'direct', participantIds: [contactId], messages: [] };
      phone.chats.push(chat);
    }
    return chat;
  };

  // Инвентарь (Batch 8 §IV) — работает и без телефона. Мутируем копию.
  const inventory: InventoryItem[] = JSON.parse(JSON.stringify(state.inventory ?? []));
  const curDateStr = state.gm.clock.date || '';
  const addItem = (name: string, opts: { emoji?: string; quantity?: number; category?: string; source?: string }) => {
    const qty = opts.quantity && opts.quantity > 0 ? opts.quantity : 1;
    // Разные написания одной вещи складываются в один предмет: «платье»,
    // «Платье» и «платья» раньше жили в инвентаре тремя строками.
    const exist = findItemForAdd(inventory, name);
    if (exist) {
      exist.quantity += qty;
      return;
    }
    inventory.push({
      id: uid('inv'),
      name,
      emoji: resolveEmoji(name, opts.emoji),
      quantity: qty,
      category: opts.category,
      acquiredDate: curDateStr || undefined,
      source: opts.source,
    });
  };
  const removeItem = (name: string, qty: number) => {
    const { item, ambiguous } = findItemForRemove(inventory, name);
    if (!item) {
      // Раньше промах был НЕМЫМ: модель писала «отдала ключи», в инвентаре
      // лежали «ключи от машины» — и вещь оставалась у героя навсегда.
      logEvent(
        'warn',
        'inventory',
        ambiguous
          ? `«${name}» подходит сразу к нескольким вещам — ничего не убрал, уточните название`
          : `Нечего убирать: «${name}» в инвентаре нет`
      );
      return;
    }
    const idx = inventory.indexOf(item);
    if (qty >= item.quantity) inventory.splice(idx, 1);
    else item.quantity -= qty;
  };

  // Баланс (Batch 8): долг разрешён (без клампа ≥0). Запись в выписку — только при
  // включённом телефоне; сам баланс меняется всегда.
  const recordMoney = (
    amount: number,
    meta: { vendor?: string; item?: string; time?: string; reason?: string; date?: string }
  ) => {
    if (!amount) return;
    values[PHONE_BALANCE_STAT] = (values[PHONE_BALANCE_STAT] ?? 0) + amount;
    if (phoneOn) {
      phone.transactions.push({
        amount,
        reason: meta.reason || [meta.vendor, meta.item].filter(Boolean).join(' — ') || 'Транзакция',
        vendor: meta.vendor,
        item: meta.item,
        time: meta.time,
        date: meta.date || curDateStr || undefined,
        at: Date.now(),
      });
    }
  };

  // Дельты баланса из statChanges (transaction/money_change-биты — в цикле ниже).
  // ДЕНЬГИ ДВИЖУТСЯ ПО ОДНОМУ КАНАЛУ. Их можно было изменить двумя способами сразу:
  // битом transaction/money_change и записью statChanges на стат баланса. Для модели
  // это естественно («купил кофе за 5» → и бит, и изменение стата), а для игрока
  // означало ДВОЙНОЕ списание за одну покупку. Бит богаче (продавец, товар, время) и
  // описан в контракте — он и главный. Если в ходе есть хоть один денежный бит,
  // дублирующие statChanges по балансу игнорируем.
  const hasMoneyBeat = turn.beats.some((b) => b.type === 'transaction' || b.type === 'money_change');
  if (hasMoneyBeat && balanceDeltas.length) {
    logEvent(
      'info',
      'turn',
      `Ход менял баланс и битом, и statChanges — вторая запись отброшена, чтобы не списать дважды ` +
        `(${balanceDeltas.map((d) => d.delta).join(', ')})`
    );
  } else {
    for (const ch of balanceDeltas) recordMoney(ch.delta, { reason: ch.reason || '' });
  }

  // Продвижение времени (Batch 8 §II): собираем целевую дату/время из time_advance-битов.
  let pendingDate: string | undefined;
  let pendingTime: string | undefined;
  let pendingLocation: string | undefined;

  let runBg: string | null = turn.scene.backgroundId ?? state.currentBackgroundId;
  let runMood: string | null = turn.scene.musicMood ?? state.currentMusicMood;

  // Реестр персонажей (patch character-registry): собираем управляющие биты и
  // применяем после сборки gm (реестр живёт в gm).
  const charBeats: typeof turn.beats = [];

  const contentBeats: typeof turn.beats = [];
  for (const b of turn.beats) {
    if (b.type === 'scene_change') {
      if (b.bg) runBg = b.bg;
      if (b.musicMood) runMood = b.musicMood;
      continue;
    }
    if (b.type === 'outfit_change') {
      outfitByChar.set(b.characterId, b.outfit);
      const cur = onScreenMap.get(b.characterId);
      if (cur) onScreenMap.set(b.characterId, { ...cur, outfit: b.outfit });
      continue;
    }
    // Телефон/финансы: transaction / money_change — движение денег (долг разрешён).
    if (b.type === 'transaction') {
      recordMoney(b.amount, { vendor: b.vendor, item: b.item, time: b.time });
      continue;
    }
    if (b.type === 'money_change') {
      recordMoney(b.amount, { reason: b.reason });
      continue;
    }
    // Время (Batch 8 §II): последняя дата/время в потоке — целевые. Начисления — после цикла.
    if (b.type === 'time_advance') {
      if (b.newDate) pendingDate = b.newDate;
      if (b.newTime) pendingTime = b.newTime;
      continue;
    }
    // Переезд: последняя локация в потоке — итоговая.
    if (b.type === 'location_change') {
      if (b.location?.trim()) pendingLocation = b.location.trim();
      continue;
    }
    // Инвентарь (Batch 8 §IV): расходники реально расходуются.
    if (b.type === 'inventory_add') {
      addItem(b.name, { emoji: b.emoji, quantity: b.quantity, category: b.category, source: b.source });
      continue;
    }
    if (b.type === 'inventory_remove') {
      removeItem(b.name, b.quantity ?? 1);
      continue;
    }
    if (b.type === 'character_new' || b.type === 'character_alias_add' || b.type === 'character_update') {
      charBeats.push(b);
      continue;
    }
    if (b.type === 'sms_incoming') {
      const ctId = addContact(b.characterId);
      if (phoneOn && ctId) {
        const chat = directChat(ctId);
        if (alreadyInChat(chat, ctId, { text: b.text })) {
          logEvent('warn', 'phone', `Повтор уже отправленного СМС отброшен: «${b.text.slice(0, 60)}»`);
          continue;
        }
        chat.messages.push({
          id: uid('msg'),
          from: 'contact',
          senderId: ctId,
          text: b.text,
          ...stamp(),
        });
        chat.unread = true;
        if (project.phone?.popupNotifications) {
          const nm = project.characters.find((c) => c.id === b.characterId)?.name || 'Сообщение';
          pushToast('info', `💬 ${nm}: ${b.text.slice(0, 60)}`);
        }
      }
      continue;
    }
    // Герой отвечает на СМС прямо из сцены. Без этого бита у модели был только
    // sms_incoming, и ответ героини ложился в переписку от лица собеседника.
    if (b.type === 'sms_outgoing') {
      const ctId = addContact(b.characterId);
      if (phoneOn && ctId) {
        const chat = directChat(ctId);
        if (alreadyInChat(chat, ctId, { text: b.text, from: 'protagonist' })) {
          logEvent('warn', 'phone', `Повтор уже отправленного героем сообщения отброшен: «${b.text.slice(0, 60)}»`);
          continue;
        }
        chat.messages.push({
          id: uid('msg'),
          from: 'protagonist',
          text: b.text,
          ...stamp(),
        });
        // Ответила — значит прочитала: снимаем непрочитанное, ровно как это делает
        // мессенджер, когда игрок пишет там руками.
        chat.unread = false;
      }
      continue;
    }
    // Бот сам присылает фото (Телефон 2.0). Сообщение появляется сразу — с подписью
    // и плашкой «загружается»; картинку движок генерирует после хода (см. deliverPendingPhotos),
    // иначе ход игрока ждал бы медленный image-API.
    if (b.type === 'sms_photo') {
      const ctId = addContact(b.characterId);
      if (phoneOn && ctId) {
        const chat = directChat(ctId);
        if (alreadyInChat(chat, ctId, { photo: b.photo })) {
          logEvent('warn', 'phone', 'Повтор уже присланного фото отброшен.');
          continue;
        }
        chat.messages.push({
          id: uid('msg'),
          from: 'contact',
          senderId: ctId,
          text: b.caption?.trim() || '',
          photoPrompt: b.photo,
          pendingPhoto: true,
          ...stamp(),
        });
        chat.unread = true;
        if (project.phone?.popupNotifications) {
          const nm = project.characters.find((c) => c.id === b.characterId)?.name || 'Сообщение';
          pushToast('info', `📷 ${nm} прислал(а) фото`);
        }
      }
      continue;
    }
    if (b.type === 'contact_added') {
      addContact(b.characterId);
      continue;
    }
    // Пустой нарратив (артефакт невалидного управляющего бита) — тоже отбрасываем.
    if (b.type === 'narration' && !b.text.trim() && !b.bg && !b.mood) continue;

    // Content-бит: печём эффективные фон и настроение на его момент.
    if (b.bg) runBg = b.bg;
    else b.bg = runBg ?? undefined;
    if (b.mood) runMood = b.mood;
    else if (runMood) b.mood = runMood;

    if (b.type === 'dialogue' && b.characterId) {
      // Встреченный персонаж → авто-контакт в телефоне (Batch 7 §3.1).
      addContact(b.characterId);
      // Наряд бита приоритетнее; иначе — текущий наряд персонажа из состояния.
      if (b.outfit) outfitByChar.set(b.characterId, b.outfit);
      else if (outfitByChar.get(b.characterId)) b.outfit = outfitByChar.get(b.characterId);
      onScreenMap.set(b.characterId, {
        characterId: b.characterId,
        emotion: b.emotion,
        outfit: b.outfit,
        position: b.position,
        atTurn: nextTurnNumber,
      });
    }
    contentBeats.push(b);
  }
  turn.beats = contentBeats;
  const onScreen = [...onScreenMap.values()].slice(-3);
  const finalBackgroundId = runBg ?? state.currentBackgroundId;

  // Музыка: финальное настроение хода -> конкретный трек (мид-турн смены играет плеер).
  const nextMood = runMood ?? state.currentMusicMood;
  const nextTrack =
    nextMood === state.currentMusicMood
      ? state.currentMusicAssetId
      : pickTrackForMood(project, nextMood, state.currentMusicAssetId);

  // Стартовая сцена ([GAME START]) — не реплика героя, а директива режиссёра: в РП,
  // где history показывается как есть (лента переписки), она не должна лечь в
  // бабл игрока. Первым сообщением остаётся только ответ рассказчика; игрок
  // отвечает на него уже своим первым настоящим ходом.
  const isGameStart = playerMove.trimStart().startsWith('[GAME START]');
  const history =
    rpMode && isGameStart
      ? [...state.history, { role: 'assistant' as const, content: raw }]
      : [
          ...state.history,
          { role: 'user' as const, content: playerMove },
          { role: 'assistant' as const, content: raw },
        ];

  if (turn.chapterEvent === 'chapter_end') {
    facts.push({ turn: nextTurnNumber, kind: 'event', text: 'сюжетная веха' });
  }

  // Game Master: мержим дельту мира от ИИ (досье/статусы/часы/отношения/адженда).
  const gm = mergeWorldState(state.gm, turn.worldState, nextTurnNumber);

  // Продвижение времени (Batch 8 §II): time_advance-биты — авторитетны для даты/времени.
  const oldDate = state.gm.clock.date || '';
  if (pendingDate) gm.clock.date = pendingDate;
  // Якорь начала истории — ставим один раз, при первой известной дате. По нему
  // считается «сколько прошло», и таймскип остаётся видимым, даже когда запись
  // о нём вытеснится из ленты событий.
  if (!gm.clock.startDate && (oldDate || gm.clock.date)) gm.clock.startDate = oldDate || gm.clock.date;
  if (pendingTime) gm.clock.time = pendingTime;
  // Переезд: бит location_change авторитетнее необязательного worldState.clock.
  // Метку хода ставим при ЛЮБОМ обновлении места — по ней промпт показывает, насколько
  // запись свежа, и модель не принимает старый город за «где герой сейчас».
  if (pendingLocation) gm.clock.location = pendingLocation;
  if (gm.clock.location !== state.gm.clock.location || !gm.clock.locationAtTurn) {
    gm.clock.locationAtTurn = nextTurnNumber;
  }
  const newDate = gm.clock.date || '';
  // Регулярные начисления за прошедшие периоды (Batch 8 §III.3) — датированные транзакции.
  if (pendingDate && oldDate) {
    for (const a of computeAccruals(project, oldDate, newDate)) {
      recordMoney(a.amount, { vendor: a.name, reason: a.name, date: a.date });
    }
  }

  // Реестр персонажей (patch character-registry): синхронизируем с персонажами проекта
  // (миграция + поддержание), затем применяем управляющие биты с защитой от дублей.
  const registry = syncRegistry(project, gm);
  for (const b of charBeats) {
    if (b.type === 'character_new') {
      // Дедуп на стороне движка: если имя совпадает (точно или частично) с существующим —
      // не создаём дубль, а добавляем алиас к найденному (безопаснее склеить).
      const match = findRegistryMatch(registry, b.canonicalName);
      if (match) {
        if (!match.entry.aliases.some((a) => normName(a) === normName(b.canonicalName))) {
          match.entry.aliases.push(b.canonicalName);
        }
        for (const al of b.aliases || []) {
          if (!match.entry.aliases.some((a) => normName(a) === normName(al))) match.entry.aliases.push(al);
        }
      } else {
        registry.push({
          id: b.id && !registry.some((e) => e.id === b.id) ? b.id : newRegistryId(),
          canonicalName: b.canonicalName,
          aliases: [b.canonicalName, ...(b.aliases || [])].filter((a, i, arr) => arr.findIndex((x) => normName(x) === normName(a)) === i),
          role: b.role || 'npc',
          status: '',
          firstSeenDate: newDate || undefined,
          lastSeenDate: newDate || undefined,
        });
      }
      continue;
    }
    if (b.type === 'character_alias_add') {
      const e = registry.find((x) => x.id === b.id);
      if (e && !e.aliases.some((a) => normName(a) === normName(b.alias))) e.aliases.push(b.alias);
      continue;
    }
    if (b.type === 'character_update') {
      const e = registry.find((x) => x.id === b.id);
      if (!e) continue;
      if (b.canonicalName) e.canonicalName = b.canonicalName;
      if (b.status && b.status !== e.status) {
        e.status = b.status;
        (e.statusLog ||= []).push({ status: b.status, date: newDate || undefined });
      }
      // sheetPatch — best-effort в досье GM (правку карточки проекта движок не пишет).
      if (b.sheetPatch && e.sheetId) {
        const gc = gm.characters.find((c) => c.charId === e.sheetId);
        if (gc) {
          for (const [k, v] of Object.entries(b.sheetPatch)) {
            if (k in gc && typeof (gc as any)[k] === 'string') (gc as any)[k] = v;
            else if (k === 'backstory' || k === 'dossier') gc.dossier = v;
          }
        }
      }
      continue;
    }
  }

  // lastSeenDate (Batch 8 §VI): персонажи в кадре «увидены» текущей внутриигровой датой.
  if (newDate) {
    for (const os of onScreen) {
      // Запись досье ищем общим опознанием. По голому charId она не находилась,
      // если была заведена под прозвищем, — и этот цикл заводил ВТОРУЮ, пустую.
      // Тихая фабрика дублей: срабатывала каждый ход, когда персонаж на сцене.
      const who = resolvePerson(project, state, { id: os.characterId });
      let gc =
        gm.characters.find((c) => c.charId === os.characterId) ||
        gm.characters.find((c) => (c.charId && who?.ids.includes(c.charId)) || (!!who && nameHit(c.name, who.name)));
      if (gc && !gc.charId) gc.charId = os.characterId;
      if (!gc) {
        const proj = project.characters.find((c) => c.id === os.characterId);
        if (proj) {
          gc = {
            charId: proj.id,
            name: proj.name,
            dossier: '',
            appearance: '',
            personality: '',
            roleToHero: '',
            outfit: '',
            mood: '',
            status: '',
            location: '',
            tags: [],
          };
          gm.characters.push(gc);
        }
      }
      if (gc) gc.lastSeenDate = newDate;
      // Реестр тоже отмечаем.
      const re = registry.find((x) => x.id === os.characterId || x.sheetId === os.characterId);
      if (re) {
        re.lastSeenDate = newDate;
        if (!re.firstSeenDate) re.firstSeenDate = newDate;
      }
    }
  }

  let nextState: RuntimeState = {
    ...state,
    statValues: values,
    relationship: rel.relationship,
    currentBackgroundId: finalBackgroundId,
    currentMusicMood: nextMood,
    currentMusicAssetId: nextTrack,
    onScreen,
    history,
    gm,
    phone: phoneOn ? phone : state.phone,
    inventory,
    lastTurn: turn,
    turnCount: nextTurnNumber,
    lastChoiceTurn,
    // Кулдаун случайных событий (Batch 6 §3): сброс при срабатывании, иначе +1.
    turnsSinceLastEvent: opts?.eventFired ? 0 : (state.turnsSinceLastEvent ?? 999) + 1,
    // Кулдаун случайных СМС (Batch 8-fix): отдельный счётчик.
    turnsSinceLastSms: opts?.smsFired ? 0 : (state.turnsSinceLastSms ?? 999) + 1,
    memory: {
      ...state.memory,
      facts,
      memorybook: [...state.memory.memorybook, ...memorybookAdds],
      messagesSinceSummary: state.memory.messagesSinceSummary + 2,
    },
    stateBlockLog: opts?.stateBlock
      ? [...(state.stateBlockLog || []), { turn: nextTurnNumber, status: opts.stateBlock }].slice(-30)
      : state.stateBlockLog,
  };

  // СВЁРТКА ПАМЯТИ ЗДЕСЬ БОЛЬШЕ НЕ ЖДЁТСЯ. Раньше она вызывалась прямо тут, внутри
  // хода, — то есть игрок ждал ДВА запроса к модели: свой ход и пересказ памяти.
  // Пересказ идёт с большим входом и потолком в 8000 токенов ответа, так что на
  // быстрой модели он один занимал больше минуты: «ход за 16 секунд» превращался в
  // полторы минуты, и так каждый раз, когда подходил срок свёртки. Теперь ход
  // отдаётся игроку сразу, а память сворачивается в фоне (см. playerStore).
  // Флаг говорит вызывающему, что свёртку пора запустить.
  return {
    state: nextState,
    compressDue: turn.chapterEvent === 'chapter_end' || !!opts?.forceCompress,
  };
}

// Run one player turn: build context -> call LLM -> parse/repair -> apply to state.
// Ждём ли мы служебную сводку в конце ответа. Ровно тот же вопрос, на который
// отвечает сборка промпта: блок сводки включён в пресете — значит контракт ушёл
// модели, и её молчание в ответ это сбой, а не выбор автора.
// Сколько запрос стоил на самом деле — по счёту провайдера (если шлюз его отдал).
// Рядом — прикидка движка: по их расхождению видно, честен ли потолок контекста,
// а по «из кэша» — работает ли скидка на повторяющееся начало запроса.
function logTurnUsage(req: { estimatedTokens?: number }): void {
  const u = takeLastUsage();
  if (!u || Date.now() - u.at > 10_000) return;
  markMainUsage(u, req.estimatedTokens);
  if (req.estimatedTokens) learnUsage(u.promptTokens, req.estimatedTokens);
  logEvent(
    'info',
    'llm',
    `Запрос по счёту провайдера: ${u.promptTokens.toLocaleString('ru')} ток.` +
      (u.cachedTokens ? ` (из кэша ${u.cachedTokens.toLocaleString('ru')})` : '') +
      (req.estimatedTokens ? ` · прикидка движка ${req.estimatedTokens.toLocaleString('ru')}` : '') +
      (u.completionTokens ? ` · ответ ${u.completionTokens.toLocaleString('ru')}` : '') +
      (u.reasoningTokens ? ` · из них размышление ${u.reasoningTokens.toLocaleString('ru')}` : '')
  );
}

function stateExpected(ps: PresetSettings): boolean {
  const blocks = presetForMode(ps, 'rp').blocks;
  return blocks.some((b) => b.builtinKey === RP_STATE_BLOCK_KEY && b.enabled);
}

// Шлюз отказал по размеру — runCompletion уже запомнил его счёт (gatewayLimit), и
// новая сборка уложится в лимит: повторяем ход один раз сами, чтобы игрок не
// получал отказ шлюза вместо ответа. Второй отказ подряд — честная ошибка.
export async function runTurn(...args: Parameters<typeof runTurnOnce>): Promise<TurnResult> {
  try {
    return await runTurnOnce(...args);
  } catch (e) {
    const signal = args[3];
    if (e instanceof HandOver && !signal?.aborted) {
      const { asked, opening } = e.relay;
      logEvent('info', 'turn', asked ? `Основная передала сцену сменщику${opening ? ' посреди хода' : ''}.` : `Основная отказалась писать, ход у сменщика. ${e.message}`);
      if (!asked) pushToast('info', `Основная модель отказалась, пишет ${useStandin.getState().conn.model}`);
      args[7] = 'standin';
      args[8] = e.relay;
      return await runTurnOnce(...args);
    }
    if (!(e instanceof ContextOverflowError) || signal?.aborted) throw e;
    logEvent('warn', 'turn', 'Запрос не влез в лимит шлюза — история подрезана под его счёт, повторяю ход.');
    pushToast('info', 'Запрос не влез в лимит шлюза — подрезала историю под его счёт и повторяю ход');
    return await runTurnOnce(...args);
  } finally {
    useStandin.setState({ now: null });
  }
}

// Запрос хода со всеми настройками — один на настоящий ход и на предпросмотр.
function narratorRequest(project: Project, state: RuntimeState, req: BuiltRequest, ps: PresetSettings, connection?: { conn: ApiConnection; keyRole: string }) {
  return {
    connection,
    purpose: 'Ход рассказчика',
    trace: req.trace,
    system: req.system,
    messages: req.messages,
    prefill: req.prefill,
    temperature: ps.temperature,
    // Потолок ответа — с запасом на размышление и сводку (см. turnMaxTokens).
    maxTokens: turnMaxTokens(withStoryLanguage(getPresetSettings(), project), req.mode, connection?.conn).value,
    reportCut: true,
    // Глубина родного размышления — ровно выбранная в настройках. С «Управляемым
    // размышлением» не связана: план — что проверить, ступень — сколько думать.
    reasoningEffort: ps.reasoningEffort,
    topP: ps.topP,
    frequencyPenalty: ps.frequencyPenalty,
    presencePenalty: ps.presencePenalty,
    disableNativeThinking: ps.disableNativeThinking,
    // Имена — для метода обработки «одним сообщением»: там реплики подписывают.
    names: { userName: protagonistName(project, state), charName: project.characters.find((c) => c.role !== 'protagonist')?.name },
  };
}

/** Что ушло бы модели, если отправить этот ход сейчас. В сеть ничего не уходит. */
export async function previewTurn(project: Project, state: RuntimeState, playerMove: string) {
  const connection = pickWriter(project, state, playerMove).who === 'standin' ? standinConnection() : undefined;
  const mayHandOver = !connection && project.mode === 'rp' && !!standinConnection() && useStandin.getState().when === 'relay' && useStandin.getState().choice === 'auto' && pickWriter(project, state, playerMove, 'standin').who === 'standin';
  const req = await buildRequest(project, state, playerMove, { skipVector: true, preview: true, mayHandOver, ...(connection ? { standin: { conn: connection.conn } } : {}) });
  const ps = settingsForMode(getPresetSettings(), req.mode);
  const streamed = req.mode === 'rp' && ps.streamingEnabled;
  const { body, notes } = previewRequest({ ...narratorRequest(project, state, req, ps, connection), ...(streamed ? { onDelta: () => {} } : {}) });
  return { trace: req.trace, body, notes, tokens: req.estimatedTokens ?? 0 };
}

// Начало хода от основной модели и продолжение сменщика — один текст.
const joinTurn = (opening: string | undefined, rest: string) => (opening ? `${opening}\n\n${rest}` : rest);

// Черновик хода от основной модели. Отказ или пустота — не ошибка: сменщик напишет сам.
async function mainDraft(project: Project, state: RuntimeState, move: string, extraDirective: string | undefined, signal: AbortSignal | undefined, onStart: () => void) {
  useStandin.setState({ now: getConnection().model ?? null });
  onStart();
  try {
    const req = await buildRequest(project, state, move, { extraDirective, asDraft: true });
    const ps = settingsForMode(getPresetSettings(), req.mode);
    const raw = repairChunkBreaks(await runCompletion({ ...narratorRequest(project, state, req, ps), purpose: 'Черновик хода', signal }));
    logTurnUsage(req);
    const { prose } = parseRpResponse(raw, { userName: protagonistName(project, state), guard: ps.impersonationGuard });
    if (prose.trim() && !looksRefused(prose)) return { raw, writer: { model: getConnection().model || '?' } as TurnWriter };
    logEvent('info', 'turn', 'Черновик основной модели не получился (отказ или пусто) — сцену целиком пишет сменщик.');
  } catch (e) {
    if (signal?.aborted || (e as Error)?.name === 'AbortError') throw e;
    logEvent('info', 'turn', 'Черновика основной модели нет — сцену целиком пишет сменщик: ' + (e as Error).message);
  } finally {
    useStandin.setState({ now: useStandin.getState().conn.model ?? null });
  }
  return undefined;
}

async function runTurnOnce(
  project: Project,
  state: RuntimeState,
  playerMove: string,
  signal?: AbortSignal,
  // Отклонённый игроком вариант хода (реролл): просим ДРУГОЕ продолжение.
  rejectedTurn?: string,
  // Потоковый показ (только текстовый РП): зовётся с НАКОПЛЕННЫМ текстом ответа,
  // уже очищенным от служебных тегов. В новелле смысла не имеет — там ход
  // приезжает одним JSON-объектом, показывать по кускам нечего.
  onStream?: (s: { prose: string; thinking: string }) => void,
  // Событие ПО ТРЕБОВАНИЮ (команда /event): true — тип выберет движок по весам из
  // настроек, конкретный тип — берём его. Ролл в этом ходу не бросаем вовсе.
  forceEvent?: RandomEventType | true,
  /** Кто пишет ход, если это выбрали за движок (кнопка варианта, отказ основной). */
  force?: 'main' | 'standin',
  /** Ход передала основная: начало хода и уже брошенное случайное событие. */
  relay?: HandOver['relay']
): Promise<TurnResult> {
  const mode = normalizeNarrativeMode(project.mode);
  const pick = pickWriter(project, state, playerMove, force);
  if (relay?.asked) pick.adult = true;
  const connection = pick.who === 'standin' ? standinConnection() : undefined;
  const hasStandin = !!standinConnection() && mode === 'rp';
  if (pick.blocked) {
    logEvent('warn', 'turn', 'Сменщик сцену не берёт: по карточке или тексту в ней есть кто-то младше 18.');
    pushToast('info', 'Сменщик эту сцену не берёт: в ней кто-то младше 18. Если это ошибка, укажите в карточке «Возраст: …».');
  }
  if (connection) logEvent('info', 'turn', `Ход пишет сменщик ${connection.conn.model}: ${pick.why}`);
  useStandin.setState({ now: connection?.conn.model ?? null });
  // Случайное событие (Batch 6 §3) и случайное СМС (Batch 8-fix) — независимые роллы.
  // Обе скрытые директивы могут прийти в один ход (событие + отдельное входящее СМС).
  const evt = relay?.event
    ? (relay.event as ReturnType<typeof rollRandomEvent>)
    : forceEvent
    ? forcedEvent(project, forceEvent === true ? undefined : forceEvent)
    : rollRandomEvent(project, state);
  // Входящие СМС требуют управляющих битов, которых в текстовом РП нет: там ответ —
  // проза, и «пришлите sms_incoming» модель выполнить не может. Роллим только в новелле.
  const sms = mode === 'rp' ? { fired: false, directive: '' } : rollRandomSms(project, state);
  // Небольшой поп-ап, чтобы игрок понимал, что сейчас триггернулось (по просьбе).
  if (evt.fired && evt.type && !relay)
    pushToast(
      'info',
      `🎲 ${forceEvent ? 'Событие' : 'Случайное событие'}: ${RANDOM_EVENT_LABELS[evt.type].ru}`
    );
  if (sms.fired) pushToast('info', '📱 Сейчас придёт входящее сообщение…');
  // Реролл без этой директивы возвращал почти тот же ход: контекст тот же, и модель
  // заново приходила к тому же повороту — особенно если событие «запланировано»
  // адженда/крючками. Показываем отклонённый вариант и требуем другой.
  const rejectedText = rejectedTurn?.trim()
    ? mode === 'rp'
      ? storyText(rejectedTurn)
      : condenseAssistantTurn(rejectedTurn, project, state) ?? rejectedTurn
    : '';
  // Отклонённую взрослую сцену основной модели не показываем.
  const rerollDirective = rejectedText && (connection || !hasStandin || !useStandin.getState().hide || heatOf(rejectedText, useStandin.getState().words) < 3)
    ? [
        '[REROLL] The player rejected this version of the turn:',
        rejectedText.slice(0, 1200),
        'Write a different continuation of the same move: different events, turn and outcome. Do not rephrase it or steer back to the same event.',
        'Author-note prohibitions outrank the plot outline, agenda and hooks.',
      ].join('\n')
    : undefined;
  const extraDirective =
    [evt.directive, sms.directive, rerollDirective].filter(Boolean).join('\n\n') || undefined;
  // Черновик основной: по кнопке «вариант от сменщика» и после отказа он не нужен.
  const draft =
    connection && !force && useStandin.getState().way === 'draft'
      ? await mainDraft(project, state, playerMove, extraDirective, signal, () => onStream?.({ prose: '', thinking: `Черновик пишет ${getConnection().model}…` }))
      : undefined;
  // Передать ход можно, только если сменщик его возьмёт (возраст) и игрок не выбрал сам.
  const mayRefuse = hasStandin && !connection && force !== 'main' && useStandin.getState().choice !== 'main' && pickWriter(project, state, playerMove, 'standin').who === 'standin';
  const mayHandOver = mayRefuse && useStandin.getState().when === 'relay';
  const builtAt = Date.now();
  const req = await buildRequest(project, state, playerMove, {
    extraDirective,
    mayHandOver,
    ...(connection ? { standin: { conn: connection.conn, draft: draft && storyText(draft.raw), opening: relay?.opening } } : {}),
  });
  // Сборка запроса обычно занимает доли секунды. Дольше — значит, ход ждал что-то
  // ДО модели (поиск по прошлому и т. п.), и «долго думает» — не про модель.
  const buildSec = (Date.now() - builtAt) / 1000;
  if (buildSec > 2) {
    logEvent('warn', 'turn', `Подготовка хода заняла ${buildSec.toFixed(1)} с — запрос к модели ушёл только после этого`);
  }

  // С альтернативным пресетом РП — его температура, top_p и штрафы.
  const ps = settingsForMode(getPresetSettings(), req.mode);
  const base = narratorRequest(project, state, req, ps, connection);
  const { maxTokens, reasoningEffort, names } = base;
  const userName = names.userName;

  // ── РЕЖИМ ТЕКСТОВОГО РП ──────────────────────────────────────────────────────
  // Ответ — обычная проза, разбирать по схеме нечего. Дальше по конвейеру он идёт
  // ровно так же, как ход новеллы: одной narration-битой (см. rpTurn), поэтому
  // история, память, свёртка и Game Master работают без единой правки.
  if (req.mode === 'rp') {
    // Стоп-строки на провайдере НЕ шлём: это жёсткий обрыв всего запроса, который
    // нельзя отменить, если он сработал по ложному поводу (имя героя мелькнуло в
    // прозе не как попытка выдать его реплику). Страховка от «модель пишет за
    // игрока» остаётся клиентской — trimImpersonation в parseRpResponse — она режет
    // только хвост, а не теряет весь ход целиком.
    //
    // Префилл, который надо спрятать при показе. Объявлен ДО ask: замыкание внутри
    // читает его на каждом куске потока, а первый вызов ask случается раньше любой
    // строки ниже.
    const hidePf = ps.hidePrefill ? visiblePrefill(req.prefill) : undefined;
    // Скрытое размышление ПОСЛЕДНЕГО запроса. Живёт снаружи ask, чтобы пережить
    // его возврат: панель размышления на экране исчезает вместе с приходом ответа,
    // и прочитать её до конца попросту не успеваешь. Копия уходит в журнал —
    // там ход можно раскрыть и разобрать спокойно.
    let lastReasoning = '';
    const ask = (extra?: string) => {
      // Накопитель для показа: провайдер отдаёт куски, а экрану нужен весь текст
      // целиком — иначе каждый кусок пришлось бы склеивать ещё и там.
      //
      // Начинаем НЕ с пустой строки, а с префилла. Куски приходят без него (модель
      // его «продолжает», а не повторяет), и при управляемом размышлении префилл —
      // это как раз открывающий <thinking>. Без него накопленный текст выглядел бы
      // как обычная проза, и план размышления утекал бы игроку на экран.
      // ...но только если он до модели ДОШЁЛ: шлюзы вроде Gemini не принимают
      // запрос, оканчивающийся ходом модели, и там префилл не отправляется и
      // обратно не приклеивается. Засеяв им накопитель, мы показали бы игроку
      // призрачный <thinking>, которого в готовом ответе нет.
      let acc = modelTakesPrefill(undefined, connection?.conn) ? req.prefill ?? '' : '';
      // Размышление приезжает из ДВУХ независимых источников, и показывать надо оба:
      //  — скрытое размышление самой модели (отдельное поле дельты, см. onReasoning);
      //  — наш блок <thinking> из управляемого размышления (идёт внутри content).
      // У одной модели может быть и то и другое, поэтому копим раздельно и склеиваем.
      let reasoningAcc = '';
      lastReasoning = '';
      const thinkingNow = () =>
        [reasoningAcc.trim(), streamingThinking(acc)].filter(Boolean).join('\n\n');
      const emit = onStream
        ? () => onStream({ prose: joinTurn(relay?.opening, dropPrefill(hideHand(streamingProse(acc)), hidePf)), thinking: thinkingNow() })
        : undefined;
      return runCompletion({
        ...base,
        messages: extra ? [...req.messages, { role: 'user' as const, content: extra }] : req.messages,
        temperature: extra ? Math.min(ps.temperature, 0.7) : ps.temperature,
        onDelta: emit
          ? (chunk: string) => {
              acc += chunk;
              emit();
            }
          : undefined,
        // Копим размышление ВСЕГДА, даже без потокового показа: в журнал оно
        // должно попасть в любом случае.
        onReasoning: (chunk: string) => {
          reasoningAcc += chunk;
          lastReasoning = reasoningAcc;
          emit?.();
        },
        signal,
      });
    };

    // Шлюз мог прислать поток «лесенкой» (перенос после каждого куска) — склеиваем
    // до разбора и до записи в историю.
    const unseam = (t: string) => {
      const fixed = repairChunkBreaks(t);
      if (fixed !== t) logEvent('warn', 'llm', 'Ответ пришёл с переносами строк посреди слов (так отдал шлюз) — склеено.');
      return fixed;
    };
    // Основная отказалась, а сменщик есть и сцену взять может — отдаём ход ему.
    const refused = (why: string) => {
      if (mayRefuse) throw new HandOver(why, { asked: false, event: evt });
    };
    let done = false;
    const askMain = async (extra?: string) => {
      try {
        const got = takeHand(unseam(await ask(extra)));
        if (got.hand === 'over' && mayHandOver) {
          // Меньше пары фраз — не начало хода, а разбег: сменщик напишет ход целиком.
          const { prose } = parseRpResponse(got.text, { userName, guard: ps.impersonationGuard, prefill: hidePf });
          // Начало хода показало, что в сцене кто-то младше 18: дальше сцены не будет.
          if (pickWriter(project, state, playerMove, 'standin', prose).blocked) return got.text;
          throw new HandOver('метка', { asked: true, opening: prose.trim().length > 80 && !looksRefused(prose) ? prose.trim() : undefined, event: evt });
        }
        done = got.hand === 'back';
        return got.text;
      } catch (e) {
        if (isFilterError(e)) refused((e as Error).message);
        throw e;
      }
    };
    let rawRp = await askMain();
    logTurnUsage(req);
    let rp = parseRpResponse(rawRp, { userName, guard: ps.impersonationGuard, prefill: hidePf });
    if (!rp.worldState && looksRefused(rp.prose)) refused(rp.prose.slice(0, 200));
    // Пустой текст — единственная настоящая ошибка этого режима: обычно весь бюджет
    // ушёл в reasoning или сработал фильтр. Один повтор, дальше честная ошибка.
    if (!rp.prose.trim()) {
      logEvent('warn', 'llm', 'Ответ пустой — повторяю запрос с явным напоминанием формата');
      rawRp = await askMain(RP_RETRY_HINT);
      rp = parseRpResponse(rawRp, { userName, guard: ps.impersonationGuard, prefill: hidePf });
    }
    if (connection && relay?.opening && rp.prose.trim()) {
      rawRp = joinTurn(relay.opening, rawRp.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').trim());
      rp = { ...rp, prose: joinTurn(relay.opening, rp.prose) };
    }
    if (!rp.prose.trim()) {
      refused('Два пустых ответа подряд.');
      throw new Error('Модель вернула пустой ответ');
    }

    // СВОДКА НЕ ПРИШЛА. Модели регулярно дописывают прозу и на этом
    // останавливаются: служебный блок в конце — единственная часть ответа, которую
    // не видит игрок, и «забыть» её ничего не стоит. Цена молчаливая и высокая:
    // перестают идти часы, не обновляются досье и статусы, память копит пустоту, а
    // выглядит это как «Game Master сам по себе отстаёт от истории».
    //
    // Проза при этом ХОРОШАЯ — переспрашивать весь ход было бы расточительно и
    // испортило бы уже написанное. Поэтому добираем ровно недостающее: отдельный
    // короткий запрос, где просим по готовому тексту вернуть только сводку.
    let stateBlock: 'ok' | 'repaired' | 'lost' | undefined = stateExpected(ps) ? (rp.worldState ? 'ok' : 'lost') : undefined;
    if (stateExpected(ps) && !rp.worldState) {
      logEvent('warn', 'llm', 'Модель не прислала служебную сводку — добираю отдельным запросом');
      try {
        const patch = await runCompletion({
          purpose: 'Добор сводки (модель её не прислала)',
          connection,
          system:
            'You extract a status block from a roleplay turn. Reply with the block only: no prose, no explanation, no code fences.',
          messages: [
            { role: 'user', content: `Turn:\n\n${rp.prose}\n\nOutput its status block.` },
          ],
          temperature: 0,
          maxTokens: 900,
          reasoningEffort: 'none',
          prefill: RP_STATE_OPEN,
          signal,
        });
        // Открывающий тег мог приехать сам: там, где префилл ДОХОДИТ до модели,
        // провайдер приклеивает его к ответу обратно, а там, где не доходит
        // (Gemini и прочие из noPrefillTargets), — нет. Приводим к одному виду,
        // иначе тег то удваивается, то отсутствует, и разбор падает в обоих случаях.
        const block = patch.includes(RP_STATE_OPEN) ? patch : RP_STATE_OPEN + patch;
        const fixed = parseRpResponse(block, { userName, guard: false });
        if (fixed.worldState) {
          rp = { ...rp, worldState: fixed.worldState };
          rawRp = `${rawRp.trimEnd()}\n${block.slice(block.indexOf(RP_STATE_OPEN))}`;
          stateBlock = 'repaired';
          logEvent('info', 'llm', 'Сводка добрана — состояние мира обновлено');
        } else {
          logEvent('warn', 'llm', 'Добрать сводку не удалось — состояние мира этот ход не обновится');
        }
      } catch (e) {
        // Ход уже написан и не должен пропасть из-за неудачи со сводкой.
        logEvent('warn', 'llm', 'Добор сводки не удался: ' + (e as Error).message);
      }
    }

    // План просили написать в тегах, а его нет: молча это выглядело бы как «думалка
    // работает». Пишем и в журнал, и в «Последний отправленный».
    const planAsked = req.messages.some((m) => m.content.includes('start the reply with one <thinking>'));
    if (rp.plan || planAsked) notePlan(rp.plan);
    if (planAsked && !rp.plan) logEvent('warn', 'think', 'Модель пропустила план размышления и сразу написала сцену');
    if (rp.plan) logEvent('info', 'think', `План хода ${state.turnCount + 1} (${rp.plan.length} симв.)`, rp.plan);
    if (lastReasoning.trim())
      logEvent('info', 'think', `Размышление модели, ход ${state.turnCount + 1} (${lastReasoning.trim().length} симв.)`, lastReasoning.trim());
    // Куда ушло время: «долго» бывает от размышления, от плана в тексте или от
    // самой прозы — по одному времени ответа их не различить.
    logEvent(
      'info',
      'turn',
      `Состав ответа: проза ${rp.prose.length} симв.` +
        (rp.plan ? `, план ${rp.plan.length}` : '') +
        (lastReasoning.trim() ? `, родное размышление ${lastReasoning.trim().length}` : '')
    );

    // Режим выбора: варианты из <choices> → кнопки. Не прислала — ход всё равно
    // идёт, просто без кнопок; своё игрок может написать как обычно.
    const choiceCfg = choiceModeOf(project);
    const choices = choiceCfg ? validateChoices(rp.choices, project, choiceCfg) : [];
    if (choiceCfg && !choices.length) logEvent('warn', 'turn', 'Режим выбора: модель не прислала варианты — в этот ход без кнопок');
    const turn = rpTurn(state, rp.prose, rp.worldState, choices);
    // В историю кладём СЫРОЙ ответ, вместе со служебной сводкой. В контекст она не
    // попадает — её вырезают и сборка промпта, и свёртка памяти, — зато остаётся
    // при сообщении: из неё рисуется инфобокс под ответом, и по ней же
    // восстанавливается состояние мира при возврате к этому варианту (свайпы).
    const applied = await applyTurn(project, state, playerMove, turn, rawRp, {
      eventFired: evt.fired,
      stateBlock,
      forceCompress: (req.droppedUnfolded ?? 0) > 0 && !req.systemOverBudget,
    });
    if (!hasStandin) return { turn, raw: rawRp, state: applied.state, compressDue: applied.compressDue };
    const writer: TurnWriter = { ...writerOf(pick, rp.prose, done), ...(relay?.opening ? { after: getConnection().model || '?' } : {}) };
    const h = [...applied.state.history];
    h[h.length - 1] = { ...h[h.length - 1], writer };
    return { turn, raw: rawRp, state: { ...applied.state, history: h }, compressDue: applied.compressDue, writer, draft };
  }

  let raw = await runCompletion({ ...base, signal });
  logTurnUsage(req);

  // Состояние отдаём разбору: модель называет людей так, как их зовёт ростер, —
  // в том числе прозвищем. Без опознания «Дэм» не связывался с «Дэмианом».
  let parsed = parseAiResponse(raw, project, state.currentBackgroundId, state.currentMusicMood, state);

  // One automatic retry on invalid JSON.
  if (!parsed.ok) {
    // Диагностика: обрыв по лимиту токенов выглядит как «невалидный JSON», но
    // лечится не повтором, а лимитом/длиной хода — так и пишем в лог.
    const tail = raw.trimEnd().slice(-1);
    logEvent(
      'warn',
      'llm',
      tail && tail !== '}'
        ? `Ответ не разобран и обрывается на «${tail}» — похоже, упёрся в лимит ответа (${maxTokens} ток.). Поднимите «Потолок ответа» в розетке (🔌 → Основное) или уменьшите длину хода.`
        : 'Ответ не разобран — повторяю запрос с пониженной температурой'
    );
    raw = await runCompletion({
      purpose: 'Ход рассказчика (повтор)',
      trace: req.trace,
      system: req.system,
      messages: [...req.messages, { role: 'user', content: RETRY_HINT }],
      prefill: req.prefill,
      temperature: Math.min(ps.temperature, 0.5),
      maxTokens,
      reportCut: true,
      reasoningEffort,
      names,
      signal,
    });
    parsed = parseAiResponse(raw, project, state.currentBackgroundId, state.currentMusicMood, state);
  }

  if (!parsed.ok || !parsed.turn) {
    throw new Error(parsed.error || 'Не удалось разобрать ответ ИИ');
  }

  // План хода — в лог (раскрывается по клику). Без этого управляемое размышление
  // было ящиком без окна: шаблон правишь, а что модель по нему думает — не видно.
  const plan = extractThinking(raw);
  if (plan) logEvent('info', 'think', `План хода ${state.turnCount + 1} (${plan.length} симв.)`, plan);

  // Разделение ролей ИИ (Batch 5.4): если настроен отдельный Селектор ассетов
  // ('custom'/'local'), он переопределяет emotion/наряд/музыку из закрытых списков.
  // source==='main' или ошибка → ход без изменений (выбор Рассказчика).
  const turn = await selectAssets(project, state, parsed.turn);
  // Проверяем ДО applyTurn: он вырезает управляющие биты из потока.
  const modelSentSms = turn.beats.some((b) => b.type === 'sms_incoming');
  const applied = await applyTurn(project, state, playerMove, turn, raw, {
    eventFired: evt.fired,
    smsFired: sms.fired,
    // Живая история не влезла в бюджет и часть ещё не свёрнутых ходов выпала из
    // контекста — сворачиваем НЕМЕДЛЕННО, чтобы эти события ушли в память, а не
    // пропали между контекстом и саммари.
    // Если системная часть и так больше бюджета, свёртка делу не поможет (она
    // добавит эпизод в журнал) — тогда не форсируем, память уплотняется отдельно.
    forceCompress: (req.droppedUnfolded ?? 0) > 0 && !req.systemOverBudget,
  });
  const nextState = applied.state;

  // ГАРАНТИЯ ДВИЖКА: событие «входящее СМС» сработало, но модель не прислала
  // sms_incoming-бит (частый случай — она увлекается основной сценой). Тогда СМС
  // генерирует движок сам, иначе фича «включил триггер, а сообщений нет» не работает.
  if (sms.fired && !modelSentSms) {
    await deliverFallbackSms(project, nextState, signal);
  }
  return { turn, raw, state: nextState, compressDue: applied.compressDue };
}

// Догенерация входящего СМС от случайного контакта прямо в состояние телефона.
// Ошибки глушим — ход игрока из-за необязательной фичи ломаться не должен.
async function deliverFallbackSms(
  project: Project,
  state: RuntimeState,
  signal?: AbortSignal
): Promise<void> {
  try {
    if (!state.phone) return;
    // Кандидаты — КОНТАКТЫ телефона, кем бы они ни были привязаны. Раньше брались
    // только те, у кого есть анкета персонажа: мама, сестра парня, коллега —
    // все, кого игрок заводил через запись реестра, — написать первыми не могли
    // никогда. Своих чатов у них при этом было сколько угодно.
    const heroId = project.characters.find((c) => c.role === 'protagonist')?.id;
    const contactIds = state.phone.contacts
      .filter((c) => !c.hidden && c.id !== heroId && c.characterId !== heroId)
      .map((c) => c.id);
    const pool = contactIds.length
      ? contactIds
      : project.characters
          .filter((c) => c.role === 'love_interest' || c.role === 'important_character')
          .map((c) => c.id);
    // Тот, кто сейчас в сцене, писать не может — он рядом и говорит вслух.
    const present = presentPersonIds(project, state);
    const candidates = pool.filter((id) => !present.has(id));
    if (!candidates.length) {
      logEvent('info', 'sms', 'Догенерация СМС отменена: писать некому — все в сцене.');
      return;
    }
    const pickId = candidates[Math.floor(Math.random() * candidates.length)];
    let chat = state.phone.chats.find((c) => c.kind === 'direct' && c.participantIds[0] === pickId);
    const { texts: msgs, events } = await generateIncomingSms(project, state, pickId, chat?.messages || [], signal);
    if (!msgs.length) return;
    // Пишущий автоматически становится контактом (если его ещё нет) — по тому же
    // опознанию, чтобы не завести второго на того же человека.
    const whoWrites = resolvePerson(project, state, { id: pickId });
    if (!state.phone.contacts.some((c) => whoWrites?.ids.includes(c.id) || (!!c.characterId && whoWrites?.ids.includes(c.characterId)))) {
      state.phone.contacts.push({ id: pickId, characterId: pickId });
    }
    if (!chat) {
      chat = { id: pickId, kind: 'direct', participantIds: [pickId], messages: [] };
      state.phone.chats.push(chat);
    }
    let delivered = 0;
    for (const text of msgs) {
      // Та же защита, что и на управляющих битах: догенерация видит историю
      // переписки и способна повторить уже отправленное.
      if (alreadyInChat(chat, pickId, { text })) {
        logEvent('warn', 'phone', `Повтор в догенерации СМС отброшен: «${text.slice(0, 60)}»`);
        continue;
      }
      chat.messages.push({
        id: uid('msg'),
        from: 'contact',
        senderId: pickId,
        text,
        storyDate: state.gm.clock.date || undefined,
        storyTime: state.gm.clock.time || undefined,
        turn: state.turnCount,
        at: Date.now(),
      });
      delivered++;
    }
    if (!delivered) return; // всё оказалось повтором — ни события, ни всплывашки
    chat.unread = true;
    // Если во входящем СМС произошло что-то значимое — оно ложится в ту же ленту
    // событий, что и события сцены (переписка — часть той же истории).
    const senderName = whoWrites?.name || project.characters.find((c) => c.id === pickId)?.name || '';
    for (const ev of events) {
      state.gm = recordChatEvent(
        state.gm,
        ev,
        [project.characters.find((c) => c.role === 'protagonist')?.name || '', senderName],
        state.turnCount
      );
    }
    if (project.phone?.popupNotifications) {
      const nm = senderName || 'Сообщение';
      pushToast('info', `💬 ${nm}: ${msgs[0].slice(0, 60)}`);
    }
  } catch {
    /* необязательная фича — молча пропускаем */
  }
}
