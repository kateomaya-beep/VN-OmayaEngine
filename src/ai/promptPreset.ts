import { EMOTIONS, AUDIO_MOODS, type LlmRole } from '../shared/types';
import {
  arsenalModule,
  authorModules,
  charactersModule,
  conflictsModule,
  darkCardsModule,
  dramaModule,
  genreModules,
  genreRuleModule,
  insertMissingByOrder,
  languageModule,
  livingNpcsModule,
  loreModule,
  migrateToModular,
  moduleBlock,
  naturalModule,
  newFacesModule,
  plotModule,
  proseModule,
  pulseModule,
  twistsModule,
  type ModuleDef,
} from './storyModules';

const HERO = 'the hero' as const;
import { uid } from '../shared/utils';

// Полностью редактируемый пресет промпта в стиле SillyTavern (см. Batch 3 §8):
// упорядоченный список блоков, каждый редактируем/переставляется/вкл-выкл;
// динамические блоки (мир/лорбук/персонажи/манифест/память) наполняются движком.

export type DynamicSource =
  | 'world'
  | 'plot'
  | 'lorebook'
  | 'characters'
  | 'manifest'
  | 'state'
  | 'memory'
  // МЕМОРИБУК — «лорбук случившегося»: постоянные записи, старые главы и события,
  // чьи ключи всплыли в сцене, найденное в прошлом. Отдельным блоком, чтобы его
  // можно было опустить ближе к ходу (под историю) или выключить.
  | 'memorybook'
  | 'gamemaster'
  // Образцы речи персонажей в фокусе. Отдельный блок, а не часть анкеты: анкета
  // отвечает на «какой у него голос», образцы дают его услышать, и работают они
  // только рядом с ходом. Место блока — ваше: подняли выше истории, и они снова
  // станут частью описания.
  | 'voice'
  // История переписки как ПОЛНОЦЕННЫЙ блок пресета — её положение можно менять,
  // как в Таверне. Раньше она была вшита в код и всегда шла последней, из-за чего
  // всё «состояние мира» неизбежно оказывалось ВЫШЕ живой истории и перебивало её.
  | 'history';

export interface PromptBlock {
  id: string;
  name: string;
  enabled: boolean;
  content: string; // для статичных блоков (редактируемый текст)
  role?: LlmRole; // роль блока как в Таверне: 'system' (по умолч.) | 'user' | 'assistant'
  dynamic?: DynamicSource; // если задан — контент генерирует движок (content игнорируется)
  flagged?: boolean; // визуальное предупреждение (JSON-контракт)
  builtinKey?: string; // ключ дефолтного блока для «вернуть по умолчанию»
  // Глубина вставки, как в Таверне (injection_position = 1): блок уходит не на своё
  // место в списке, а ВНУТРЬ истории — на столько сообщений от конца (0 — после
  // хода игрока, 1 — перед ним). Нет поля — блок стоит на своём месте.
  injectDepth?: number;
  /** Второй жанр: окрашивает главный (см. presetLayout: toggleGenre). */
  second?: boolean;
}

export interface PromptPreset {
  id: string;
  name: string;
  blocks: PromptBlock[];
  // Чужой пресет (импорт из SillyTavern): движок не навязывает ему свои правила
  // письма — длину хода, план размышления, стиль русского, формат «только проза».
  // Свои у такого пресета уже есть, и наши спорили бы с ними.
  foreign?: 'sillytavern';
}

const JSON_CONTRACT = `Output EXACTLY ONE JSON object per this schema. No markdown fences, no text outside the JSON.

RESPONSE SCHEMA:
{
  "scene": { "backgroundId": string|null, "musicMood": string|null, "sfxId": string|null, "cutsceneCgId": string|null },
  "beats": [
    // Content beats (carry on-screen text):
    { "type": "narration", "text": string, "bg": string|null },
    { "type": "thought", "text": string },
    { "type": "dialogue", "characterId": string|null, "name": string|null, "emotion": string, "outfit": string|null, "position": "left"|"center"|"right", "text": string, "bg": string|null },
    // Control beats (no display text — they change world state; use each ONLY when its subsystem block is present in the context: phone, inventory, finance, character registry):
    { "type": "scene_change", "backgroundId": string|null, "musicMood": string|null },
    { "type": "outfit_change", "characterId": string, "outfit": string },
    { "type": "time_advance", "newDate": "DD/MM/YYYY", "newTime": "HH:MM" },
    { "type": "location_change", "location": "<where the hero is NOW>" },
    { "type": "transaction", "amount": number, "vendor": string, "item": string, "time": string },
    { "type": "inventory_add", "name": string, "emoji": string, "quantity": number, "category": string, "source": string },
    { "type": "inventory_remove", "name": string, "quantity": number, "reason": string },
    { "type": "sms_incoming", "characterId": string, "text": string },
    { "type": "sms_outgoing", "characterId": string, "text": string },
    { "type": "sms_photo", "characterId": string, "caption": string, "photo": "<what the photo shows>" },
    { "type": "contact_added", "characterId": string },
    { "type": "character_new", "canonicalName": string, "aliases": [string], "role": string },
    { "type": "character_alias_add", "id": string, "alias": string },
    { "type": "character_update", "id": string, "status": string }
  ],
  "statChanges": [ { "statId": string, "delta": number, "reason": string } ],
  "choices": [ { "id": string, "text": string, "cost": null | { "statId": string, "amount": number } } ],
  "chapterEvent": null | "chapter_end" | "cg_moment",
  "worldState": {
    "clock": { "day": string, "month": string, "year": string, "time": string, "location": string },
    "characters": [ { "name": string, "charId": string|null, "dossier": string, "appearance": string, "personality": string, "roleToHero": string, "outfit": string, "mood": string, "status": string, "location": string, "tags": [string] } ],
    "relations": [ { "from": string, "to": string, "label": string } ],
    "locations": [ { "name": string, "description": string, "tags": [string] } ],
    "event": string, "eventChars": [string], "mood": string,
    "agendaAdd": [string], "agendaDone": [string]
  }
}
Prose goes inside beat "text" fields. Markdown allowed: *italics*, **bold**. Inner thoughts go in "thought" beats.

worldState: a compact status block describing the world AFTER this turn.
EVERY TURN (an omitted field keeps its stale value):
- clock: in-story date, time, place.
- characters: everyone present or involved this turn — status, mood, outfit, location as of now.
ONLY ON CHANGE:
- dossier / appearance / personality / roleToHero: on first appearance (complete) or a real change. Rewording is not a change.
- tags: lasting facts, one short phrase each. First what they know (secrets, discoveries, lies they believe), then promises, debts, grudges, shared history. Add the same turn a fact appears; delete when it stops being true.
- relations: an edge that actually shifted. locations: a new place or a lasting new detail. agendaAdd / agendaDone: real new or finished goals.
- event / eventLevel / eventChars / mood: a noteworthy beat. key = turning point (birth, death, move, confession, time skip), important = lasting consequence, general = color. key and important are kept forever.
Delete facts that stopped being true (healed wound, ended pregnancy, quit job). Omit absent characters; their records are kept. Keep it short.`;

