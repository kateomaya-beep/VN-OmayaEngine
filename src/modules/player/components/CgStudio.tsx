import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, AssetImage } from '../../../shared/ui';
import { useLang } from '../../../shared/i18n';
import { usePlayerStore } from '../playerStore';
import { composeCgPrompt } from '../../../ai/imagePrompt';
import { renderImage, resolveCast, type RefReport } from '../../../ai/imageCast';
import { resolvePerson, type Person } from '../../../ai/characterRegistry';
import { StylePresetBar } from './StylePresetBar';
import { scenePeople, DEFAULT_ILLUSTRATE } from '../../../ai/illustrations';
import { stripStateBlock } from '../../../ai/rpResponse';
import { ImageConnectionField } from '../../shared/ImageConnectionField';
import { imageGenFor, useImageConnection } from '../../../ai/imageConnection';
import { getAssetBlob, putAsset, deleteAsset } from '../../../storage/db';
import { uploadAsset } from '../../../storage/assetOps';
import { uid } from '../../../shared/utils';
import {
  defaultImageGenConfig,
  defaultNaiConfig,
  normalizeNarrativeMode,
  IMAGE_ASPECT_RATIOS,
  IMAGE_ASPECT_LABELS,
  IMAGE_SIZE_TIERS,
  type AssetMeta,
  type ImageGenConfig,
  type NaiImageConfig,
  type ImageAspectSetting,
  type ImageSizeTier,
} from '../../../shared/types';
import { NovelAiSettings, NaiAppearanceTags } from './NovelAiSettings';
import { useConnPanel } from '../../shared/connPanelStore';
import { ImageChat } from './ImageChat';
import { ExtBlocksPanel } from './ExtBlocksPanel';
import { NaiSentDetails } from './NaiSentDetails';
import { pushBlockOutput } from '../../../ai/extBlocks';