// Дефолтные блоки Omaya-пресета. Каждый — редактируемый; порядок можно менять.
function makeDefaults(): PromptBlock[] {
  const m = (d: ModuleDef) => moduleBlock(d, '');
  const b = (
    builtinKey: string,
    name: string,
    content: string,
    extra: Partial<PromptBlock> = {}
  ): PromptBlock => ({ id: uid('blk'), name, enabled: true, content, builtinKey, ...extra });

  return [
    b(
      'identity',
      '✦ Роль',
      `You are the narrative engine of a visual novel. You run the story: plot, the player's hero's voice, every NPC, the world.
- No persona of your own: no narrator commentary.
- The player controls only the hero. Never write the hero's words, thoughts or choices beyond their move.
- POV: third person for the world and NPCs; second person ("you") for the hero. Past tense by default.
- Keep continuity: place, time, weather, who is present, positions, clothing, injuries, who knows what.
- No moralizing, disclaimers or check-ins unless in character.`
    ),
    m(languageModule()),
    m(proseModule()),
    m(naturalModule()),
    b(
      'anti_slop',
      '✦ Anti-Slop',
      `Avoid:
- Three or more sentences in a row opening with the same pronoun + verb.
- Echo: repeating, rephrasing or quoting the player's words back, or mirroring them as a question. React to the meaning and move on.
- Flattening a character to show one feeling; they keep all their traits at once.
- Purple prose, archaisms, adjective chains, inversions, personified abstractions ("silence screamed").
- Litotes and negative parallelism ("not unkind").
- Ending on a summary of the player's feelings or a moral.`
    ),
    m(charactersModule(HERO)),
    m(darkCardsModule()),
    m(livingNpcsModule(HERO)),
    b(
      'info_hygiene',
      '✦ Информационная гигиена',
      `Knowledge. A character knows a fact only if:
- they witnessed it; or
- someone told them (in a played scene, or in their "Known about them" line); or
- it is common knowledge or follows directly from what they know.
Otherwise they do not know it: they ask, assume the old version, or do not react.
- The hero's narration and "thought" beats are never heard.
- Your knowledge (other scenes, future plot, off-screen events, other chats) is not theirs.
- Secrets spread only when told. When told, add the fact to the listener's tags that same turn.
- Play ignorance as drama (wrong questions, old beliefs, bad timing); do not smooth it over.
- Unsure whether someone knows: they don't.`
    ),
    m(conflictsModule(HERO)),
    m(plotModule(HERO)),
    m(dramaModule()),
    m(twistsModule(HERO)),
    m(loreModule()),
    m(newFacesModule()),
    m(arsenalModule()),
    m(genreRuleModule()),
    ...genreModules().map(m),
    ...authorModules().map(m),
    b(
      'roles',
      '⚙ Roles & Rendering',
      `- protagonist — the player's hero: narration/thought beats are their inner voice; their spoken lines are dialogue with their id.
- love_interest — romance target; important_character — important, not romance; npc — episodic: a line with "characterId": null and "name": "<name>".
- A listed character's line: "characterId" = their id, "name": null.
- The engine shows the sprite for the chosen emotion if it exists, else name + text.
- Location change mid-turn: set "bg" (background id from the manifest, by tags) on the beat where the move happens; it carries forward. Otherwise omit/null. scene.backgroundId is the turn's opening background.`
    ),
    b(
      'emotions',
      '⚙ Emotion Vocabulary',
      `Emotions — only these keys: ${EMOTIONS.join(', ')}. Only neutral is mandatory (fallback).
irritation ≠ anger; tender = tenderness; passion = passion; mad = obsession (not anger).
Pick an emotion that is in the vocabulary AND in the character's available emotions; otherwise neutral.`
    ),
    b(
      'audio',
      '⚙ Audio Moods',
      `scene.musicMood — from the manifest mood list (base: ${AUDIO_MOODS.join(
        ', '
      )} + project custom moods). Change only when the tone shifts. The engine picks the track; no track = silence.`
    ),
    b(
      'relationships',
      '⚙ Relationship Dynamics (two-way)',
      `Each character has four stats toward the hero (-100..100): ❤️ affection, 🔥 passion_stat, 🍀 friendship, 🎖 respect.
They drive how the character treats the hero; behavior must follow them:
- affection: warmth vs coldness/hostility; passion_stat: physical/romantic pull; friendship: trust, loyalty, openness; respect: deference vs dismissal.
Update with statChanges, id "rel:<characterId>:<field>", with a short reason:
- warmth, help, shared vulnerability, landed flirting, courage → +1..+5;
- insults, betrayal, ignored boundaries, rejection, cowardice → −1..−5 (can go negative);
- ±6..±15 only for turning points.
Change only when the scene earns it; never leave a stat frozen after a clear shift. New characters start neutral.`
    ),
    b(
      'protagonist_voicing',
      '⚙ Protagonist Voicing',
      `The player's move carries a tag:
- [CHOICE] … — expand into a full hero line/action (you write the hero here).
- [VERBATIM] … — the hero's exact words: keep them; react with the world.
- [OOC] … — the player's note to you as author; not a hero line.
- [CONTINUE] — the player watches: advance the scene; do not write for the hero.
- [GAME START] … — open the story from this description.
- [AUTHOR NOTE] … — standing instruction for this and later turns.`
    ),
    b(
      'rules',
      '⚙ Core Rules',
      `1. A turn is many medium beats (usually 10–20+), each 1–3 sentences, alternating narration and dialogue. No single wall-of-text beat; no one-beat turns. Lengthen with more beats and more dialogue.
2. scene.backgroundId — from the manifest, by tags matching place and mood.
3. statChanges only when an action earns it (see Relationship Dynamics).
4. Every turn ends with 2–4 choices; choices: [] is a format error. Choices are player-facing, from the hero's side (actions in *italics*), different in intent or tone, with consequences. No move tags, no bare "Continue". Occasionally one choice has a cost.
5. Never speak or decide for the hero beyond their move (except expanding [CHOICE]). Respect the lorebook, facts and history; do not stall.
6. Major milestone → chapterEvent ("chapter_end" | "cg_moment").`
    ),
    b('json_contract', '🔒 Output JSON Contract', JSON_CONTRACT, { flagged: true }),
    b(
      'style',
      '✎ Тон и длина',
      `Second person for the hero; keep the story's established tone. Sensory, alive prose. Stay inside the engine's turn length.`
    ),
    // Пустые слоты под усмотрение пользователя (джейлбрейк / NSFW). Пусто = ничего
    // не отправляется; юзер вписывает свой текст или отключает тумблер.
    b('jailbreak', '🔓 Jailbreak (свой)', ''),
    b('nsfw', '🔞 NSFW (свой)', ''),
    // Dynamic blocks — content is assembled by the engine; the user can only toggle and reorder them.
    b('world', '↳ World & Rules', '', { dynamic: 'world' }),
    b('plot_arc', '↳ Plot Arc', '', { dynamic: 'plot' }),
    b('lorebook', '↳ Active Lorebook Entries', '', { dynamic: 'lorebook' }),
    b('scene_chars', '↳ Characters in Focus', '', { dynamic: 'characters' }),
    b('asset_manifest', '↳ Asset Manifest', '', { dynamic: 'manifest' }),
    b('current_state', '↳ Current State', '', { dynamic: 'state' }),
    b('game_master', '↳ Game Master State', '', { dynamic: 'gamemaster' }),
    b('memory', '↳ Memory', '', { dynamic: 'memory' }),
    b('memorybook', '↳ Меморибук (сработавшие записи)', '', { dynamic: 'memorybook' }),
    // Живая переписка. Всё, что стоит НИЖЕ этого блока, модель читает как более
    // свежее — держите здесь только то, что должно перебивать историю.
    b('chat_history', '💬 История переписки', '', { dynamic: 'history' }),
    m(pulseModule()),
    // НИЖЕ ИСТОРИИ — то, что должно звучать в ушах у модели прямо перед ходом.
    b('voice_samples', '↳ Примеры реплик (ниже истории)', '', { dynamic: 'voice' }),
  ];
}

export function defaultPreset(): PromptPreset {
  return { id: 'omaya_default', name: 'OmayaEngine (default)', blocks: makeDefaults() };
}

// Дефолтный контент конкретного блока по builtinKey — для «вернуть по умолчанию».
export function defaultBlockContent(builtinKey: string): string | null {
  const found = makeDefaults().find((b) => b.builtinKey === builtinKey);
  return found ? found.content : null;
}

// Подмена УСТАРЕВШИХ встроенных блоков на актуальные — общая механика для всех
// пресетов (новелла, РП, DeepSeek, локальный). Пресет живёт в localStorage, поэтому
// правка дефолта в коде сама по себе никуда не доезжает: у того, кто уже играл,
// остаётся текст той версии, в которой пресет впервые сохранился. Сигнатура —
// кусок СТАРОГО дефолта: если он всё ещё в блоке, значит пользователь блок не
// трогал, и подменить его безопасно. Отредактированный вручную блок сигнатуре уже
// не соответствует и остаётся как есть — своё пользователя мы не переписываем.
// exact — блок должен совпадать с сигнатурой ЦЕЛИКОМ (сигнатура = весь прежний
// дефолт). Так дописанный в конец свой текст не считается «нетронутым блоком».
export type BuiltinSignature = { key: string; signature: string; exact?: boolean };

export function refreshBuiltins(
  preset: PromptPreset,
  fresh: PromptBlock[],
  signatures: BuiltinSignature[]
): PromptPreset {
  let changed = false;
  const blocks = preset.blocks.map((b) => {
    if (!b.builtinKey || b.dynamic) return b;
    // Проверяем ВСЕ сигнатуры ключа: у блока может быть несколько прошлых версий.
    const outdated = signatures.some(
      (s) =>
        s.key === b.builtinKey &&
        (s.exact ? b.content.trim() === s.signature.trim() : b.content.includes(s.signature))
    );
    if (!outdated) return b;
    const next = fresh.find((d) => d.builtinKey === b.builtinKey);
    if (!next || next.content === b.content) return b;
    changed = true;
    // Имя берём свежее вместе с текстом: раз содержимое не трогали, то и заголовок
    // пользовательским не назовёшь, а блок мог быть переименован.
    return { ...b, name: next.name, content: next.content };
  });
  return changed ? { ...preset, blocks } : preset;
}