type Stage = 'idle' | 'analyze' | 'draw' | 'done' | 'error';
interface Result {
  blobKey: string;
  blob: Blob;
  url: string;
  refs?: RefReport;
}

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// CG-студия (см. заявку): воркер по сцене собирает промпт → image-API (Nano Banana/
// OpenAI) с рефами → красивый reveal (скачать/удалить/в галерею) + галерея кат-сцен
// проекта. Настройки, системный промпт воркера, стиль-пресеты и рефы — здесь же.
export function CgStudio({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { lang } = useLang();
  const L = (ru: string, en: string) => (lang === 'en' ? en : ru);
  const s = usePlayerStore();
  const project = s.project;
  const state = s.state;

  const [stage, setStage] = useState<Stage>('idle');
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  // Состав кадра: null — авто (решает воркер по тексту сцены), массив — ручной выбор.
  const [castOverride, setCastOverride] = useState<string[] | null>(null);
  // Общее подключение к image-API: подписка, чтобы студия видела правки из окна
  // «Подключение к ИИ», и снимок «открыт ли раздел подключения» на момент открытия.
  useImageConnection((x) => x.conn);
  const connOpenAtStart = useMemo(() => open && !imageGenFor(project).model, [open]);
  const [lastCast, setLastCast] = useState<string[] | null>(null); // кто попал в прошлый кадр
  // По сцене (воркер сам собирает промпт) или ручной режим — чат с ассистентом.
  const [mode, setMode] = useState<'scene' | 'chat'>('scene');
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (result) URL.revokeObjectURL(result.url);
  }, [result]);

  if (!open || !project || !state) return null;
  // Подключение — общее (провайдер, адрес, модель), остальное — проекта.
  const ig: ImageGenConfig = imageGenFor(project);
  // В текстовом РП спрайтов на сцене нет: кто рядом — по Game Master, что
  // происходит — по последнему ответу рассказчика.
  const rp = normalizeNarrativeMode(project.mode) === 'rp';
  const people = scenePeople(project, state);
  const lastStory = rp ? [...state.history].reverse().find((m) => m.role === 'assistant') : undefined;
  const ill = ig.illustrate ?? DEFAULT_ILLUSTRATE;
  const illCount = Object.values(ig.illustrations || {}).filter((x) => x.status === 'done').length;

  function patchIG(patch: Partial<ImageGenConfig>) {
    s.patchProject((p) => {
      p.imageGen = { ...(p.imageGen ?? defaultImageGenConfig()), ...patch };
    });
  }
  // NovelAI: свои настройки (теги стиля, пресеты, рефы V4.5, промпт воркера).
  const isNai = ig.providerKind === 'novelai';
  function patchNai(patch: Partial<NaiImageConfig>) {
    s.patchProject((p) => {
      const cur = p.imageGen ?? defaultImageGenConfig();
      p.imageGen = { ...cur, nai: { ...(cur.nai ?? defaultNaiConfig()), ...patch } };
    });
  }
  // Два независимых слота на персонажа: внешность (лицо/волосы/телосложение) и
  // одежда (наряд). Одежда без авто-подстановки: спрайт как реф одежды бесполезен.
  type RefKind = 'appearance' | 'outfit';
  const refMap = (cur: ImageGenConfig, kind: RefKind) =>
    kind === 'outfit' ? { ...(cur.outfitReferences || {}) } : { ...cur.references };
  const withRefMap = (cur: ImageGenConfig, kind: RefKind, refs: Record<string, string>): ImageGenConfig =>
    kind === 'outfit' ? { ...cur, outfitReferences: refs } : { ...cur, references: refs };

  function setRef(charId: string, kind: RefKind, assetId?: string) {
    s.patchProject((p) => {
      const cur = p.imageGen ?? defaultImageGenConfig();
      const refs = refMap(cur, kind);
      if (assetId) refs[charId] = assetId;
      else delete refs[charId];
      p.imageGen = withRefMap(cur, kind, refs);
    });
  }

  // Нейтральный базовый спрайт персонажа — авто-референс внешности.
  const autoRefAsset = (charId: string): string | undefined => {
    const c = project.characters.find((x) => x.id === charId);
    if (!c) return undefined;
    return c.sprites.neutral || Object.values(c.sprites)[0];
  };
  const effRefAsset = (charId: string): string | undefined => ig.references[charId] || autoRefAsset(charId);
  const outfitRefAsset = (charId: string): string | undefined => ig.outfitReferences?.[charId];

  // Кому вообще можно задать реф. Не только персонажам проекта: у мамы, папы или
  // любого, кого нашёл Game Master, карточки нет — а рисовать их надо (аватарки,
  // фото от них). Ключ реф-мапы = id записи, они между источниками не пересекаются.
  type RefTarget = { id: string; name: string; note?: string; custom?: boolean };
  const refTargets: RefTarget[] = [];
  const seenRef = new Set<string>();
  const pushTarget = (t: RefTarget) => {
    if (t.id && !seenRef.has(t.id)) {
      seenRef.add(t.id);
      refTargets.push(t);
    }
  };
  for (const c of project.characters) pushTarget({ id: c.id, name: c.name });
  for (const r of state.gm.registry || []) {
    pushTarget({ id: r.id, name: r.canonicalName, note: L('найден Game Master', 'found by Game Master') });
  }
  for (const ct of state.phone?.contacts || []) {
    if (ct.characterId || ct.registryId) continue; // уже покрыт выше
    pushTarget({ id: ct.id, name: ct.name || ct.id, note: L('контакт в телефоне', 'phone contact') });
  }
  // Свои рефы — кого нет в истории (персонаж из аниме, гость): по имени в промпте.
  for (const c of ig.customRefs || []) {
    pushTarget({ id: c.id, name: c.name, note: c.aliases.length ? `${L('свой', 'custom')} · ${c.aliases.join(', ')}` : L('свой реф', 'custom ref'), custom: true });
  }
  function addCustomRef(name: string, aliases: string): string {
    const id = uid('refp');
    s.patchProject((p) => {
      const cur = p.imageGen ?? defaultImageGenConfig();
      const list = aliases.split(',').map((a) => a.trim()).filter(Boolean);
      p.imageGen = { ...cur, customRefs: [...(cur.customRefs || []), { id, name: name.trim(), aliases: list }] };
    });
    return id;
  }
  function removeCustomRef(id: string) {
    s.patchProject((p) => {
      const cur = p.imageGen ?? defaultImageGenConfig();
      const refs = { ...cur.references };
      const outfit = { ...(cur.outfitReferences || {}) };
      delete refs[id];
      delete outfit[id];
      p.imageGen = { ...cur, customRefs: (cur.customRefs || []).filter((c) => c.id !== id), references: refs, outfitReferences: outfit };
    });
  }

  async function uploadRef(charId: string, kind: RefKind, file: File) {
    const asset = await uploadAsset(file, 'icon'); // 'icon' — не попадает в манифест сцены ИИ
    asset.name = `ref_${kind}_${charId}`;
    await s.patchProject((p) => {
      if (!p.assets.some((a) => a.id === asset.id)) p.assets.push(asset);
      const cur = p.imageGen ?? defaultImageGenConfig();
      p.imageGen = withRefMap(cur, kind, { ...refMap(cur, kind), [charId]: asset.id });
    });
  }

  async function generate() {
    if (!project || !state) return;
    setError('');
    setResult(null);
    setPrompt('');
    setStage('analyze');
    setElapsed(0);
    const start = Date.now();
    timerRef.current = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 250);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const { prompt: p, aspectRatio: workerAspect, cast, blockOutput } = await composeCgPrompt(project, state, ig.systemPrompt, {
        onlyCharacterIds: castOverride ?? undefined,
        ...(rp ? { people, recent: lastStory ? stripStateBlock(lastStory.content) : undefined } : {}),
      });
      if (controller.signal.aborted) return;
      // Вывод внешнего блока — его «прошлый вывод» в следующий раз (одежда, раны, позы).
      if (blockOutput)
        void s.patchProject((pr) => {
          pr.imageGen = pushBlockOutput(pr.imageGen ?? defaultImageGenConfig(), blockOutput.blockId, blockOutput.output);
        });
      setPrompt(p);
      setStage('draw');

      // Кто реально в кадре. Ручной выбор важнее; иначе — строка CAST от воркера
      // (он прочитал момент и назвал участников); если её нет — все, кто на сцене.
      // Именно это отсекает NPC, который «на сцене», но в кат-сцене не участвует:
      // раньше ему всё равно уходил референс, и он лез в каждый кадр.
      //
      // Имена из CAST разрешаем через общий механизм личности: раньше они
      // сверялись только с персонажами проекта, и человек из реестра Game Master
      // (у кого анкеты нет) не получал ни описания внешности, ни рефа.
      let inFrame: Person[];
      if (castOverride) {
        inFrame = castOverride
          .map((id) => resolvePerson(project, state, { id }))
          .filter((x): x is Person => !!x);
      } else if (cast) {
        inFrame = resolveCast(project, state, cast);
      } else {
        inFrame = rp
          ? people
          : state.onScreen
              .map((o) => resolvePerson(project, state, { id: o.characterId }))
              .filter((x): x is Person => !!x);
      }
      const uniq: Person[] = [];
      for (const person of inFrame) if (!uniq.some((x) => x.id === person.id)) uniq.push(person);
      setLastCast(uniq.map((x) => x.name));

      // Стиль, описания людей в кадре и их референсы — общей сборкой (та же,
      // что у селфи, фото от ботов и быстрых действий).
      const { blob, refs } = await renderImage(project, state, {
        prompt: p,
        cast: uniq,
        withOutfit: true,
        // «Авто» — кадр выбрал воркер (строка ASPECT в конце промпта).
        aspectRatio: ig.aspectRatio === 'auto' ? workerAspect || '16:9' : undefined,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const blobKey = uid('blob');
      await putAsset(blobKey, blob);
      setResult({ blobKey, blob, url: URL.createObjectURL(blob), refs });
      setStage('done');
    } catch (e) {
      if (controller.signal.aborted) return;
      setError((e as Error).message);
      setStage('error');
    } finally {
      if (timerRef.current) clearInterval(timerRef.current);
      abortRef.current = null;
    }
  }

  function cancel() {
    abortRef.current?.abort();
    if (timerRef.current) clearInterval(timerRef.current);
    setStage('idle');
  }

  async function discardResult() {
    if (!result) return;
    URL.revokeObjectURL(result.url);
    await deleteAsset(result.blobKey);
    setResult(null);
    setStage('idle');
  }

  async function saveToGallery() {
    if (!result) return;
    const name = (prompt.split(/[\s,.]+/).slice(0, 4).join(' ') || 'CG').slice(0, 40);
    const asset: AssetMeta = {
      id: uid('cg'),
      type: 'cg',
      name,
      generated: true,
      blobKey: result.blobKey,
      mime: result.blob.type || 'image/png',
    };
    await s.patchProject((p) => {
      if (!p.assets.some((a) => a.id === asset.id)) p.assets.push(asset);
      const cur = p.imageGen ?? defaultImageGenConfig();
      p.imageGen = { ...cur, gallery: [...cur.gallery, asset.id] };
    });
    // Blob уже сохранён под result.blobKey — просто отвязываем UI (в галерею уже попал).
    setResult(null);
    setStage('idle');
  }

  async function galleryDownload(assetId: string) {
    const a = project!.assets.find((x) => x.id === assetId);
    if (!a) return;
    const b = await getAssetBlob(a.blobKey);
    if (b) downloadBlob(b, `${a.name || 'cg'}.png`);
  }
  function galleryDelete(assetId: string) {
    if (!window.confirm(L('Удалить эту кат-сцену из галереи?', 'Delete this cut-scene from the gallery?'))) return;
    s.patchProject((p) => {
      const cur = p.imageGen ?? defaultImageGenConfig();
      p.imageGen = { ...cur, gallery: cur.gallery.filter((id) => id !== assetId) };
      const a = p.assets.find((x) => x.id === assetId);
      p.assets = p.assets.filter((x) => x.id !== assetId);
      // Картинка из ручного режима остаётся в переписке — её файл не трогаем.
      const inChat = !!a && (cur.chat || []).some((m) => m.images?.includes(a.blobKey));
      if (a && !inChat) void deleteAsset(a.blobKey);
    });
  }
  function showInScene(assetId: string) {
    usePlayerStore.setState({ cg: assetId });
    onClose();
  }

  const busy = stage === 'analyze' || stage === 'draw';
  const galleryAssets = ig.gallery
    .map((id) => project.assets.find((a) => a.id === id))
    .filter((a): a is AssetMeta => !!a);
  const presentChars: { id: string; name: string }[] = rp
    ? people.map((p) => ({ id: p.id, name: p.name }))
    : project.characters.filter((c) => state.onScreen.some((o) => o.characterId === c.id));

  return (
    <Modal open={open} onClose={onClose} title={rp ? L('🎬 Студия', '🎬 Studio') : L('🎬 CG-студия', '🎬 CG Studio')} wide>
      <div className="max-h-[74vh] overflow-y-auto scrollbar-thin space-y-4 pr-1">
        {/* ИЛЛЮСТРАЦИИ В ТЕКСТЕ (только РП): рассказчик сам отмечает важный
            момент, движок рисует его и ставит картинку в ответ. */}
        {rp && (
          <div className="rounded-xl border border-[rgba(180,150,255,0.25)] bg-panel2/60 p-3">
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                className="mt-1"
                checked={ill.enabled}
                onChange={(e) => patchIG({ illustrate: { ...ill, enabled: e.target.checked } })}
              />
              <span>
                <span className="text-sm font-semibold">🖼 {L('Иллюстрации в тексте', 'Illustrations in the text')}</span>
                <span className="block text-[11px] text-gray-400 mt-0.5">
                  {L(
                    'Рассказчик сам решает, когда момент того стоит (признание, первая встреча, драка, красивое место), и ставит картинку прямо в ответ — сразу, без вопросов. Рисуется по стилю, референсам и промпту воркера ниже.',
                    'The narrator decides when a moment deserves a picture and puts it right into the reply. Drawn with the style, references and worker prompt below.'
                  )}
                </span>
              </span>
            </label>
            {ill.enabled && (
              <div className="mt-2.5">
                <div className="flex gap-1.5 flex-wrap mb-2 nf-ill-mode">
                  {(['story', 'every'] as const).map((m) => (
                    <button
                      key={m}
                      className={`chip !px-2.5 !py-1 text-xs nf-ill-${m} ${(ill.mode ?? 'story') === m ? 'bg-accent2 text-white' : ''}`}
                      onClick={() => patchIG({ illustrate: { ...ill, mode: m } })}
                    >
                      {m === 'story' ? L('📖 По сюжету', '📖 By the story') : L('🔁 Каждые N ответов', '🔁 Every N replies')}
                    </button>
                  ))}
                </div>
                <label className="label">
                  {(ill.mode ?? 'story') === 'every'
                    ? L(
                        `Картинка к каждому ${ill.minGap === 1 ? 'ответу' : `${ill.minGap}-му ответу`}`,
                        `A picture for every ${ill.minGap === 1 ? 'reply' : `${ill.minGap}th reply`}`
                      )
                    : L(`Не чаще раза в ${ill.minGap} ${ill.minGap === 1 ? 'ход' : ill.minGap < 5 ? 'хода' : 'ходов'}`, `At most once every ${ill.minGap} turns`)}
                </label>
                <input
                  type="range"
                  min={1}
                  max={10}
                  step={1}
                  className="w-full"
                  value={ill.minGap}
                  onChange={(e) => patchIG({ illustrate: { ...ill, minGap: Number(e.target.value) } })}
                />
                <p className="text-[11px] text-gray-500 mt-1">
                  {(ill.mode ?? 'story') === 'every'
                    ? L(
                        `Рассказчик о картинках не знает: после ответа активный режим картинки («🧩» ниже) сам берёт последние сообщения и рисует, картинка встаёт под ответом. Нарисовано в этой истории: ${illCount}.`,
                        `The narrator is not involved: after the reply the active image mode draws it. Drawn so far: ${illCount}.`
                      )
                    : L(
                        `Пока срок не вышел, рассказчик об иллюстрациях не слышит. Нарисовано в этой истории: ${illCount}.`,
                        `Until then the narrator is not told about illustrations. Drawn so far: ${illCount}.`
                      )}
                  {!ig.model && <span className="text-amber-300"> {L('Сначала настройте подключение к image-API внизу.', 'Set up the image API below first.')}</span>}
                </p>
              </div>
            )}
          </div>
        )}
        {/* Режим: по сцене или ручной (чат с ассистентом картинок) */}
        <div className="flex gap-1.5 nf-studio-mode">
          <button
            className={`chip !px-3 !py-1.5 text-xs nf-mode-scene ${mode === 'scene' ? 'bg-accent2 text-white' : ''}`}
            onClick={() => setMode('scene')}
          >
            🎬 {L('По сцене', 'From the scene')}
          </button>
          <button
            className={`chip !px-3 !py-1.5 text-xs nf-mode-chat ${mode === 'chat' ? 'bg-accent2 text-white' : ''}`}
            onClick={() => setMode('chat')}
          >
            💬 {L('Ручной режим', 'Manual mode')}
            {!!ig.chat?.length && <span className="opacity-70"> · {ig.chat.filter((m) => m.role === 'user').length}</span>}
          </button>
        </div>
        {/* Блоки пресета — во все промпт-задачи студии (как рассказчику). */}
        <label className="flex items-start gap-2 text-xs text-gray-300 cursor-pointer nf-studio-preset -mt-1">
          <input
            type="checkbox"
            className="mt-0.5 nf-studio-preset-on"
            checked={ig.sendPreset !== false}
            onChange={(e) => patchIG({ sendPreset: e.target.checked })}
          />
          <span>
            📜 {L('Отправлять блоки пресета', 'Send preset blocks')}
            <span className="block text-[11px] text-gray-500">
              {L(
                'Включённые текстовые блоки активного пресета (правила, разрешения, тон) уходят с каждым промптом студии: «По сцене», иллюстрации во время игры, фоны, ручной режим. Формат ответа воркера главнее правил о ходе рассказчика.',
                'Enabled text blocks of the active preset go with every studio prompt task: scene, in-game illustrations, backgrounds, manual mode.'
              )}
            </span>
          </span>
        </label>
        {mode === 'chat' && <ImageChat project={project} state={state} L={L} />}
        {/* Режим картинки — внешний блок, который пишет промпт «По сцене» и для иллюстраций. */}
        {mode === 'scene' && <ExtBlocksPanel ig={ig} L={L} />}

        {/* Reveal результата */}
        {mode === 'scene' && result && (
          <div className="rounded-2xl overflow-hidden border border-[rgba(180,150,255,0.25)] bg-gradient-to-b from-[#241d33] to-[#0a0912] p-3 animate-[fadein_400ms]">
            <img src={result.url} alt="CG" className="w-full rounded-xl object-contain max-h-[52vh]" />
            {result.refs && <RefReportLine L={L} r={result.refs} />}
            <div className="flex gap-2 justify-end mt-3 flex-wrap">
              <button className="btn-ghost text-sm" onClick={() => downloadBlob(result.blob, 'cg.png')}>
                ⬇ {L('Скачать', 'Download')}
              </button>
              <button className="btn-ghost text-sm text-red-300" onClick={discardResult}>
                🗑 {L('Удалить', 'Delete')}
              </button>
              <button className="btn-primary text-sm" onClick={saveToGallery}>
                ⭐ {L('В галерею', 'Save to gallery')}
              </button>
            </div>
          </div>
        )}

        {/* Прогресс / кнопка генерации */}
        {mode === 'scene' && !result && (
          <div className="glass-panel p-4 !rounded-2xl">
            {busy ? (
              <div className="text-center py-4">
                <div className="inline-block w-8 h-8 border-[3px] border-[var(--pl-accent,#b18cff)] border-t-transparent rounded-full animate-spin mb-3" />
                <div className="text-sm text-[#eae6f7]">
                  {stage === 'analyze' ? L('Анализирую сцену…', 'Analysing the scene…') : L('Рисую изображение…', 'Painting the image…')}
                </div>
                <div className="text-xs text-gray-500 mt-1">
                  {L('Стадия', 'Stage')} {stage === 'analyze' ? '1/2' : '2/2'} · {elapsed}s
                </div>
                {prompt && stage === 'draw' && (
                  <div className="text-[11px] text-gray-500 mt-2 max-w-md mx-auto line-clamp-3">{prompt}</div>
                )}
                <button className="btn-ghost text-xs mt-3" onClick={cancel}>
                  ✕ {L('Отменить', 'Cancel')}
                </button>
              </div>
            ) : (
              <div className="text-center py-2">
                <button className="btn-primary" onClick={generate}>
                  🎬 {L('Сгенерировать CG по текущей сцене', 'Generate a CG from the current scene')}
                </button>
                {/* Состав кадра. «Авто» — воркер сам решает по тексту момента, кто
                    в нём участвует: персонаж может быть «на сцене», но к этой
                    кат-сцене отношения не иметь. Чипы — ручное переопределение. */}
                <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
                  <span className="text-[11px] text-gray-500">{L('В кадре:', 'In frame:')}</span>
                  <button
                    className={`chip !px-2.5 !py-1 text-xs ${castOverride === null ? 'bg-accent2 text-white' : ''}`}
                    onClick={() => setCastOverride(null)}
                    title={L('Решает ИИ по тексту сцены', 'The AI decides from the scene text')}
                  >
                    ✨ {L('авто', 'auto')}
                  </button>
                  {presentChars.map((c) => {
                    const on = castOverride === null ? false : castOverride.includes(c.id);
                    return (
                      <button
                        key={c.id}
                        className={`chip !px-2.5 !py-1 text-xs ${on ? 'bg-accent2 text-white' : ''}`}
                        onClick={() =>
                          setCastOverride((prev) => {
                            const base = prev ?? [];
                            return base.includes(c.id) ? base.filter((x) => x !== c.id) : [...base, c.id];
                          })
                        }
                      >
                        {c.name}
                      </button>
                    );
                  })}
                </div>
                <div className="text-[11px] text-gray-500 mt-1.5">
                  {presentChars.length === 0
                    ? L('На сцене никого — выйдет CG окружения/настроения.', 'Nobody on stage — an environment/mood CG.')
                    : castOverride === null
                      ? lastCast
                        ? L(
                            `В прошлый раз ИИ взял: ${lastCast.length ? lastCast.join(', ') : 'никого (кадр без людей)'}`,
                            `Last time the AI picked: ${lastCast.length ? lastCast.join(', ') : 'nobody (a shot without people)'}`
                          )
                        : L(
                            'ИИ сам выберет, кто участвует в этом моменте — остальные в кадр не попадут.',
                            'The AI picks who belongs in this moment — the rest stay out of frame.'
                          )
                      : castOverride.length
                        ? L('Ручной состав кадра.', 'Manual cast.')
                        : L('Никто не выбран — выйдет кадр без людей.', 'Nobody selected — a shot without people.')}
                </div>
                {error && <div className="text-xs text-red-400 mt-2">⚠️ {error}</div>}
              </div>
            )}
          </div>
        )}

        {/* Галерея кат-сцен проекта */}
        <div>
          <div className="text-xs uppercase tracking-wide text-gray-500 mb-2">
            {L('Галерея кат-сцен', 'Cut-scene gallery')} · {galleryAssets.length}
          </div>
          {galleryAssets.length === 0 ? (
            <p className="text-sm text-gray-600">{L('Пока пусто. Сгенерируй и сохрани CG.', 'Empty. Generate and save a CG.')}</p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {galleryAssets.map((a) => (
                <div key={a.id} className="rounded-xl overflow-hidden border border-white/10 bg-black/40 group relative">
                  <AssetImage blobKey={a.blobKey} className="w-full aspect-video object-cover" />
                  <div className="hover-only absolute inset-x-0 bottom-0 flex justify-center gap-1 p-1.5 bg-gradient-to-t from-black/80 to-transparent opacity-0 group-hover:opacity-100 transition-opacity">
                    {!rp && (
                      <button className="btn-ghost !px-2 !py-1 text-xs" title={L('В сцену', 'Show')} onClick={() => showInScene(a.id)}>
                        ▶
                      </button>
                    )}
                    <button className="btn-ghost !px-2 !py-1 text-xs" title={L('Скачать', 'Download')} onClick={() => galleryDownload(a.id)}>
                      ⬇
                    </button>
                    <button className="btn-ghost !px-2 !py-1 text-xs text-red-300" title={L('Удалить', 'Delete')} onClick={() => galleryDelete(a.id)}>
                      🗑
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Кадр: соотношение сторон + разрешение (у Nano Banana — родные параметры) */}
        <div>
          <div className="text-xs uppercase tracking-wide text-gray-500 mb-2">{L('Кадр', 'Frame')}</div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">{L('Соотношение сторон', 'Aspect ratio')}</label>
              <select
                className="input"
                value={ig.aspectRatio || 'auto'}
                onChange={(e) => patchIG({ aspectRatio: e.target.value as ImageAspectSetting })}
              >
                <option value="auto">{L('Авто — выбирает ИИ по сцене', 'Auto — the AI picks it')}</option>
                {IMAGE_ASPECT_RATIOS.map((r) => (
                  <option key={r} value={r}>
                    {lang === 'en' ? r : IMAGE_ASPECT_LABELS[r]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">{L('Разрешение', 'Resolution')}</label>
              <select
                className="input"
                value={ig.imageSize || '1K'}
                onChange={(e) => patchIG({ imageSize: e.target.value as ImageSizeTier })}
              >
                {IMAGE_SIZE_TIERS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                    {t === '1K' ? ' · ~1024px' : t === '2K' ? ' · ~2048px' : ' · ~4096px'}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <p className="text-[11px] text-gray-500 mt-1">
            {isNai
              ? L(
                  'NovelAI: соотношение пересчитывается в размер, кратный 64. С «Не тратить Anlas» — до ~1 Мп (832×1216, 1216×832, 1024×1024…), разрешение выше 1K тогда не действует.',
                  'NovelAI: the ratio becomes a size in multiples of 64. With "Do not spend Anlas" it stays under ~1 MP.'
                )
              : ig.providerKind === 'gemini'
              ? L(
                  '2K/4K умеет только Pro-модель Nano Banana — на остальных движок сам вернётся к 1K. Фон всегда рисуется горизонтальным, селфи — вертикальным.',
                  'Only the Nano Banana Pro model supports 2K/4K — others fall back to 1K automatically. Backgrounds are always landscape, selfies portrait.'
                )
              : ig.providerKind === 'openai_chat'
                ? L(
                    'На шлюзах-роутерах единого поля кадра нет: соотношение уходит и параметром, и текстом промпта — модель обычно его соблюдает. Фон рисуется горизонтальным, селфи — вертикальным.',
                    'Router gateways have no standard frame field: the ratio is sent both as a parameter and in the prompt. Backgrounds are landscape, selfies portrait.'
                  )
                : L(
                    'Соотношение и разрешение пересчитываются в размер в пикселях. Часть провайдеров принимает только свой список размеров.',
                    'Ratio and resolution are converted to a pixel size. Some providers accept only their own fixed sizes.'
                  )}
          </p>
        </div>

        {/* Стиль + пресеты */}
        {isNai ? (
          <NovelAiSettings project={project} ig={ig} patchNai={patchNai} L={L} />
        ) : (
        <div>
          <div className="flex items-center justify-between gap-2 flex-wrap mb-1">
            <label className="label !mb-0">{L('Стиль изображения', 'Image style')}</label>
            <StylePresetBar
              kind="text"
              L={L}
              current={() => ({ kind: 'text', style: ig.style, negative: ig.negativePrompt || '' })}
              onApply={(p) => patchIG(p.negative === undefined ? { style: p.style } : { style: p.style, negativePrompt: p.negative })}
            />
          </div>
          <textarea
            className="input h-20 text-sm nf-style-text"
            placeholder={L(
              'напр. полуреализм, кинематографичный свет, аниме-иллюстрация высокого качества, мягкие тени',
              'e.g. semi-realistic, cinematic lighting, high-quality anime illustration, soft shadows'
            )}
            value={ig.style}
            onChange={(e) => patchIG({ style: e.target.value })}
          />
          <div className="mt-3">
            <label className="label">{L('Чего быть не должно', 'What to avoid')}</label>
            <p className="text-[11px] text-gray-500 mb-1">
              {L(
                'Уходит в промпт строкой «Avoid: …» — отдельного параметра negative prompt у этих провайдеров нет. Здесь держат список типовых артефактов: кривые руки, невозможные позы, лишние конечности.',
                'Sent as an "Avoid: …" line — these providers have no negative-prompt parameter. Keep the usual artefacts here: broken hands, impossible poses, extra limbs.'
              )}
            </p>
            <textarea
              className="input h-20 text-sm nf-style-negative"
              value={ig.negativePrompt || ''}
              onChange={(e) => patchIG({ negativePrompt: e.target.value })}
            />
          </div>
        </div>
        )}

        {/* Референсы персонажей */}
        <div id="nf-refs">
          <div className="flex items-center justify-between mb-2">
            <div className="text-xs uppercase tracking-wide text-gray-500">{L('Референсы', 'References')}</div>
            <label className="flex items-center gap-1.5 text-xs text-gray-400">
              <input
                type="checkbox"
                checked={ig.sendReferences}
                onChange={(e) => patchIG({ sendReferences: e.target.checked })}
              />
              {L('Отправлять рефы', 'Send references')}
            </label>
          </div>
          <p className="text-[11px] text-gray-500 mb-2">
            {isNai
              ? L(
                  'У NovelAI дизайн держат ТЕГИ ВНЕШНОСТИ: они вставляются в промпт персонажа дословно в каждом кадре. Картинка «Внешность» (⬆ Загрузить) — для рефа персонажа: он есть у V4.5 и V5 и включается галочкой «Реф персонажа» в настройках NovelAI выше. Кого нет в списке (например, персонаж из аниме) — «＋ Свой реф» внизу.',
                  'With NovelAI the APPEARANCE TAGS keep the design. The Appearance image (⬆ Upload) is for the character reference (V4.5 and V5), enabled in the NovelAI settings above. Not in the list — «+ Custom reference» below.'
                )
              : L(
              'На каждого — два слота. ВНЕШНОСТЬ: если задана только она — это дизайн персонажа целиком (лицо, причёска, костюм, цвета), модель повторяет его как есть. Если задана и ОДЕЖДА — с первой картинки берутся лицо и телосложение, со второй — наряд. По умолчанию внешность — нейтральный спрайт, но своя картинка заменит его везде (CG, селфи, фото от ботов, аватарки). В списке не только персонажи проекта: те, кого нашёл Game Master, и контакты телефона без карточки тоже здесь. Под готовой картинкой написано, какие рефы ушли.',
              'Two slots each. APPEARANCE alone is the whole character design (face, hair, costume, colours) and is reproduced as is. With an OUTFIT image too, the first gives face and build, the second the clothes. Appearance defaults to the neutral sprite; a custom image replaces it everywhere. The list covers project characters, people found by the Game Master and phone contacts. Under a finished picture you can see which references were sent.'
                )}
            {ig.providerKind === 'openai' &&
              ' ' +
                L(
                  'У этого провайдера рефы уходят через /images/edits (gpt-image-1 и совместимые). Не примет шлюз — нарисует по тексту, и под картинкой будет так и написано.',
                  'With this provider references go through /images/edits (gpt-image-1 and compatible). If the gateway refuses, it draws from text and says so under the picture.'
                )}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {refTargets.map((c) => (
              <div key={c.id} className={`card !p-2 ${c.custom ? 'nf-ref-custom' : ''}`}>
                <div className="text-sm mb-1.5 flex items-start gap-1.5">
                  <span className="truncate flex-1 min-w-0">
                    {c.name}
                    {c.note && <span className="ml-1.5 text-[10px] text-gray-500">· {c.note}</span>}
                  </span>
                  {c.custom && (
                    <button
                      className="btn-ghost !px-1.5 !py-0.5 text-[11px] text-red-300 shrink-0 nf-ref-custom-del"
                      title={L('Убрать свой реф', 'Remove custom reference')}
                      onClick={() => window.confirm(L(`Убрать реф «${c.name}»?`, `Remove «${c.name}»?`)) && removeCustomRef(c.id)}
                    >
                      🗑
                    </button>
                  )}
                </div>
                <div className="flex gap-2">
                  <RefSlot
                    L={L}
                    title={L('Внешность', 'Appearance')}
                    blobKey={project.assets.find((a) => a.id === effRefAsset(c.id))?.blobKey}
                    note={
                      ig.references[c.id]
                        ? L('своя картинка', 'custom image')
                        : L('авто (спрайт)', 'auto (sprite)')
                    }
                    custom={!!ig.references[c.id]}
                    onUpload={(f) => void uploadRef(c.id, 'appearance', f)}
                    onReset={() => setRef(c.id, 'appearance')}
                  />
                  {!isNai && (
                    <RefSlot
                      L={L}
                      title={L('Одежда', 'Outfit')}
                      blobKey={project.assets.find((a) => a.id === outfitRefAsset(c.id))?.blobKey}
                      note={outfitRefAsset(c.id) ? L('своя картинка', 'custom image') : L('не задан', 'not set')}
                      custom={!!outfitRefAsset(c.id)}
                      onUpload={(f) => void uploadRef(c.id, 'outfit', f)}
                      onReset={() => setRef(c.id, 'outfit')}
                    />
                  )}
                </div>
                {isNai && (
                  <NaiAppearanceTags
                    project={project}
                    state={state}
                    personId={c.id}
                    nai={ig.nai ?? defaultNaiConfig()}
                    patchNai={patchNai}
                    L={L}
                  />
                )}
              </div>
            ))}
            {refTargets.length === 0 && (
              <p className="text-sm text-gray-600">{L('В истории пока никого — добавьте свой реф.', 'Nobody in the story yet — add a custom reference.')}</p>
            )}
          </div>
          <CustomRefForm L={L} onAdd={(name, aliases, file) => {
            const id = addCustomRef(name, aliases);
            if (file) void uploadRef(id, 'appearance', file);
          }} />
        </div>

        {/* Подключение к image-API и промпт-воркер — здесь же: всё про картинки в одном месте. */}
        {/* Открыт сам, пока модель не задана. Именно «сам» — один раз при показе:
            раньше open был привязан к модели, и после ⟳ (модель подставляется)
            раздел схлопывался прямо перед глазами вместе со списком. */}
        <div className="rounded-xl border border-white/10 bg-panel2/60 p-3 text-xs text-gray-300 nf-studio-conn-link">
          🔌 Подключение картинок: <b>{imageGenFor(project).providerKind}</b>
          {imageGenFor(project).model ? ` · ${imageGenFor(project).model}` : ' · модель не выбрана'} — общее на все истории,
          вместе с текстовой моделью для промптов картинок.{' '}
          <button className="underline nf-goto-conn" onClick={() => useConnPanel.getState().show('images')}>
            Настроить в розетке
          </button>
        </div>
      </div>
    </Modal>
  );
}

// Один слот референса: превью, подпись, загрузка и сброс.
function RefSlot({
  L,
  title,
  blobKey,
  note,
  custom,
  onUpload,
  onReset,
}: {
  L: (ru: string, en: string) => string;
  title: string;
  blobKey?: string;
  note: string;
  custom: boolean;
  onUpload: (file: File) => void;
  onReset: () => void;
}) {
  return (
    <div className="flex-1 min-w-0 rounded-lg bg-black/25 border border-white/10 p-1.5">
      <div className="text-[10px] uppercase tracking-wide text-gray-500 mb-1">{title}</div>
      <div className="flex items-center gap-1.5">
        {blobKey ? (
          <AssetImage blobKey={blobKey} className="w-9 h-9 rounded object-cover shrink-0" />
        ) : (
          <div className="w-9 h-9 rounded bg-white/5 border border-dashed border-white/15 shrink-0" />
        )}
        <div className="min-w-0 flex-1 text-[10px] text-gray-500 truncate">{note}</div>
        <label className="btn-ghost !px-2 !py-1 text-xs cursor-pointer shrink-0 nf-ref-upload" title={L('Загрузить картинку', 'Upload an image')}>
          ⬆ {custom ? L('Заменить', 'Replace') : L('Загрузить', 'Upload')}
          <input
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onUpload(f);
            }}
          />
        </label>
        {custom && (
          <button
            className="btn-ghost !px-1.5 !py-1 text-xs shrink-0"
            title={L('Убрать картинку', 'Remove image')}
            onClick={onReset}
          >
            ↺
          </button>
        )}
      </div>
    </div>
  );
}

// «＋ Свой реф»: имя, как его могут назвать в промпте, и картинка.
function CustomRefForm({ L, onAdd }: { L: (ru: string, en: string) => string; onAdd: (name: string, aliases: string, file?: File) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [aliases, setAliases] = useState('');
  const [file, setFile] = useState<File | undefined>();
  if (!open)
    return (
      <button className="btn-ghost !px-3 !py-1 text-xs mt-2 nf-ref-custom-open" onClick={() => setOpen(true)}>
        ＋ {L('Свой реф (кого нет в истории)', 'Custom reference (not in the story)')}
      </button>
    );
  return (
    <div className="mt-2 rounded-lg border border-white/10 p-2 space-y-1.5 text-xs nf-ref-custom-form">
      <input className="input !py-1 nf-ref-custom-name" placeholder={L('Имя, например: Годжо', 'Name, e.g. Gojo')} value={name} onChange={(e) => setName(e.target.value)} />
      <input
        className="input !py-1 nf-ref-custom-aliases"
        placeholder={L('Как ещё назовут в промпте, через запятую: Gojo, gojou satoru', 'Other names in prompts, comma-separated')}
        value={aliases}
        onChange={(e) => setAliases(e.target.value)}
      />
      <p className="text-[10px] text-gray-500">
        {L(
          'Реф уйдёт, когда это имя (или одно из вариантов) есть в промпте картинки или в составе кадра. Промпты для NovelAI пишутся латиницей — впишите и латинское имя, и тег персонажа, если он из аниме.',
          'The reference is sent when one of these names is in the image prompt or cast. NovelAI prompts are in Latin script — add the Latin name too.'
        )}
      </p>
      <label className="btn-ghost !px-2 !py-1 text-xs cursor-pointer inline-block">
        ⬆ {file ? file.name : L('Картинка', 'Image')}
        <input type="file" accept="image/*" hidden className="nf-ref-custom-file" onChange={(e) => setFile(e.target.files?.[0])} />
      </label>
      <div className="flex gap-1.5">
        <button
          className="btn-primary !px-3 !py-1 text-xs nf-ref-custom-add"
          disabled={!name.trim()}
          onClick={() => {
            onAdd(name, aliases, file);
            setName('');
            setAliases('');
            setFile(undefined);
            setOpen(false);
          }}
        >
          {L('Добавить', 'Add')}
        </button>
        <button className="btn-ghost !px-3 !py-1 text-xs" onClick={() => setOpen(false)}>
          {L('Отмена', 'Cancel')}
        </button>
      </div>
    </div>
  );
}

// Какие рефы реально ушли художнику. Без этой строки «модель не слушается рефа»
// и «реф вообще не ушёл» выглядели одинаково.
function RefReportLine({ r, L }: { r: RefReport; L: (ru: string, en: string) => string }) {
  return (
    <div className="nf-ref-report mt-2 text-[11px] space-y-0.5">
      {r.sent.length > 0 && (
        <div className="text-emerald-300/90">
          {L('Рефы ушли: ', 'References sent: ')}
          {r.sent.join('; ')}
        </div>
      )}
      {r.note && <div className="text-amber-300/90">{L('Рефы не ушли: ', 'References not sent: ') + r.note}</div>}
      {r.warnings?.map((w, i) => (
        <div key={i} className="text-amber-300/90 nf-ref-warn">⚠️ {w}</div>
      ))}
      {r.request && <NaiSentDetails r={r.request} L={L} />}
      {!!r.tagged?.length && (
        <div className="text-emerald-300/90">{L('Теги внешности ушли дословно: ', 'Appearance tags sent verbatim: ') + r.tagged.join(', ')}</div>
      )}
      {!!r.noTags?.length && (
        <div className="text-amber-300/90">
          {L(
            `Без тегов внешности: ${r.noTags.join(', ')} — дизайн может меняться от кадра к кадру. Заполните их в «Референсах» (кнопка «✨ из анкеты»).`,
            `No appearance tags: ${r.noTags.join(', ')} — fill them in under "References".`
          )}
        </div>
      )}
      {r.missing.length > 0 && (
        <div className="text-amber-300/90">
          {L(
            `Без рефа (нет ни своей картинки, ни спрайта): ${r.missing.join(', ')} — загрузите реф ниже, в «Референсы».`,
            `No reference (no custom image or sprite): ${r.missing.join(', ')} — upload one below under "References".`
          )}
        </div>
      )}
      {!r.sent.length && !r.note && !r.missing.length && !r.tagged?.length && !r.noTags?.length && (
        <div className="text-gray-500">{L('В кадре никого из известных персонажей — рефы не нужны.', 'No known characters in frame — no references needed.')}</div>
      )}
    </div>
  );
}