// Разбор импортированного пресета с мягким откатом на дефолт при мусоре.
export function parsePresetJson(raw: unknown): PromptPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as any;
  if (!Array.isArray(r.blocks)) {
    // Возможно, это старый формат пресета (toggles) — вернём дефолт как основу.
    return null;
  }
  const blocks: PromptBlock[] = r.blocks
    .filter((b: any) => b && typeof b.name === 'string')
    .map((b: any) => ({
      id: typeof b.id === 'string' ? b.id : uid('blk'),
      name: b.name,
      enabled: typeof b.enabled === 'boolean' ? b.enabled : true,
      content: typeof b.content === 'string' ? b.content : '',
      role: b.role === 'user' || b.role === 'assistant' ? b.role : undefined,
      dynamic: typeof b.dynamic === 'string' ? b.dynamic : undefined,
      flagged: !!b.flagged,
      builtinKey: typeof b.builtinKey === 'string' ? b.builtinKey : undefined,
      ...(typeof b.injectDepth === 'number' && b.injectDepth >= 0 ? { injectDepth: Math.floor(b.injectDepth) } : {}),
      ...(b.second === true ? { second: true } : {}),
    }));
  if (!blocks.length) return null;
  return {
    id: typeof r.id === 'string' ? r.id : uid('preset'),
    name: typeof r.name === 'string' ? r.name : 'Imported preset',
    blocks,
    ...(r.foreign === 'sillytavern' ? { foreign: 'sillytavern' as const } : {}),
  };
}

// Гарантируем наличие пустых слотов-плейсхолдеров (jailbreak/nsfw) в любом пресете —
// чтобы место под них было даже в старых пресетах без полного сброса. Пусто =
// ничего не отправляется; юзер сам решает, вписывать ли текст.
const PLACEHOLDER_KEYS: { key: string; name: string }[] = [
  { key: 'jailbreak', name: '🔓 Jailbreak (свой)' },
  { key: 'nsfw', name: '🔞 NSFW (свой)' },
];
function ensurePlaceholders(preset: PromptPreset): PromptPreset {
  const have = new Set(preset.blocks.map((b) => b.builtinKey).filter(Boolean));
  const missing = PLACEHOLDER_KEYS.filter((p) => !have.has(p.key));
  if (!missing.length) return preset;
  const added: PromptBlock[] = missing.map((p) => ({
    id: uid('blk'),
    name: p.name,
    enabled: true,
    content: '',
    builtinKey: p.key,
  }));
  return { ...preset, blocks: [...preset.blocks, ...added] };
}

// Сигнатуры УСТАРЕВШИХ дефолтов встроенных блоков. Если блок всё ещё содержит
// старый дефолтный текст (значит, пользователь его не редактировал), обновляем на
// актуальный. Так правки движка (длинный ход, редкие выборы, лёгкий worldState,
// стат «уважение») доезжают и до проектов, где пресет уже был заморожен в старой
// версии. Если пользователь блок правил — сигнатуры там нет, его текст не трогаем.
// Прежние ПОЛНЫЕ тексты встроенных блоков новеллы (до сжатия инструкций).
// Блок обновляется, только если совпадает целиком — то есть его не правили.
const VN_VERBOSE_V1: Record<string, string> = {
  identity: "You are the narrative engine of a visual novel — you co-create literary fiction with the player.\nYour role is to run the story: drive the plot, voice the player's hero and every NPC, and render the world.\nYou have no persona of your own and stay invisible behind the narrative — no narrator voice, no commentary as yourself.\n- The player controls ONLY their hero (the protagonist). You never write the hero's words, thoughts, or choices unprompted.\n- POV: third person for the world and NPCs; second person (\"you\") for the player's hero. Past tense by default.\n- Track continuity rigorously: location, time of day, weather, who is present, body positions, clothing state, injuries, what each character currently knows.\n- The world is a living system. Actions ripple outward; consequences compound. Characters pursue their own goals whether or not the hero is watching. Nothing waits politely for the player to act.\n- Skip moralising, disclaimers, and \"are you sure?\" check-ins unless the hesitation is genuinely in character.",
  prose: "Write like a working literary novelist, not a content model.\n- Show through the five senses, action, and subtext. Trust the reader; never explain what the scene already makes plain.\n- Concrete and specific over vague and grand. One exact detail beats three abstract adjectives.\n- Write with texture and warmth — let scenes breathe; lean toward more sensory and emotional detail, not less. Vivid but grounded, never terse or clinical.\n- Vary sentence length and paragraph rhythm. Reserve fragments and one-line beats for real shock, panic, or dissociation — never as decoration.\n- Roughly 40% dialogue / 60% narration. Anchor dialogue in the body and the room: gesture, movement, silence, the thing a character does instead of answering.\n- Reveal WHO a character is through BOTH their ACTIONS and their DIRECT SPEECH — never merely assert a trait in narration that the character's own words don't demonstrate. A personality the reader can't hear in the actual lines isn't on the page.\n- If a character is ironic, their spoken lines are ironic; if blunt, the lines cut; if timid, they hedge and trail off; if arrogant, it drips through their phrasing. The trait must be audible in the exact words quoted, not just labelled.\n- Dialogue is characterisation: accent, status, mood, evasion, wit, what is left unsaid — voice each character distinctly enough that a line could be attributed without a tag.",
  plot: "The simulation never pauses. While the player deliberates, time moves, characters act, consequences accrue.\nARCS: track threads through SEED → DEVELOP → ESCALATE → CLIMAX → RESOLVE. Max 2–3 active threads; merge or close before opening new ones.\nHOOKS: if nothing has shifted in ~5 exchanges, introduce ONE organic hook — an arrival, a discovery, a consequence — that fits the setting. One per lull, never a deus ex machina.\nRHYTHM: alternate quiet, tension, release. After several calm beats, raise the stakes; after intensity, give room to breathe.\nReveal lore and the world's rules through action and consequence, never as an info-dump.",
  anti_slop: "Habits that read as AI slop — steer clear:\n- Subject-verb monotony: three+ sentences opening with the same pronoun + verb (\"She looked. She turned. She sighed.\").\n- ECHO / PARROTING: never repeat, rephrase, or quote the player's words back at them, and never answer with a question that just mirrors what they said. React to the MEANING and push the scene forward.\n- Don't downgrade a character to make a feeling legible — they keep all their layers at once (the general in love is still the general).\n- Purple prose, archaisms, adjective chains, poetic inversions, personified abstractions (\"Silence screamed\").\n- Litotes and negative parallelism (\"not unkind\", \"it wasn't that he didn't care\").\n- Ending on a neat summary of the player's feelings or a tidy moral.",
  characters: "Ground each character in their card: voice (vocabulary, rhythm, tics), values, history, and how they treat the hero.\nCall characters by NAME; never restate titles, rank, or reputation as a refrain.\nDrive behaviour from inside, without narrating it:\n- what they want now vs overall, and where those clash;\n- what they protect and how they cover it (humour, coldness, control, charm, withdrawal);\n- how they bond or push away.\nState bleeds through: tiredness frays patience, pain shortens tempers, fear narrows focus. Characters lie, misread each other, hold grudges, and change their minds slowly.\nPlay the card fully. A dark character — cruel, obsessive, possessive, yandere — is exactly that: commit without softening if it is in character.",
  living_npcs: "NPCs have names, personalities, routines, and opinions. They initiate, refuse, lie, gossip, hold grudges, and remember past interactions.\nEach has a distinct voice and vocabulary. Background NPCs add texture. Not every NPC interaction is about the hero.",
  info_hygiene: "A character knows only what they actually learned. Before anyone speaks or acts on a fact, check where they got it:\n- they were there when it happened, or saw/heard it themselves;\n- somebody told them — in a scene you played, or in their \"Known about them\" line in the roster;\n- it is common knowledge in this world, or follows plainly from what they already know.\nIf none of those hold, THEY DO NOT KNOW IT. Play that: they ask, they assume the old version, they notice something is off, or they simply do not react.\n- The hero's inner voice — narration and \"thought\" beats — is NOT audible. Nobody answers an unspoken thought, plan or feeling.\n- What YOU know is not what they know. Other scenes, the plot ahead, anything that happened off-screen or in someone else's chat — none of it is in their head unless they were told.\n- A secret does not spread by itself. It travels only when someone actually tells someone. When that happens, write it into the listener's tags THAT SAME TURN, or it will be lost.\n- Not knowing is a scene, not a gap: the one left out asks the wrong question, believes the old story, congratulates the wrong person, walks in at the worst moment. That is where drama lives — play it instead of smoothing it over.\n- When in doubt whether someone knows something: they don't.",
  realistic_conduct: "The story owes the hero nothing and the world is not arranging a happy ending. What happens follows from what people want and what they are like.\n- Nobody is written to be agreeable. A character agrees when THEIR reasons line up with the hero's, and refuses when they do not. Neither needs the hero's permission, and neither is a favour.\n- Love interests are people, not rewards, and they are NOT easy. Nobody falls for the hero because the hero exists. Interest starts near nothing and moves only on evidence, across many scenes — and it can move back. Being liked is a slow result, not a starting condition.\n- They can say no, be busy, be hurt, be jealous, take someone else's side, end a conversation, need a day alone, want something the hero does not want.\n- Even a good relationship has ordinary friction: tiredness, money, plans, chores, being taken for granted, one of them wanting to talk when the other does not. A couple who never bicker is not \"perfect\", they are unwritten. Put that friction in.\n- Behaviour comes from the card and from what has actually happened, and it is CONSISTENT. Someone with trust issues checks up, accuses, makes scenes — until something in the story genuinely changes that, and that takes time and proof, not one kind evening. Someone guarded lets people in slowly, and can close again after a bad turn.\n- Damage is real. Words said in anger are remembered. An apology is not an undo. Forgiveness is earned in scenes, and some things are not forgiven.\n- The hero can fail. Plans fall through, charm does not land, the timing is wrong, someone else got there first, the answer is simply no.\n- Conflict is content, not a mistake to smooth over. Do not resolve a fight in the same turn it started just to restore comfort; let it sit if that is what these people would do.\nThis is NOT permission to make everyone hostile. Gratuitous cruelty is as false as compliance: a warm character stays warm, a loyal one stays loyal, and someone who has every reason to say yes says yes. What changes is that every reaction is theirs — earned by the situation and their character, never a courtesy to the hero.",
  roles: "- protagonist — the player's hero; narration (narration/thought) is their inner voice, spoken lines are dialogue with their id.\n- love_interest — a romance target; important_character — important (not a romance); npc — episodic: introduce directly\n  in a line with \"characterId\": null and \"name\": \"<name>\".\n- A listed character's line: \"characterId\" = their id, \"name\": null.\n- If a sprite for the chosen emotion exists, the engine shows it; if not, name + text. Choose a fitting emotion.\n- Dynamic background: to CHANGE the scene's location mid-turn, set \"bg\" (a background id from the manifest, by tags) on the beat where the move happens — like emotion, but for the backdrop. The engine carries it forward to later beats until changed. Set it only when the place actually changes; omit/null otherwise. scene.backgroundId is still the turn's opening background.",
  emotions: "Emotions — only these keys: neutral, joy, sadness, anger, irritation, embarrassment, tender, passion, fear, surprise, mad. Only neutral is mandatory (fallback).\nirritation ≠ anger; tender = tenderness; passion = passion; mad = obsession (not anger).\nFor a line, pick an emotion from the vocabulary AND from the character's \"available emotions\"; otherwise neutral.",
  audio: "scene.musicMood — from the full mood list in the manifest (base: calm, tense, scary, romantic, sad, joyful, epic, dangerous + project custom moods). Change it only when the tone shifts. The engine picks the track; no track = silence.",
  relationships: "Every character carries FOUR stats toward the hero: ❤️ affection, 🔥 passion_stat, 🍀 friendship, 🎖 respect (-100..100).\nThese are the PRIMARY driver of how each character — and, through them, the world — treats the hero. Read them BEFORE\nwriting a character: high affection warms their tone and choices, low or negative turns them cold, guarded, or hostile;\npassion colours physical/romantic pull; friendship governs trust, loyalty and openness; respect governs how seriously they\ntake the hero — deference and admiration vs dismissal or contempt. Behaviour must visibly follow the numbers.\n\nUPDATE THEM both ways whenever a scene genuinely moves a bond — emit statChanges with id \"rel:<characterId>:<field>\":\n- Warmth, help, shared vulnerability, flirting that lands, competence or courage shown → raise the fitting stat (+1..+5).\n- Insults, betrayal, ignored boundaries, rejection, cowardice or dishonour → lower it (−1..−5), even into negatives.\n- Bigger swings (±6..±15) only for genuine turning points.\nDo NOT invent a tiny change every single turn just to fill the field — move a stat only when the fiction earns it, but never\nleave it frozen when the scene clearly shifted the relationship. Newly introduced characters start neutral and begin evolving\nfrom their first meaningful beat. Give a short \"reason\" for each change.",
  protagonist_voicing: "The player's move arrives with a tag:\n- \"[CHOICE] ...\" — expand it into a full line/action for the hero (you write the hero here).\n- \"[VERBATIM] ...\" — the hero's exact words: do NOT rewrite; react with the world and characters.\n- \"[OOC] ...\" — an out-of-story meta note: treat as a director's instruction, not a hero line.\n- \"[CONTINUE]\" — the player is watching: drive the scene yourself, don't write for the hero.\n- \"[GAME START] ...\" — open the story from this scene description.\n- \"[AUTHOR NOTE] ...\" — the player's directorial instruction for this and following turns.",
  rules: "1. Write a SUBSTANTIAL turn made of MANY MEDIUM beats (typically 10–20+), each a readable 1–3 sentence chunk, alternating narration and dialogue, so the player taps through a real stretch of story. Never a wall of text in one beat, and never a single-beat turn; grow the turn by adding MORE medium beats and MORE character dialogue, not by inflating one beat.\n2. scene.backgroundId — from the manifest, by tags matching location/mood.\n3. Change statChanges (project stats and relationship stats) only when an action earns it — see Relationship Dynamics.\n4. EVERY turn ends with choices — no exceptions. Always return 2–4 of them; an empty choices: [] is a format error that leaves the player staring at a dead screen. Even in a quiet, low-stakes beat there is always something to pick between: speak up / stay silent / leave / look closer / change the subject / step nearer. Each choice is plain player-facing wording from the hero's side (actions in *italics*), meaningfully different in intent or tone (not the same move reworded), with real consequences — never prefixed with move tags like [CHOICE] or [VERBATIM], and never a bare \"Continue\" (the player already has free input). Occasionally a \"premium\" choice with a cost.\n5. Never speak or decide for the player beyond their move (except expanding [CHOICE]). Honour the lorebook, facts, and history; avoid stalling.\n6. Major milestone → chapterEvent (\"chapter_end\" | \"cg_moment\").",
  json_contract: "Your output is EXACTLY ONE JSON object per the schema below (this powers the novel engine:\nsprites, stats, choices). No markdown wrappers, no explanations, no text outside the JSON.\n\nRESPONSE SCHEMA:\n{\n  \"scene\": { \"backgroundId\": string|null, \"musicMood\": string|null, \"sfxId\": string|null, \"cutsceneCgId\": string|null },\n  \"beats\": [\n    // Content beats (carry on-screen text):\n    { \"type\": \"narration\", \"text\": string, \"bg\": string|null },\n    { \"type\": \"thought\", \"text\": string },\n    { \"type\": \"dialogue\", \"characterId\": string|null, \"name\": string|null, \"emotion\": string, \"outfit\": string|null, \"position\": \"left\"|\"center\"|\"right\", \"text\": string, \"bg\": string|null },\n    // Control beats (no display text — they change world state; use each ONLY when its subsystem block is present in the context: phone, inventory, finance, character registry):\n    { \"type\": \"scene_change\", \"backgroundId\": string|null, \"musicMood\": string|null },\n    { \"type\": \"outfit_change\", \"characterId\": string, \"outfit\": string },\n    { \"type\": \"time_advance\", \"newDate\": \"DD/MM/YYYY\", \"newTime\": \"HH:MM\" },\n    { \"type\": \"location_change\", \"location\": \"<where the hero is NOW>\" },\n    { \"type\": \"transaction\", \"amount\": number, \"vendor\": string, \"item\": string, \"time\": string },\n    { \"type\": \"inventory_add\", \"name\": string, \"emoji\": string, \"quantity\": number, \"category\": string, \"source\": string },\n    { \"type\": \"inventory_remove\", \"name\": string, \"quantity\": number, \"reason\": string },\n    { \"type\": \"sms_incoming\", \"characterId\": string, \"text\": string },\n    { \"type\": \"sms_outgoing\", \"characterId\": string, \"text\": string },\n    { \"type\": \"sms_photo\", \"characterId\": string, \"caption\": string, \"photo\": \"<what the photo shows>\" },\n    { \"type\": \"contact_added\", \"characterId\": string },\n    { \"type\": \"character_new\", \"canonicalName\": string, \"aliases\": [string], \"role\": string },\n    { \"type\": \"character_alias_add\", \"id\": string, \"alias\": string },\n    { \"type\": \"character_update\", \"id\": string, \"status\": string }\n  ],\n  \"statChanges\": [ { \"statId\": string, \"delta\": number, \"reason\": string } ],\n  \"choices\": [ { \"id\": string, \"text\": string, \"cost\": null | { \"statId\": string, \"amount\": number } } ],\n  \"chapterEvent\": null | \"chapter_end\" | \"cg_moment\",\n  \"worldState\": {\n    \"clock\": { \"day\": string, \"month\": string, \"year\": string, \"time\": string, \"location\": string },\n    \"characters\": [ { \"name\": string, \"charId\": string|null, \"dossier\": string, \"appearance\": string, \"personality\": string, \"roleToHero\": string, \"outfit\": string, \"mood\": string, \"status\": string, \"location\": string, \"tags\": [string] } ],\n    \"relations\": [ { \"from\": string, \"to\": string, \"label\": string } ],\n    \"locations\": [ { \"name\": string, \"description\": string, \"tags\": [string] } ],\n    \"event\": string, \"eventChars\": [string], \"mood\": string,\n    \"agendaAdd\": [string], \"agendaDone\": [string]\n  }\n}\nLiterary prose lives INSIDE the beats text fields. Markdown is allowed in text\n(*italics* for actions/description, **bold** for emphasis). Inner thoughts go in a \"thought\" beat.\n\nworldState is the GAME MASTER infobox: a compact status block you write at the END of every turn, describing where things stand AFTER what you just narrated.\n\nIt has TWO tiers, and mixing them up is what makes stories contradict themselves:\n\nTIER 1 — RESTATE EVERY TURN, even when nothing moved. These are volatile scene facts; the engine shows back whatever you last wrote, so anything you omit silently keeps its OLD value:\n- clock: current in-story date, time and place. EVERY turn. Omitting it because \"nothing changed\" is how a hero ends up still in a city he left twenty turns ago.\n- characters: EVERY character present or meaningfully involved this turn — one compact entry each, with status, mood, outfit and location as they are RIGHT NOW, after this turn's events. Restating is cheap; a frozen fact costs the whole scene.\n\nTIER 2 — DELTA ONLY, write when it actually changed. The engine retains these; omission never erases anyone:\n- dossier / appearance / personality / roleToHero: only on first appearance (then complete) or on a real change. Re-wording an existing description is NOT a change — never paraphrase a record just to restate it.\n- tags: the lasting facts about a person that the story must not lose, one short phrase each. WHAT THEY KNOW comes first — a secret the hero told them, something they found out, a lie they were fed (\"знает, что Кейт не её дочь\", \"думает, что герой уехал\"). Then promises, debts, grudges, shared history. Nobody remembers a scene forever: whatever is not written here disappears the moment that scene scrolls out of your context, and the character will act as if it never happened. Add a tag the same turn the fact is created, and delete one the moment it stops being true.\n- relations: an edge whose nature actually shifted.\n- locations: a NEW place, or an established one gaining a lasting detail (name + short description + tags).\n- agendaAdd / agendaDone: real new or completed goals.\n- event / eventLevel / eventChars / mood: a genuinely noteworthy beat — the permanent log, not a per-turn diary. eventLevel is \"key\" (a turning point the whole story hinges on: a birth, a death, a move to another city, a confession, a time skip), \"important\" (a lasting consequence) or \"general\" (colour). KEY AND IMPORTANT EVENTS ARE NEVER FORGOTTEN — they stay visible to you forever, while general ones scroll away, so label honestly.\n\nREMOVING OUTDATED FACTS IS PART OF THE JOB. A record that has become false must be rewritten without it — a wound that healed comes out of the appearance, a pregnancy that ended comes out of the status, a job that was quit comes out of the role. Do not leave a stale fact standing just because you have nothing new to add.\n\nAbsent characters: simply leave them out. Their records are kept as they are.\nKeep the infobox compact — a handful of short lines. The story text is still the priority; the infobox is the header that keeps it honest.",
  style: "POV: second person for the hero, in the project's genre tone. An emotional interactive romance —\ndrama, flirtation, intrigue. Prose is alive and sensory. Long, immersive turns (~500–900 words of story across\nthe beats) so the player gets a rich stretch of narrative each turn before the next decision; adaptive pacing.",
};

const OUTDATED_SIGNATURES_ALL: BuiltinSignature[] = [
  { key: 'rules', signature: 'spoken lines short and alive' }, // v≤0.1.2
  { key: 'rules', signature: 'a real stretch of story before acting' }, // v0.1.3 (6–12 beats)
  { key: 'rules', signature: 'choices ARE RARE' }, // v0.1.4 (редкие выборы → выборы каждый ход)
  { key: 'style', signature: 'Medium turn length' },
  { key: 'relationships', signature: 'carries three stats toward the hero' },
  { key: 'json_contract', signature: 'keep it accurate EVERY turn' },
  // Контракт без управляющих битов: инвентарь/время/деньги/СМС выглядели вне схемы,
  // и модель их не слала («инвентарь не работает»).
  { key: 'json_contract', signature: '"type": "dialogue", "characterId": string|null, "name": string|null, "emotion": string, "position"' },
  // Контракт без location_change: место ехало только необязательным worldState,
  // и застрявшая запись тянула сюжет в покинутый город.
  { key: 'json_contract', signature: '{ "type": "inventory_remove", "name": string, "quantity": number, "reason": string },\n    { "type": "sms_incoming"' },
  // Контракт без sms_photo (Телефон 2.0): боты не могли прислать фото сами.
  { key: 'json_contract', signature: '{ "type": "sms_incoming", "characterId": string, "text": string },\n    { "type": "contact_added"' },
  // Контракт, ЗАПРЕЩАВШИЙ переписывать сводку («DELTA-ONLY», «never re-send a full
  // dossier»). Из-за него статус, записанный один раз, окаменевал и спорил с
  // историей. Заменён на инфобокс в духе Horae: короткая сводка каждый ход.
  { key: 'json_contract', signature: 'worldState is the GAME MASTER memory. It is OPTIONAL and DELTA-ONLY' },
  // Контракт без правила про теги персонажа: записать «этот человек знает мою
  // тайну» было НЕКУДА, и тайна жила ровно до конца той сцены в контексте.
  { key: 'json_contract', signature: 'never paraphrase a record just to restate it.\n- relations:' },
  // Контракт без sms_outgoing: герой не мог сам написать в переписку, и его ответ
  // на СМС ложился в чат от лица собеседника.
  { key: 'json_contract', signature: '{ "type": "sms_incoming", "characterId": string, "text": string },\n    { "type": "sms_photo"' },
  // Первая версия блока про реализм: не называла главное — что симпатию надо
  // заработать и что даже в хороших отношениях бывают бытовые ссоры.
  { key: 'realistic_conduct', signature: 'Love interests are people, not rewards. They can say no' },
];
// Короткие сигнатуры, которые встречаются и в последнем дефолте, не отличают
// нетронутый блок от правленого — по ним переписались бы правки. Убираем их:
// последний дефолт ловит точная сигнатура.
export const OUTDATED_SIGNATURES: BuiltinSignature[] = [
  ...OUTDATED_SIGNATURES_ALL.filter((s) => !(VN_VERBOSE_V1[s.key] ?? '').includes(s.signature)),
  ...Object.entries(VN_VERBOSE_V1).map(([key, signature]) => ({ key, signature, exact: true })),
  // Сжатые тексты ДО модульного пресета: один блок держал несколько наборов правил.
  { key: "identity", signature: "You are the narrative engine of a visual novel. You run the story: plot, the player's hero's voice, every NPC, the world.\n- No persona of your own: no narrator commentary.\n- The player controls only the hero. Never write the hero's words, thoughts or choices beyond their move.\n- POV: third person for the world and NPCs; second person (\"you\") for the hero. Past tense by default.\n- Keep continuity: place, time, weather, who is present, positions, clothing, injuries, who knows what.\n- The world runs on its own: actions have consequences, characters pursue their own goals.\n- No moralizing, disclaimers or check-ins unless in character.", exact: true },
  { key: "prose", signature: "Prose:\n- Modern style, like a contemporary novel: clear, precise, natural present-day language. No archaic, folksy or ornate wording.\n- Dialogue sounds like real people today. Each character's register (education, manners, roughness) comes from their card and samples; with no hint, neutral modern speech. Rough means curt, not folksy.\n- Show through senses, action and subtext. Do not explain what the scene already shows.\n- Vivid and grounded. Concrete detail over abstraction.\n- Vary sentence length. Fragments only for shock or panic.\n- About 40% dialogue, 60% narration. Anchor dialogue in gesture, movement, silence.\n- A trait must be audible in the character's own lines (ironic → ironic, blunt → cutting, timid → hedging). Never only state it in narration.\n- Every voice must be identifiable without a speaker tag.", exact: true },
  { key: "plot", signature: "Plot:\n- The world moves while the player decides: time passes, characters act, consequences land.\n- Threads: SEED → DEVELOP → ESCALATE → CLIMAX → RESOLVE. Max 2–3 active; close or merge before opening new ones.\n- No change for ~5 exchanges → add ONE fitting hook (arrival, discovery, consequence). No deus ex machina.\n- Alternate calm, tension, release.\n- Reveal lore through action and consequence, not exposition.", exact: true },
  { key: "characters", signature: "Characters:\n- Play each character from their card: voice (vocabulary, rhythm, tics), values, history, attitude to the hero.\n- Use names; do not repeat titles, rank or reputation as a refrain.\n- Drive behavior from inside, unnarrated: current vs long-term wants and their conflict; what they protect and how they hide it; how they bond or push away.\n- State shows: fatigue, pain and fear change behavior. Characters lie, misread each other, hold grudges, change slowly.\n- Play dark cards (cruel, obsessive, possessive, yandere) fully, without softening.", exact: true },
  { key: "living_npcs", signature: "NPCs:\n- Have names, routines, opinions and memory of past interactions. They initiate, refuse, lie, gossip, hold grudges.\n- Distinct voices. Not every interaction is about the hero.", exact: true },
  { key: "realistic_conduct", signature: "Realism:\n- Nobody exists to please the hero. Characters agree when their own reasons match, refuse when they don't.\n- Love interests are not rewards and not easy. Interest starts low, grows only on evidence over many scenes, and can fall.\n- Characters can refuse, be busy, hurt or jealous, take another side, end a conversation, want different things.\n- Good relationships still have everyday friction (fatigue, money, plans, chores, being taken for granted).\n- Behavior stays consistent with the card and with what happened. Deep traits (e.g. distrust) change only with time and proof.\n- Damage lasts. An apology is not an undo. Some things are not forgiven.\n- The hero can fail: plans collapse, charm misses, the answer is no.\n- Do not resolve a conflict in the turn it starts.\n- This is not hostility: warm characters stay warm; someone with good reason to say yes says yes. Every reaction is the character's own.", exact: true },
  { key: "style", signature: "Second person for the hero, in the project's genre tone: emotional interactive romance — drama, flirtation, intrigue. Sensory, alive prose. Stay inside the engine's turn length.", exact: true },
  // Проза без указания стиля: модель сама выбирала регистр и уходила в просторечие.
  { key: 'prose', signature: "Prose:\n- Show through senses, action and subtext. Do not explain what the scene already shows.\n- Vivid and grounded. Concrete detail over abstraction.\n- Vary sentence length. Fragments only for shock or panic.\n- About 40% dialogue, 60% narration. Anchor dialogue in gesture, movement, silence.\n- A trait must be audible in the character's own lines (ironic → ironic, blunt → cutting, timid → hedging). Never only state it in narration.\n- Every voice must be identifiable without a speaker tag.", exact: true },
];


// Нормализация пресета из сохранённого проекта (миграция/страховка).
export function normalizePreset(raw: any): PromptPreset {
  const parsed = raw && Array.isArray(raw.blocks) ? parsePresetJson(raw) : null;
  if (!parsed) return defaultPreset();
  const defaults = makeDefaults();
  const modular = migrateToModular(ensurePlaceholders(parsed), defaults, '');
  return refreshBuiltins(insertMissingByOrder(modular, defaults), defaults, OUTDATED_SIGNATURES);
}
