import { useEffect, useMemo, useState } from 'react';
import { Modal, Field } from '../../shared/ui';
import { useLang } from '../../shared/i18n';
import { usePlayerStore } from '../player/playerStore';
import { ApiConnectionField } from '../constructor/editors/ApiConnectionField';
import { getConnection } from '../../ai/connection';
import { formatClock } from '../../ai/gameMaster';
import { scanCharacter, scanEvents, scanAgenda, generateCharacterSheet, type GeneratedSheet } from '../../ai/gmScan';
import { buildRegistryView, findDuplicatePairs } from '../../ai/characterRegistry';
import { pushToast, updateToast } from '../../shared/toast';
import { uid } from '../../shared/utils';
import { DEFAULT_MONTHS, RELATIONSHIP_FIELDS, RELATIONSHIP_META, normalizeNarrativeMode, normalizeChoiceMode } from '../../shared/types';
import { payableResources } from '../../ai/choiceMode';
import type {
  Project, MemoryConfig, VectorizationMode, GmCharacter, GameMasterState, RelationshipStats,
  AssetSelectorSource, CharacterRole, MemoryState,
} from '../../shared/types';
import { rebuildStoryState, liveHistoryTokens, liveHistoryAllowance, lastFoldFailureTurn } from '../../ai/memoryEngine';
import { buildRequest, selectMemory } from '../../ai/promptBuilder';
import { chaptersOf, coverage, archiveRanges } from '../../ai/chapters';
import { MemorybookTab, ArcsTab } from './MemorybookTab';
import { useChapterJob, runChapterJob } from '../player/chapterJob';
import { getPresetSettings } from '../../ai/presetSettings';
import { estimateTokens } from '../../shared/utils';
import { TokenBadge } from '../../shared/TokenBadge';
import { FoldRouteBox } from './FoldNow';

// Game Master (вдохновлено Horae): динамическое состояние мира — персонажи с
// автозаполнением по контексту («волшебная палочка»), события=меморибук, сетка
// отношений, календарь (день/месяц/год/время/локация + кастомные месяцы), адженда,
// список саммари (свёрток) и векторизация. Двуязычно (по глобальному языку UI).
type Tab = 'characters' | 'inventory' | 'sheets' | 'events' | 'relations' | 'locations' | 'calendar' | 'agenda' | 'memorybook' | 'arcs' | 'summary' | 'vector' | 'selector' | 'choices';
type Lf = (ru: string, en: string) => string;
type GM = GameMasterState;
type PatchGm = (m: (gm: GM) => void) => void;

export function GameMasterPanel({
  open, onClose, project, onPatch,
}: {
  open: boolean;
  onClose: () => void;
  project?: Project | null;
  onPatch?: (mutator: (p: Project) => void) => void;
}) {
  const lang = useLang((s) => s.lang);
  const L: Lf = (ru, en) => (lang === 'en' ? en : ru);
  const [tab, setTab] = useState<Tab>('characters');
  const s = usePlayerStore();
  const gm = s.state?.gm ?? null;

  if (!open) return null;

  const TABS: { id: Tab; label: string; icon: string }[] = [
    { id: 'characters', label: L('Персонажи', 'Characters'), icon: '👥' },
    { id: 'inventory', label: L('Инвентарь', 'Inventory'), icon: '🎒' },
    { id: 'sheets', label: L('Анкеты', 'Sheets'), icon: '📇' },
    { id: 'events', label: L('События', 'Events'), icon: '🎬' },
    { id: 'relations', label: L('Взаимоотношения', 'Relationships'), icon: '🕸' },
    { id: 'locations', label: L('Локации', 'Locations'), icon: '📍' },
    { id: 'calendar', label: L('Календарь', 'Calendar'), icon: '🗓' },
    { id: 'agenda', label: L('Адженда', 'Agenda'), icon: '✅' },
    { id: 'memorybook', label: L('Меморибук', 'Memorybook'), icon: '📖' },
    { id: 'arcs', label: L('Эволюция', 'Evolution'), icon: '📈' },
    { id: 'summary', label: L('Саммари', 'Summary'), icon: '🧠' },
    { id: 'vector', label: L('Поиск по прошлому', 'Past recall'), icon: '🔎' },
    { id: 'selector', label: L('Селектор', 'Selector'), icon: '🎨' },
    // Режим выбора — только текстовый РП: в новелле выборы есть и так.
    ...(project && normalizeNarrativeMode(project.mode) === 'rp'
      ? [{ id: 'choices' as Tab, label: L('Выборы', 'Choices'), icon: '🎯' }]
      : []),
  ];

  const noGame = (
    <p className="text-sm text-gray-500">
      {L('Эти данные появляются во время игры. Откройте игру.', 'This data appears during play. Open the game.')}
    </p>
  );

  return (
    <Modal open={open} onClose={onClose} title="Game Master" wide>
      {/* На телефоне вкладки — одна прокручиваемая строка: переносом их выходило
          шесть рядов, и содержимое начиналось с середины экрана. */}
      <div className="flex gap-1 mb-4 overflow-x-auto scrollbar-thin -mx-1 px-1 pb-1 sm:flex-wrap sm:overflow-visible">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`shrink-0 whitespace-nowrap px-2.5 py-1.5 rounded-lg text-sm ${tab === t.id ? 'bg-accent text-white' : 'bg-panel2 hover:bg-white/10'}`}
            onClick={() => setTab(t.id)}
          >
            {t.icon} {t.label}
          </button>
        ))}
      </div>

      {tab === 'characters' && (gm ? <CharactersTab gm={gm} patchGm={s.patchGm} L={L} project={project} relationship={s.state?.relationship ?? {}} /> : noGame)}
      {tab === 'inventory' && (s.state ? <InventoryTab L={L} /> : noGame)}
      {tab === 'sheets' && (s.state ? <SheetsTab L={L} project={project} /> : noGame)}
      {tab === 'events' && (gm ? <EventsTab gm={gm} patchGm={s.patchGm} L={L} /> : noGame)}
      {tab === 'relations' && (gm ? <RelationsTab gm={gm} patchGm={s.patchGm} L={L} /> : noGame)}
      {tab === 'locations' && (gm ? <LocationsTab gm={gm} patchGm={s.patchGm} L={L} /> : noGame)}
      {tab === 'calendar' && (gm ? <CalendarTab gm={gm} patchGm={s.patchGm} L={L} /> : noGame)}
      {tab === 'agenda' && (gm ? <AgendaTab gm={gm} patchGm={s.patchGm} L={L} /> : noGame)}
      {tab === 'memorybook' && <MemorybookTab project={project} onPatch={onPatch} L={L} />}
      {tab === 'arcs' && <ArcsTab project={project} L={L} />}
      {tab === 'summary' && <SummaryTab project={project} onPatch={onPatch} L={L} />}
      {tab === 'vector' && <VectorTab project={project} onPatch={onPatch} L={L} />}
      {tab === 'selector' && <SelectorTab project={project} onPatch={onPatch} L={L} />}
      {tab === 'choices' && <ChoicesTab project={project} onPatch={onPatch} L={L} />}
    </Modal>
  );
}

// «Волшебная палочка» — общий обработчик скана с тостами.
async function runScan<T>(L: Lf, label: string, fn: () => Promise<T>, apply: (r: T) => void) {
  const id = pushToast('info', L(`Сканирую: ${label}…`, `Scanning: ${label}…`));
  try {
    const r = await fn();
    apply(r);
    updateToast(id, 'success', L('Готово', 'Done'));
  } catch (e) {
    updateToast(id, 'error', L('Ошибка скана: ', 'Scan error: ') + (e as Error).message);
  }
}

function WandButton({ busy, onClick, title }: { busy: boolean; onClick: () => void; title: string }) {
  return (
    <button
      className="btn-ghost !px-2 !py-1 text-xs"
      title={title}
      disabled={busy}
      onClick={onClick}
    >
      {busy ? '…' : '✨'}
    </button>
  );
}

// Живые статы отношений персонажа к герою (❤️🔥🍀🎖), диверджентные полоски -100..100.
// Обновляются каждый ход (значения берутся из runtime-состояния), поэтому за динамикой
// можно следить прямо в анкете.
function RelationshipBars({ rel, L }: { rel?: RelationshipStats; L: Lf }) {
  if (!rel) return null;
  return (
    <div className="mt-2 pt-2 border-t border-white/10">
      <p className="text-[11px] text-gray-500 mb-1">{L('Отношение к герою (динамически)', 'Toward the hero (live)')}</p>
      <div className="grid sm:grid-cols-2 gap-x-4 gap-y-1">
        {RELATIONSHIP_FIELDS.map((f) => {
          const meta = RELATIONSHIP_META[f];
          const v = rel[f] ?? 0;
          const pct = Math.min(50, Math.abs(v) / 2); // 0..50% от центра
          return (
            <div key={f} className="flex items-center gap-1.5 text-xs" title={L(meta.ru, meta.en)}>
              <span className="w-4 text-center">{meta.icon}</span>
              <div className="relative flex-1 h-1.5 rounded bg-black/40 overflow-hidden">
                <div className="absolute left-1/2 top-0 bottom-0 w-px bg-white/25" />
                <div
                  className={`absolute top-0 bottom-0 ${v >= 0 ? 'bg-emerald-400/80' : 'bg-rose-400/80'}`}
                  style={v >= 0 ? { left: '50%', width: `${pct}%` } : { right: '50%', width: `${pct}%` }}
                />
              </div>
              <span
                className={`w-8 text-right tabular-nums ${
                  v > 0 ? 'text-emerald-300' : v < 0 ? 'text-rose-300' : 'text-gray-600'
                }`}
              >
                {v > 0 ? `+${v}` : v}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CharactersTab({
  gm, patchGm, L, project, relationship,
}: {
  gm: GM; patchGm: PatchGm; L: Lf;
  project?: Project | null;
  relationship: Record<string, RelationshipStats>;
}) {
  const [busy, setBusy] = useState<number | null>(null);
  const setChar = (i: number, patch: Partial<GmCharacter>) =>
    patchGm((g) => { g.characters[i] = { ...g.characters[i], ...patch }; });

  // Резолвим id проектного персонажа (для живых статов отношений): по charId, иначе по имени.
  const byName = new Map((project?.characters ?? []).map((c) => [c.name.trim().toLowerCase(), c.id]));
  const idSet = new Set((project?.characters ?? []).map((c) => c.id));
  const resolveRel = (c: GmCharacter): RelationshipStats | undefined => {
    const id = c.charId && idSet.has(c.charId) ? c.charId : byName.get((c.name || '').trim().toLowerCase());
    return id ? relationship[id] : undefined;
  };

  const wand = async (i: number, name: string) => {
    const { state: st, project: proj } = usePlayerStore.getState();
    if (!st) return;
    setBusy(i);
    await runScan(L, name || L('персонаж', 'character'), () => scanCharacter(st, name, proj ?? undefined), (r) => {
      // применяем только непустые поля
      const patch: Partial<GmCharacter> = {};
      for (const [k, v] of Object.entries(r)) {
        if (Array.isArray(v) ? v.length : typeof v === 'string' && v.trim()) (patch as any)[k] = v;
      }
      setChar(i, patch);
    });
    setBusy(null);
  };

  const field = (label: string, value: string, onChange: (v: string) => void, area = false) => (
    <div>
      {area ? (
        <div className="flex items-baseline justify-between gap-2">
          <label className="label">{label}</label>
          <TokenBadge text={value} />
        </div>
      ) : (
        <label className="label">{label}</label>
      )}
      {area ? (
        <textarea className="input h-16 text-sm" value={value} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input className="input !py-1 text-sm" value={value} onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  );

  return (
    <div className="space-y-3">
      <div className="flex justify-between items-center">
        <p className="text-xs text-gray-500">
          {L('✨ автозаполнит досье по контексту истории.', '✨ auto-fills the dossier from story context.')}
        </p>
        <button
          className="btn-ghost !px-3 !py-1 text-xs"
          onClick={() =>
            patchGm((g) =>
              g.characters.push({
                name: L('Новый персонаж', 'New character'),
                dossier: '', appearance: '', personality: '', roleToHero: '',
                outfit: '', mood: '', status: '', location: '', tags: [],
              })
            )
          }
        >
          + {L('Персонаж', 'Character')}
        </button>
      </div>
      {gm.characters.length === 0 && <p className="text-gray-600 text-sm">—</p>}
      {gm.characters.map((c, i) => (
        <div key={i} className="card !p-3 !bg-panel2">
          <div className="flex items-center gap-2 mb-2">
            <input
              className="input !py-1 text-sm font-semibold flex-1"
              value={c.name}
              onChange={(e) => setChar(i, { name: e.target.value })}
            />
            <WandButton busy={busy === i} onClick={() => wand(i, c.name)} title={L('Автозаполнить по контексту', 'Auto-fill from context')} />
            <button className="btn-danger !px-2 !py-1 text-xs" onClick={() => patchGm((g) => g.characters.splice(i, 1))}>✕</button>
          </div>
          <div className="grid sm:grid-cols-2 gap-2">
            {field(L('Кто это (досье)', 'Who (dossier)'), c.dossier, (v) => setChar(i, { dossier: v }), true)}
            {field(L('Кто для героя', 'Role to hero'), c.roleToHero, (v) => setChar(i, { roleToHero: v }))}
            {field(L('Статус', 'Status'), c.status, (v) => setChar(i, { status: v }))}
            {field(L('Настроение', 'Mood'), c.mood, (v) => setChar(i, { mood: v }))}
            {field(L('Одежда', 'Outfit'), c.outfit, (v) => setChar(i, { outfit: v }))}
            {field(L('Локация', 'Location'), c.location, (v) => setChar(i, { location: v }))}
            {field(L('Внешность', 'Appearance'), c.appearance, (v) => setChar(i, { appearance: v }), true)}
            {field(L('Характер', 'Personality'), c.personality, (v) => setChar(i, { personality: v }), true)}
          </div>
          <div className="mt-2">
            {field(L('Теги (через запятую)', 'Tags (comma-separated)'), c.tags.join(', '),
              (v) => setChar(i, { tags: v.split(',').map((t) => t.trim()).filter(Boolean) }))}
          </div>
          <StatusHistory gm={gm} patchGm={patchGm} char={c} L={L} />
          <RelationshipBars rel={resolveRel(c)} L={L} />
        </div>
      ))}
    </div>
  );
}

// История смен статуса. Движок вёл её давно, но не показывал никому — ни тебе,
// ни модели. Именно она снимает залипание на устаревшем статусе: видно, что
// «беременна» отменено более поздней записью, и когда именно.
function StatusHistory({ gm, patchGm, char, L }: { gm: GM; patchGm: PatchGm; char: GM['characters'][number]; L: Lf }) {
  const entryIdx = gm.registry?.findIndex(
    (e) =>
      (char.charId && (e.id === char.charId || e.sheetId === char.charId)) ||
      e.canonicalName.trim().toLowerCase() === char.name.trim().toLowerCase()
  );
  const entry = entryIdx !== undefined && entryIdx >= 0 ? gm.registry?.[entryIdx] : undefined;
  const log = entry?.statusLog?.filter((x) => x.status?.trim()) || [];
  if (!entry || log.length === 0) return null;
  return (
    <div className="mt-2">
      <p className="text-xs text-gray-500 mb-1">
        {L('История статуса (уходит модели — каждая запись отменяет предыдущие)', 'Status history (goes to the model — each entry cancels the previous ones)')}
      </p>
      <div className="flex flex-wrap gap-1">
        {log.map((x, k) => (
          <span key={k} className="chip !py-0.5 text-xs">
            {x.status}
            {x.date ? ` · ${x.date}` : ''}
            <button
              className="ml-1 text-red-300"
              title={L('Удалить запись', 'Delete entry')}
              onClick={() =>
                patchGm((g) => {
                  const e = g.registry?.[entryIdx as number];
                  if (e?.statusLog) e.statusLog = e.statusLog.filter((_, j) => j !== k);
                })
              }
            >
              ✕
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}

function EventsTab({ gm, patchGm, L }: { gm: GM; patchGm: PatchGm; L: Lf }) {
  const [busy, setBusy] = useState(false);
  const scan = async () => {
    const st = usePlayerStore.getState().state;
    if (!st) return;
    setBusy(true);
    await runScan(L, L('события', 'events'), () => scanEvents(st), (events) => {
      patchGm((g) => {
        const date = formatClock(g.clock);
        for (const e of events) {
          if (!e.summary.trim()) continue;
          if (g.events.some((x) => x.summary.toLowerCase() === e.summary.toLowerCase())) continue;
          g.events.push({ id: uid('evt'), turn: st.turnCount, date, chars: e.chars, summary: e.summary, mood: e.mood, source: 'manual' });
        }
      });
    });
    setBusy(false);
  };
  const setEvt = (i: number, patch: Partial<GM['events'][number]>) =>
    patchGm((g) => { g.events[i] = { ...g.events[i], ...patch }; });

  return (
    <div className="space-y-2">
      <div className="flex justify-between items-center">
        <p className="text-xs text-gray-500">
          {L('Журнал событий Game Master: что, когда, с кем — по служебной сводке хода. Внутриигровая дата держит хронологию. (Главы истории — во вкладке «Меморибук».)', 'Game Master event log: what, when, with whom — from each turn\'s status block. In-game dates keep chronology. (Story chapters live in the Memorybook tab.)')}
        </p>
        <div className="flex gap-2">
          <WandButton busy={busy} onClick={scan} title={L('Собрать события из контекста', 'Extract events from context')} />
          <button
            className="btn-ghost !px-3 !py-1 text-xs"
            onClick={() => patchGm((g) => g.events.push({ id: uid('evt'), turn: 0, date: formatClock(g.clock), chars: [], summary: '', mood: '', source: 'manual' }))}
          >
            + {L('Событие', 'Event')}
          </button>
        </div>
      </div>
      {gm.events.length === 0 && <p className="text-gray-600 text-sm">—</p>}
      {[...gm.events].reverse().map((e, ri) => {
        const i = gm.events.length - 1 - ri;
        return (
          <div key={e.id} className="card !p-2 !bg-panel2">
            <div className="flex items-center gap-2 mb-1">
              <input
                className="input !py-0.5 text-xs w-40"
                placeholder={L('когда (дата)', 'when (date)')}
                value={e.date}
                onChange={(ev) => setEvt(i, { date: ev.target.value })}
              />
              <input
                className="input !py-0.5 text-xs flex-1"
                placeholder={L('с кем (через запятую)', 'with whom (comma)')}
                value={e.chars.join(', ')}
                onChange={(ev) => setEvt(i, { chars: ev.target.value.split(',').map((t) => t.trim()).filter(Boolean) })}
              />
              <button className="btn-danger !px-2 !py-0.5 text-xs" onClick={() => patchGm((g) => g.events.splice(i, 1))}>✕</button>
            </div>
            <textarea
              className="input !py-1 text-sm h-14"
              placeholder={L('что произошло', 'what happened')}
              value={e.summary}
              onChange={(ev) => setEvt(i, { summary: ev.target.value })}
            />
          </div>
        );
      })}
    </div>
  );
}

const INV_CATEGORIES = ['одежда', 'еда', 'ценности', 'ключевые', 'прочее'];

function InventoryTab({ L }: { L: Lf }) {
  const s = usePlayerStore();
  const inv = s.state?.inventory ?? [];
  const patch = s.patchInventory;
  const add = () =>
    patch((list) =>
      list.push({
        id: uid('inv'),
        name: L('Новый предмет', 'New item'),
        emoji: '📦',
        quantity: 1,
        category: 'прочее',
        manualEntry: true,
      })
    );

  return (
    <div className="space-y-2">
      <div className="flex justify-between items-center">
        <p className="text-xs text-gray-500">
          {L('Вещи протагониста. Весь список уходит модели вместе с датой и происхождением — ИИ не даёт использовать то, чего здесь нет; расходники убывают.', "The hero's belongings. The whole list goes to the model with date and origin — the AI won't let them use what's not here; consumables deplete.")}
        </p>
        <button className="btn-ghost !px-3 !py-1 text-xs" onClick={add}>+ {L('Предмет', 'Item')}</button>
      </div>
      {inv.length === 0 && <p className="text-gray-600 text-sm">{L('Пусто.', 'Empty.')}</p>}
      <div className="space-y-1.5">
        {inv.map((it, i) => (
          <div key={it.id} className="rounded-lg bg-panel2 px-2 py-1.5 space-y-1.5">
          <div className="flex items-center gap-2">
            <input
              className="input !py-1 !px-1 text-center w-10"
              value={it.emoji}
              maxLength={4}
              onChange={(e) => patch((l) => (l[i].emoji = [...e.target.value.trim()][0] || '📦'))}
              title={L('Эмодзи', 'Emoji')}
            />
            <input
              className="input !py-1 text-sm flex-1"
              value={it.name}
              onChange={(e) => patch((l) => (l[i].name = e.target.value))}
            />
            <input
              className="input !py-1 text-sm w-14"
              type="number"
              min={1}
              value={it.quantity}
              onChange={(e) => patch((l) => (l[i].quantity = Math.max(1, Math.round(Number(e.target.value) || 1))))}
              title={L('Количество', 'Quantity')}
            />
            <select
              className="input !py-1 text-xs w-24"
              value={it.category || 'прочее'}
              onChange={(e) => patch((l) => (l[i].category = e.target.value))}
            >
              {INV_CATEGORIES.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
              {it.category && !INV_CATEGORIES.includes(it.category) && <option value={it.category}>{it.category}</option>}
            </select>
            <button className="btn-danger !px-2 !py-1 text-xs" onClick={() => patch((l) => l.splice(i, 1))}>✕</button>
          </div>
          {/* Откуда и с какого числа вещь. Уходит модели вместе с названием:
              персонажи ссылаются на подарки, а по дате видно, что вещь у героя
              ещё до таймскипа, а не появилась только что. */}
          <div className="flex items-center gap-2">
            <input
              className="input !py-1 text-xs flex-1"
              placeholder={L('Откуда: куплено / подарок Дэмиана / найдено', 'Origin: bought / a gift from … / found')}
              value={it.source || ''}
              onChange={(e) => patch((l) => (l[i].source = e.target.value.trim() || undefined))}
            />
            <input
              className="input !py-1 text-xs w-28"
              placeholder="ДД/ММ/ГГГГ"
              value={it.acquiredDate || ''}
              onChange={(e) => patch((l) => (l[i].acquiredDate = e.target.value.trim() || undefined))}
              title={L('С какой даты у героя', 'Owned since')}
            />
          </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Поиск и склейка дублей персонажей (patch character-registry §3.3).
function MergeDuplicates({ L, project }: { L: Lf; project?: Project | null }) {
  const s = usePlayerStore();
  const [scanned, setScanned] = useState<null | [string, string][]>(null); // пары id
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  const nameOf = (id: string) => {
    const reg = s.state ? buildRegistryView(project!, s.state.gm) : [];
    const e = reg.find((x) => x.id === id);
    if (!e) return id;
    const aka = e.aliases.filter((a) => a.toLowerCase() !== e.canonicalName.toLowerCase());
    return `${e.canonicalName}${aka.length ? ` (${aka.join(', ')})` : ''}`;
  };

  const run = () => {
    if (!s.state || !project) return;
    const reg = buildRegistryView(project, s.state.gm);
    const pairs = findDuplicatePairs(reg).map(([a, b]) => [a.id, b.id] as [string, string]);
    setScanned(pairs);
    setDismissed(new Set());
  };

  const visible = (scanned || []).filter(([a, b]) => !dismissed.has(`${a}|${b}`));

  return (
    <div className="rounded-lg border border-white/10 bg-panel2 p-2.5 space-y-2">
      <div className="flex items-center justify-between">
        <div className="text-xs uppercase tracking-wide text-gray-500">
          {L('Дубли персонажей', 'Duplicate characters')}
        </div>
        <button className="btn-ghost !px-3 !py-1 text-xs" onClick={run}>
          🔗 {L('Найти дубли', 'Find duplicates')}
        </button>
      </div>
      {scanned && visible.length === 0 && (
        <p className="text-xs text-gray-500">{L('Подозрительных пар не найдено.', 'No suspicious pairs found.')}</p>
      )}
      {visible.map(([a, b]) => {
        const key = `${a}|${b}`;
        return (
          <div key={key} className="rounded bg-black/20 p-2 text-sm">
            <div className="text-white/90 mb-1.5">
              {nameOf(a)} <span className="text-gray-500">↔</span> {nameOf(b)}
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                className="btn-ghost !px-2 !py-1 text-xs"
                onClick={() => { s.mergeCharacters(a, b); setDismissed((d) => new Set(d).add(key)); }}
                title={L('Оставить первого, второго влить в него', 'Keep the first, merge the second into it')}
              >
                {L('Оставить', 'Keep')} «{nameOf(a).split(' (')[0]}»
              </button>
              <button
                className="btn-ghost !px-2 !py-1 text-xs"
                onClick={() => { s.mergeCharacters(b, a); setDismissed((d) => new Set(d).add(key)); }}
              >
                {L('Оставить', 'Keep')} «{nameOf(b).split(' (')[0]}»
              </button>
              <button
                className="btn-ghost !px-2 !py-1 text-xs text-gray-400"
                onClick={() => setDismissed((d) => new Set(d).add(key))}
              >
                {L('Не дубли', 'Not dupes')}
              </button>
            </div>
          </div>
        );
      })}
      {!scanned && (
        <p className="text-[11px] text-gray-500">
          {L('Ищет одинаковых персонажей под разными именами и сливает их (статы отношений — по максимуму, алиасы и контакты объединяются).',
             'Finds the same character under different names and merges them (relationship stats take the max; aliases and contacts are combined).')}
        </p>
      )}
    </div>
  );
}

// Анкеты (Batch 8 §VI.2-3): генерация полной карточки на английском → правка → экспорт.
function SheetsTab({ L, project }: { L: Lf; project?: Project | null }) {
  const s = usePlayerStore();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<GeneratedSheet | null>(null);
  const [role, setRole] = useState<CharacterRole>('important_character');
  const [done, setDone] = useState(false);

  const gen = async () => {
    const n = name.trim();
    if (!n || !s.state || busy) return;
    setBusy(true);
    setDone(false);
    try {
      const sh = await generateCharacterSheet(s.state, n, s.project ?? undefined);
      setSheet(sh);
    } catch (e) {
      pushToast('error', L('Не удалось сгенерировать анкету: ', 'Sheet generation failed: ') + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const upd = (k: keyof GeneratedSheet, v: string) => setSheet((sh) => (sh ? { ...sh, [k]: v } : sh));
  const existing = sheet && project?.characters.find((c) => c.name.toLowerCase() === sheet.name.toLowerCase());

  const doExport = () => {
    if (!sheet) return;
    s.exportCharacterSheet(sheet, role);
    setDone(true);
  };

  const npcAndMentioned = [
    ...(project?.characters.filter((c) => c.role === 'npc').map((c) => c.name) || []),
    ...(s.state?.gm.characters.map((c) => c.name) || []),
  ].filter((n, i, a) => n && a.indexOf(n) === i);

  return (
    <div className="space-y-3">
      <MergeDuplicates L={L} project={project} />

      <p className="text-xs text-gray-500">
        {L(
          'Полная анкета персонажа на английском (для совместимости с ST/Janitor) по имени из истории. Правьте перед добавлением в проект.',
          'A full English character sheet (ST/Janitor-compatible) built from the transcript. Edit before adding to the project.'
        )}
      </p>
      <div className="flex gap-2 items-center flex-wrap">
        <input
          className="input !py-1.5 text-sm flex-1 min-w-[160px]"
          placeholder={L('Имя персонажа', 'Character name')}
          value={name}
          list="gm-sheet-names"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && gen()}
        />
        <datalist id="gm-sheet-names">
          {npcAndMentioned.map((n) => <option key={n} value={n} />)}
        </datalist>
        <button className="btn-primary !py-1.5 text-sm" onClick={gen} disabled={busy || !name.trim()}>
          {busy ? '⏳' : '🪄'} {L('Сгенерировать', 'Generate')}
        </button>
      </div>

      {sheet && (
        <div className="card space-y-2">
          {(['name', 'appearance', 'personality', 'backstory', 'speechStyle', 'scenario'] as (keyof GeneratedSheet)[]).map((k) => (
            <Field key={k as string} label={k as string} tokens={k === 'name' ? undefined : (sheet[k] as string) || ''}>
              {k === 'name' ? (
                <input className="input !py-1 text-sm" value={(sheet[k] as string) || ''} onChange={(e) => upd(k, e.target.value)} />
              ) : (
                <textarea className="input text-sm h-16" value={(sheet[k] as string) || ''} onChange={(e) => upd(k, e.target.value)} />
              )}
            </Field>
          ))}
          {existing && (
            <p className="text-[11px] text-amber-400">
              {L(`Персонаж «${sheet.name}» уже есть — экспорт обновит его (без дубля).`, `Character "${sheet.name}" already exists — export will update it (no duplicate).`)}
            </p>
          )}
          <div className="flex gap-2 items-center flex-wrap pt-1">
            <label className="text-xs text-gray-400">{L('Роль:', 'Role:')}</label>
            <select className="input !py-1 text-sm !w-auto" value={role} onChange={(e) => setRole(e.target.value as CharacterRole)}>
              <option value="important_character">{L('Важный персонаж', 'Important character')}</option>
              <option value="love_interest">{L('Любовный интерес', 'Love interest')}</option>
              <option value="npc">NPC</option>
            </select>
            <button className="btn-primary !py-1.5 text-sm" onClick={doExport}>
              {L('Добавить как персонажа проекта', 'Add as project character')}
            </button>
            {done && <span className="text-xs text-green-400">✓ {L('добавлено', 'added')}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

function RelationsTab({ gm, patchGm, L }: { gm: GM; patchGm: PatchGm; L: Lf }) {
  const s = usePlayerStore();
  const project = s.project;
  const rel = s.state?.relationship ?? {};
  // Значимые пары с протагонистом: персонажи (не протагонист) с числовыми статами.
  const heroPairs = (project?.characters || []).filter((c) => c.role !== 'protagonist' && rel[c.id]);

  return (
    <div className="space-y-4">
      {/* Пары с протагонистом — числа ❤️🔥🍀 + текстовая динамика (досье GM). */}
      {heroPairs.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs uppercase tracking-wide text-gray-500">
            {L('С протагонистом', 'With the protagonist')}
          </div>
          {heroPairs.map((c) => {
            const r = rel[c.id];
            const gc = gm.characters.find((x) => x.charId === c.id);
            return (
              <div key={c.id} className="rounded-lg bg-panel2 p-2.5">
                <div className="flex items-center gap-3 text-sm">
                  <span className="font-medium flex-1">{c.name}</span>
                  <span className="text-pink-400">❤️{r.affection}</span>
                  <span className="text-orange-400">🔥{r.passion_stat}</span>
                  <span className="text-green-400">🍀{r.friendship}</span>
                  <span className="text-sky-400">🎖{r.respect}</span>
                </div>
                {gc && (
                  <input
                    className="input !py-1 text-xs mt-1.5 w-full"
                    placeholder={L('динамика (кто он герою, как меняется)', 'dynamic (who they are to the hero, how it shifts)')}
                    value={gc.roleToHero}
                    onChange={(e) =>
                      patchGm((g) => {
                        const t = g.characters.find((x) => x.charId === c.id);
                        if (t) t.roleToHero = e.target.value;
                      })
                    }
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Связи между персонажами (NPC↔NPC) — только текст. */}
      <div className="space-y-2">
        <div className="flex justify-between items-center">
          <div className="text-xs uppercase tracking-wide text-gray-500">{L('Между персонажами', 'Between characters')}</div>
          <button className="btn-ghost !px-3 !py-1 text-xs" onClick={() => patchGm((g) => g.relations.push({ from: '', to: '', label: '' }))}>
            + {L('Связь', 'Edge')}
          </button>
        </div>
        {gm.relations.length === 0 && <p className="text-gray-600 text-sm">—</p>}
        {gm.relations.map((r, i) => (
          <div key={i} className="flex gap-2 items-center">
            <input className="input !py-1 text-sm w-28" placeholder={L('от', 'from')} value={r.from} onChange={(e) => patchGm((g) => (g.relations[i].from = e.target.value))} />
            <span className="text-gray-500">↔</span>
            <input className="input !py-1 text-sm w-28" placeholder={L('к', 'to')} value={r.to} onChange={(e) => patchGm((g) => (g.relations[i].to = e.target.value))} />
            <input className="input !py-1 text-sm flex-1" placeholder={L('характер связи', 'relationship')} value={r.label} onChange={(e) => patchGm((g) => (g.relations[i].label = e.target.value))} />
            <button className="btn-danger !px-2 !py-1 text-xs" onClick={() => patchGm((g) => g.relations.splice(i, 1))}>✕</button>
          </div>
        ))}
      </div>
    </div>
  );
}

function LocationsTab({ gm, patchGm, L }: { gm: GM; patchGm: PatchGm; L: Lf }) {
  const locs = gm.locations || [];
  return (
    <div className="space-y-3">
      <div className="flex justify-between items-center">
        <p className="text-xs text-gray-500">
          {L('Память мест: ИИ дополняет их по ходу, описания остаются непротиворечивыми.',
            'Location memory: the AI fills these in as you play; descriptions stay consistent.')}
        </p>
        <button
          className="btn-ghost !px-3 !py-1 text-xs"
          onClick={() => patchGm((g) => (g.locations ||= []).push({ id: uid('loc'), name: L('Новое место', 'New place'), description: '', tags: [], source: 'manual' }))}
        >
          + {L('Локация', 'Location')}
        </button>
      </div>
      {locs.length === 0 && <p className="text-gray-600 text-sm">—</p>}
      {locs.map((l, i) => (
        <div key={l.id} className="card !p-3 !bg-panel2">
          <div className="flex items-center gap-2 mb-2">
            <input
              className="input !py-1 text-sm font-semibold flex-1"
              value={l.name}
              onChange={(e) => patchGm((g) => (g.locations[i].name = e.target.value))}
            />
            <TokenBadge text={l.description} />
            <button className="btn-danger !px-2 !py-1 text-xs" onClick={() => patchGm((g) => g.locations.splice(i, 1))}>✕</button>
          </div>
          <textarea
            className="input !py-1 text-sm h-16"
            placeholder={L('описание места, атмосфера, кто там бывает', 'description, atmosphere, who is there')}
            value={l.description}
            onChange={(e) => patchGm((g) => (g.locations[i].description = e.target.value))}
          />
          <input
            className="input !py-1 text-sm mt-2"
            placeholder={L('теги (через запятую)', 'tags (comma-separated)')}
            value={l.tags.join(', ')}
            onChange={(e) => patchGm((g) => (g.locations[i].tags = e.target.value.split(',').map((t) => t.trim()).filter(Boolean)))}
          />
        </div>
      ))}
    </div>
  );
}

function CalendarTab({ gm, patchGm, L }: { gm: GM; patchGm: PatchGm; L: Lf }) {
  const [month, setMonth] = useState('');
  return (
    <div className="space-y-4 max-w-lg">
      <div className="grid grid-cols-3 gap-3">
        <Field label={L('День', 'Day')}>
          <input className="input" value={gm.clock.day} placeholder="1" onChange={(e) => patchGm((g) => (g.clock.day = e.target.value))} />
        </Field>
        <Field label={L('Месяц', 'Month')}>
          <input className="input" value={gm.clock.month} onChange={(e) => patchGm((g) => (g.clock.month = e.target.value))} />
        </Field>
        <Field label={L('Год', 'Year')}>
          <input className="input" value={gm.clock.year} placeholder="1024" onChange={(e) => patchGm((g) => (g.clock.year = e.target.value))} />
        </Field>
        <Field label={L('Время', 'Time')}>
          <input className="input" value={gm.clock.time} placeholder="09:00" onChange={(e) => patchGm((g) => (g.clock.time = e.target.value))} />
        </Field>
        <Field label={L('Локация', 'Location')}>
          <input className="input" value={gm.clock.location} onChange={(e) => patchGm((g) => (g.clock.location = e.target.value))} />
        </Field>
      </div>

      {/* Быстрый выбор месяца из настроенного списка */}
      {gm.calendar.months.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {gm.calendar.months.map((m) => (
            <button
              key={m}
              className={`chip !px-2 !py-1 text-xs ${gm.clock.month === m ? 'bg-accent2 text-white' : ''}`}
              onClick={() => patchGm((g) => (g.clock.month = m))}
            >
              {m}
            </button>
          ))}
        </div>
      )}

      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={gm.showClockInGame} onChange={(e) => patchGm((g) => (g.showClockInGame = e.target.checked))} />
        {L('Показывать часы/дату в игре (оверлей)', 'Show clock/date in game (overlay)')}
      </label>

      {/* Настройка названий месяцев (для фэнтези) */}
      <div className="card !bg-panel2 !p-3">
        <div className="flex items-center justify-between mb-2">
          <h4 className="font-semibold text-sm">{L('Названия месяцев', 'Month names')}</h4>
          <button
            className="btn-ghost !px-2 !py-1 text-xs"
            onClick={() => patchGm((g) => (g.calendar.months = [...DEFAULT_MONTHS]))}
          >
            {L('Земные по умолч.', 'Earth default')}
          </button>
        </div>
        <p className="text-xs text-gray-500 mb-2">
          {L('Свой набор месяцев для фэнтези-сеттинга (по умолчанию земные 12).', 'A custom month set for fantasy settings (default is the Earth 12).')}
        </p>
        <div className="flex flex-wrap gap-1 mb-2">
          {gm.calendar.months.map((m, i) => (
            <span key={i} className="inline-flex items-center gap-1 bg-panel rounded px-2 py-0.5 text-xs">
              <input
                className="bg-transparent w-24 outline-none"
                value={m}
                onChange={(e) => patchGm((g) => (g.calendar.months[i] = e.target.value))}
              />
              <button className="text-red-400" onClick={() => patchGm((g) => g.calendar.months.splice(i, 1))}>✕</button>
            </span>
          ))}
        </div>
        <div className="flex gap-2">
          <input
            className="input !py-1 text-sm flex-1"
            placeholder={L('добавить месяц…', 'add a month…')}
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && month.trim()) {
                patchGm((g) => g.calendar.months.push(month.trim()));
                setMonth('');
              }
            }}
          />
          <button
            className="btn-ghost !px-3 !py-1 text-xs"
            onClick={() => { if (month.trim()) { patchGm((g) => g.calendar.months.push(month.trim())); setMonth(''); } }}
          >
            +
          </button>
        </div>
        <p className="text-xs text-gray-500 mt-1">{L('Месяцев в году: ', 'Months per year: ')}{gm.calendar.months.length}</p>
      </div>

      <p className="text-xs text-gray-500">
        {L('Дата и время меняются каждый ход — ИИ продвигает их по сюжету, поэтому хронология не путается.', 'Date and time advance each turn — the AI moves them with the story, so chronology stays consistent.')}
      </p>
    </div>
  );
}

function AgendaTab({ gm, patchGm, L }: { gm: GM; patchGm: PatchGm; L: Lf }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const add = () => {
    if (!text.trim()) return;
    patchGm((g) => g.agenda.push({ id: uid('task'), text: text.trim(), done: false, source: 'manual' }));
    setText('');
  };
  const scan = async () => {
    const st = usePlayerStore.getState().state;
    if (!st) return;
    setBusy(true);
    await runScan(L, L('задачи', 'tasks'), () => scanAgenda(st), (tasks) => {
      patchGm((g) => {
        for (const t of tasks) {
          const v = t.trim();
          if (!v || g.agenda.some((x) => x.text.toLowerCase() === v.toLowerCase())) continue;
          g.agenda.push({ id: uid('task'), text: v, done: false, source: 'manual' });
        }
      });
    });
    setBusy(false);
  };
  return (
    <div className="space-y-2">
      <div className="flex justify-between items-center">
        <p className="text-xs text-gray-500">{L('Задачи по ходу истории. ✨ соберёт открытые цели из контекста.', 'Story tasks. ✨ extracts open goals from context.')}</p>
        <WandButton busy={busy} onClick={scan} title={L('Собрать задачи из контекста', 'Extract tasks from context')} />
      </div>
      <div className="flex gap-2">
        <input
          className="input !py-1 text-sm flex-1"
          placeholder={L('Новая задача…', 'New task…')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <button className="btn-ghost !px-3 !py-1 text-xs" onClick={add}>+</button>
      </div>
      {gm.agenda.length === 0 && <p className="text-gray-600 text-sm">—</p>}
      {gm.agenda.map((t, i) => (
        <div key={t.id} className="flex items-center gap-2">
          <input type="checkbox" checked={t.done} onChange={(e) => patchGm((g) => (g.agenda[i].done = e.target.checked))} />
          <input
            className={`input !py-1 text-sm flex-1 ${t.done ? 'line-through text-gray-500' : ''}`}
            value={t.text}
            onChange={(e) => patchGm((g) => (g.agenda[i].text = e.target.value))}
          />
          <button className="btn-danger !px-2 !py-1 text-xs" onClick={() => patchGm((g) => g.agenda.splice(i, 1))}>✕</button>
        </div>
      ))}
    </div>
  );
}

function SummaryTab({ project, onPatch, L }: { project?: Project | null; onPatch?: (m: (p: Project) => void) => void; L: Lf }) {
  const s = usePlayerStore();
  const memory = s.state?.memory ?? null;
  const [rebuilding, setRebuilding] = useState(false);
  const patchMemory = s.patchMemory;

  return (
    <div className="space-y-4">
      <p className="text-xs text-gray-500">
        {L('Вместо раздутого контекста — свёртки: каждая пишет главу в меморибук и обновляет снапшот «где мы сейчас». Главы больше не пережимаются.', 'Instead of a bloated context — folds: each writes a chapter into the memorybook and refreshes the "where we are now" snapshot. Chapters are never re-compressed.')}
      </p>

      {project && s.state && <FoldRouteBox project={project} onPatch={onPatch} />}

      {project && s.state && <MemoryStatus project={project} L={L} />}

      {/* Живой снапшот состояния — редактируемый (единый источник «где мы сейчас»). */}
      {memory && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <h4 className="font-semibold text-sm">{L('Состояние истории (живой снапшот)', 'Story state (living snapshot)')}</h4>
            {project && (
              <button
                className="btn-ghost !px-2 !py-0.5 text-xs shrink-0"
                disabled={rebuilding}
                title={L('Собрать заново по всем главам', 'Rebuild from all chapters')}
                onClick={async () => {
                  setRebuilding(true);
                  const id = pushToast('info', L('Пересобираю снапшот…', 'Rebuilding the snapshot…'));
                  try {
                    const text = await rebuildStoryState(project, memory);
                    s.patchMemory((m) => {
                      m.storyState = text;
                    });
                    updateToast(id, 'success', L('Снапшот пересобран', 'Snapshot rebuilt'));
                  } catch (e) {
                    updateToast(id, 'error', (e as Error).message);
                  } finally {
                    setRebuilding(false);
                  }
                }}
              >
                {rebuilding ? '…' : `↻ ${L('пересобрать', 'rebuild')}`}
              </button>
            )}
          </div>
          <p className="text-[11px] text-gray-500">
            {L(
              'Это НЕ пересказ ходов, а «где всё стоит сейчас»: кто есть кто, отношения и их причины, закрытые арки, открытые крючки, важные предметы, текущая сцена. Заменяется целиком при каждой свёртке. «Пересобрать» — собрать заново по всем главам, если снапшот оборвался или устарел. Правки руками сохраняются: для следующих ходов это авторитетный источник.',
              'Not a retelling of turns but "where everything stands now": who is who, relationships and their causes, resolved arcs, open hooks, key items, the current scene. Replaced wholesale on each fold. "Rebuild" reassembles it from all chapters. Hand edits are kept — this is authoritative for future turns.'
            )}
          </p>
          <div className="flex justify-end">
            <TokenBadge text={memory.storyState || ''} />
          </div>
          <textarea
            className="input !py-1 text-xs font-mono h-40"
            placeholder={L('появится после первой свёртки…', 'appears after the first fold…')}
            value={memory.storyState || ''}
            onChange={(e) => patchMemory((m) => { m.storyState = e.target.value; })}
          />
        </div>
      )}

      {/* Журнал эпизодов стал главами меморибука. */}
      {memory && (
        <p className="text-[11px] text-gray-500">
          {L(
            `Журнал эпизодов теперь — главы во вкладке «📖 Меморибук» (${chaptersOf(memory).length}). Там их можно править, выключать, давать ключи и пересобирать.`,
            `The episode log is now chapters in the "📖 Memorybook" tab (${chaptersOf(memory).length}). Edit, switch off, key and rebuild them there.`
          )}
        </p>
      )}
      {/* Архив сырых периодов — страховка: из него свёртку можно пересобрать. */}
      {memory && project && <RawArchiveList memory={memory} project={project} patchMemory={patchMemory} L={L} />}

      {!memory && <p className="text-xs text-gray-500">{L('Список свёрток появится во время игры.', 'The compression list appears during play.')}</p>}

      {/* Настройки саммари (проектные) */}
      {project && onPatch && <SummaryConfig project={project} onPatch={onPatch} L={L} />}
    </div>
  );
}

// Архив периодов: сырой текст каждого свёрнутого куска истории. Если свёртка
// вышла плохой или её вовсе нет (сбой саммарайзера), запись пересобирается отсюда.
// «Что сейчас в контексте» — чтобы автоматическая память была видна так же явно,
// как ручная. Показывает, сколько ходов уходит модели ДОСЛОВНО, сколько занимает
// системная часть, сколько осталось до свёртки и не выпадает ли что-то.
function MemoryStatus({ project, L }: { project: Project; L: Lf }) {
  const s = usePlayerStore();
  const state = s.state;
  const [fixed, setFixed] = useState(0);
  const [dropped, setDropped] = useState(0);

  // Считаем по РЕАЛЬНО собранному запросу (без векторного подсоса — он только
  // ради индикатора гонял бы эмбеддинги).
  useEffect(() => {
    let alive = true;
    if (!state) return;
    void buildRequest(project, state, '(next turn)', { skipVector: true, preview: true })
      .then((req) => {
        if (!alive) return;
        setFixed(req.fixedTokens ?? 0);
        setDropped(req.droppedUnfolded ?? 0);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [project, state?.turnCount, state?.history.length]);

  // Счёт по всему архиву — только когда меняется память, а не на каждый кусок
  // потокового ответа (панель подписана на весь стор).
  const health = useMemo(() => {
    if (!state) return null;
    const sel = selectMemory(project, state, '');
    const mem = state.memory;
    const ranges = archiveRanges(state);
    return {
      sel,
      chapters: chaptersOf(mem).filter((c) => c.source !== 'legacy'),
      covered: mem.foldedMsgCount ? Math.round(coverage(mem, 1, mem.foldedMsgCount) * 100) : 100,
      gaps: mem.rawArchive.filter(
        (c, i) =>
          !mem.memorybook.some((e) => e.kind === 'chapter' && e.source !== 'legacy' && e.archiveTurn === c.turn) &&
          coverage(mem, ranges[i].fromMsg, ranges[i].toMsg) < 0.9
      ).length,
    };
  }, [project, state?.memory, state?.history.length]);
  if (!state) return null;
  const budget = getPresetSettings().contextBudget;
  const live = liveHistoryTokens(project, state);
  const allowance = liveHistoryAllowance(budget, fixed || undefined);
  const liveTurns = Math.ceil(state.history.filter((m) => m.role === 'assistant').length);
  // Память — единственная часть системного блока, которая растёт по ходу игры
  // (журнал пополняется каждой свёрткой, снапшот пухнет). Показываем её отдельно
  // с её потолком: иначе непонятно, почему «контекст растёт», хотя история сжата.
  if (!health) return null;
  const { sel, chapters, covered, gaps } = health;
  const memTokens = sel.memoryTokens + sel.pick.tokens;
  const memCap = sel.budgets.memory + sel.budgets.memorybook;
  // ЗДОРОВЬЕ ПАМЯТИ: покрыт ли главами каждый свёрнутый кусок истории, удалась ли
  // последняя свёртка, как часто модель пропускает служебную сводку хода.
  const mem = state.memory;
  const failTurn = lastFoldFailureTurn();
  const log = state.stateBlockLog || [];
  const miss = log.filter((x) => x.status !== 'ok').length;
  const lost = log.filter((x) => x.status === 'lost').length;
  const snapAge = state.memory.storyStateAtTurn ? state.turnCount - state.memory.storyStateAtTurn : null;
  const pct = Math.min(100, Math.round((live / Math.max(1, allowance)) * 100));

  const Row = ({ label, value, hint }: { label: string; value: string; hint?: string }) => (
    <div className="flex items-baseline justify-between gap-2 text-xs">
      <span className="text-gray-500">{label}</span>
      <span className="text-gray-300 text-right">
        {value}
        {hint && <span className="text-gray-600"> {hint}</span>}
      </span>
    </div>
  );

  return (
    <div className="card !bg-panel2 !p-3 space-y-2">
      <h4 className="font-semibold text-sm">{L('Что сейчас уходит модели', 'What the model gets right now')}</h4>
      <Row
        label={L('Дословно (живая история)', 'Verbatim (live history)')}
        value={`${liveTurns} ${L('ходов', 'turns')}`}
        hint={`· ~${live.toLocaleString()} ${L('ток.', 'tok.')}`}
      />
      <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
        <div
          className={`h-full ${pct >= 100 ? 'bg-amber-400' : 'bg-emerald-500'}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="text-[11px] text-gray-500">
        {L(
          `Лимит живой истории ~${allowance.toLocaleString()} ток. При его достижении самое старое сворачивается в главу меморибука — дословный текст при этом сохраняется в архиве периода (ниже) и его можно вернуть.`,
          `Live-history limit ~${allowance.toLocaleString()} tok. On reaching it the oldest part folds into an episode — the verbatim text is kept in the period archive below and can be restored.`
        )}
      </p>
      <Row label={L('Системная часть', 'System part')} value={`~${fixed.toLocaleString()} ${L('ток.', 'tok.')}`} hint={L('мир, персонажи, память, телефон', 'world, characters, memory, phone')} />
      <Row
        label={L('· из них память', '· of which memory')}
        value={`~${memTokens.toLocaleString()} ${L('ток.', 'tok.')}`}
        hint={`${L('лимит', 'cap')} ~${memCap.toLocaleString()}`}
      />
      <Row label={L('Бюджет контекста', 'Context budget')} value={`${budget.toLocaleString()} ${L('ток.', 'tok.')}`} />
      <Row
        label={L('Главы', 'Chapters')}
        value={`${chapters.length}`}
        hint={`· ${L('архив периодов', 'period archive')}: ${mem.rawArchive.length}`}
      />
      <h4 className="font-semibold text-sm pt-1">{L('Здоровье памяти', 'Memory health')}</h4>
      <Row
        label={L('Свёрнутое описано главами', 'Folded history covered by chapters')}
        value={`${covered}%`}
        hint={gaps ? `· ${L('периодов без главы', 'periods without a chapter')}: ${gaps}` : ''}
      />
      <Row
        label={L('Последняя свёртка', 'Last fold')}
        value={failTurn ? L(`не удалась на ходу ${failTurn}`, `failed at turn ${failTurn}`) : L('без ошибок', 'no errors')}
      />
      {log.length > 0 && (
        <Row
          label={L('Служебная сводка хода', 'Per-turn status block')}
          value={
            miss
              ? L(`пропущена ${miss} из ${log.length}`, `missed ${miss} of ${log.length}`)
              : L(`на месте во всех ${log.length}`, `present in all ${log.length}`)
          }
          hint={miss ? `· ${L('добрано', 'recovered')} ${miss - lost}, ${L('потеряно', 'lost')} ${lost}` : ''}
        />
      )}
      {(gaps > 0 || covered < 90) && (
        <p className="text-[11px] text-amber-400">
          {L(
            '⚠ Часть свёрнутой истории не описана главами — модель знает о ней только по оглавлению и снапшоту. Откройте «📖 Меморибук» → «Восстановить главы из архива».',
            '⚠ Part of the folded history has no chapters — the model knows it only from the index and snapshot. Open "📖 Memorybook" → "Restore chapters from archive".'
          )}
        </p>
      )}
      {lost > 0 && (
        <p className="text-[11px] text-gray-500">
          {L(
            'Пропуски сводки больше не бьют по памяти: главы и эволюция собираются из самой прозы при свёртке. Сводка нужна для часов, досье и статусов Game Master.',
            'Missing status blocks no longer hurt memory: chapters and evolution are built from the prose itself at fold time. The block feeds the Game Master clock, dossiers and statuses.'
          )}
        </p>
      )}
      <Row
        label={L('Снапшот состояния', 'State snapshot')}
        value={
          snapAge === null
            ? L('ещё не собирался', 'not built yet')
            : snapAge <= 0
              ? L('свежий', 'fresh')
              : L(`отстаёт на ${snapAge} ход(ов)`, `${snapAge} turn(s) behind`)
        }
      />
      {dropped > 0 && (
        <p className="text-[11px] text-amber-400">
          {L(
            `⚠ ${dropped} сообщений не влезают в бюджет и обрезаются. Движок сворачивает их в память тем же ходом, но лучше поднять «Бюджет контекста» в пресете (🎚).`,
            `⚠ ${dropped} messages do not fit the budget and get trimmed. The engine folds them into memory the same turn, but raising the context budget in the preset (🎚) is better.`
          )}
        </p>
      )}
    </div>
  );
}

function RawArchiveList({
  memory,
  project,
  patchMemory,
  L,
}: {
  memory: MemoryState;
  project: Project;
  patchMemory: (m: (mem: MemoryState) => void) => void;
  L: Lf;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const restore = usePlayerStore((st) => st.restoreArchivedPeriod);
  const running = useChapterJob((st) => st.running);
  const state = usePlayerStore((st) => st.state);
  const ranges = useMemo(() => (state ? archiveRanges(state) : []), [state?.memory, state?.history.length]);
  if (!memory.rawArchive?.length) return null;
  void project;
  void patchMemory;

  return (
    <div className="space-y-2">
      <h4 className="font-semibold text-sm">
        {L('Архив периодов (сырой текст)', 'Period archive (raw text)')} ({memory.rawArchive.length})
      </h4>
      <p className="text-[11px] text-gray-500">
        {L(
          'Полный текст каждого свёрнутого куска истории — страховка от потери. «Пересобрать» собирает главу периода заново по дословному тексту (старая заменяется). «В историю» возвращает сообщения периода в живой контекст ДОСЛОВНО. Учтите, что вернувшиеся сообщения занимают бюджет контекста — после них стоит дать движку свернуть период заново.',
          'The full text of every folded chunk — your safety net. "Rebuild" asks the model to summarize it again. "To history" puts the period back into live context VERBATIM, recovering even what vanished from the log. Restored messages count against the context budget — let the engine fold the period again afterwards.'
        )}
      </p>
      {memory.rawArchive.map((chunk, i) => {
        const r = ranges[i];
        const has =
          memory.memorybook.some((c) => c.kind === 'chapter' && c.source !== 'legacy' && c.archiveTurn === chunk.turn) ||
          (!!r?.count && coverage(memory, r.fromMsg, r.toMsg) >= 0.9);
        return (
          <div key={`${chunk.turn}-${i}`} className="card !p-2 !bg-panel2">
            <div className="flex items-center gap-2 text-xs text-gray-500">
              <span>
                {L('до хода', 'up to turn')} {chunk.turn} · {Math.round(chunk.text.length / 1000)}k {L('симв.', 'chars')}
              </span>
              {!has && (
                <span className="text-amber-400">· {L('главы нет', 'no chapter')}</span>
              )}
              <button className="btn-ghost !px-2 !py-0.5 text-xs ml-auto" onClick={() => setOpen(open === i ? null : i)}>
                {open === i ? L('скрыть', 'hide') : L('текст', 'text')}
              </button>
              <button
                className="btn-ghost !px-2 !py-0.5 text-xs"
                disabled={running}
                onClick={() => void runChapterJob({ kind: 'chunk', archiveIndex: i })}
              >
                ↻ {has ? L('пересобрать', 'rebuild') : L('собрать главу', 'build chapter')}
              </button>
              <button
                className="btn-ghost !px-2 !py-0.5 text-xs"
                title={L(
                  'Вернуть сообщения этого периода в живую историю — ИИ снова увидит их дословно',
                  'Put this period back into live history — the AI will see it verbatim again'
                )}
                onClick={() => restore(i)}
              >
                ⤴ {L('в историю', 'to history')}
              </button>
            </div>
            {open === i && (
              <pre className="mt-1.5 max-h-48 overflow-y-auto scrollbar-thin whitespace-pre-wrap text-[11px] text-gray-300">
                {chunk.text}
              </pre>
            )}
          </div>
        );
      })}
    </div>
  );
}

function SummaryConfig({ project, onPatch, L }: { project: Project; onPatch: (m: (p: Project) => void) => void; L: Lf }) {
  const mc = project.memoryConfig;
  const patchMem = (p: Partial<MemoryConfig>) => onPatch((proj) => Object.assign(proj.memoryConfig, p));
  return (
    <div className="card !bg-panel2 !p-3 space-y-3">
      <h4 className="font-semibold text-sm">{L('Настройки саммари', 'Summary settings')}</h4>
      <Field
        label={
          mc.summaryEveryN > 0
            ? L(`Ещё и по числу ходов: каждые ${mc.summaryEveryN}`, `Also by turn count: every ${mc.summaryEveryN}`)
            : L('По числу ходов: выключено — только по объёму', 'By turn count: off — by size only')
        }
      >
        <div className="flex gap-2 flex-wrap">
          <button className={`chip !px-3 !py-1.5 nf-every-off ${mc.summaryEveryN <= 0 ? 'bg-accent2 text-white' : ''}`} onClick={() => patchMem({ summaryEveryN: 0 })}>
            {L('Выкл', 'Off')}
          </button>
          {[20, 30, 40].map((n) => (
            <button key={n} className={`chip !px-3 !py-1.5 ${mc.summaryEveryN === n ? 'bg-accent2 text-white' : ''}`} onClick={() => patchMem({ summaryEveryN: n })}>{n}</button>
          ))}
          <input type="number" min={0} className="input w-24" value={mc.summaryEveryN} onChange={(e) => patchMem({ summaryEveryN: Math.max(0, Number(e.target.value) || 0) })} />
        </div>
        <p className="text-[11px] text-gray-500 mt-1">
          {L(
            'Главный триггер — объём: память сворачивается, как только запрос подходит к бюджету контекста (с анкетами, лорбуком, пресетом и памятью). Этот — дополнительный: свернуть и раньше, раз в N ходов, даже если место есть. «Выкл» — только по объёму: история копится до потолка, потом одна свёртка.',
            'The main trigger is size: memory folds as soon as the request nears the context budget. This one is extra: also fold every N turns even if there is room. "Off" — by size only.'
          )}
        </p>
      </Field>
      <Field label={L(`Размер главы: ~${mc.chapterSize ?? 12} сообщений`, `Chapter size: ~${mc.chapterSize ?? 12} messages`)}>
        <div className="flex gap-2 flex-wrap">
          {[10, 12, 15, 20].map((n) => (
            <button
              key={n}
              className={`chip !px-3 !py-1.5 ${(mc.chapterSize ?? 12) === n ? 'bg-accent2 text-white' : ''}`}
              onClick={() => patchMem({ chapterSize: n })}
            >
              {n}
            </button>
          ))}
          <input
            type="number"
            min={4}
            max={60}
            className="input w-24"
            value={mc.chapterSize ?? 12}
            onChange={(e) => patchMem({ chapterSize: Math.max(4, Math.min(60, Number(e.target.value) || 12)) })}
          />
        </div>
        <p className="text-[11px] text-gray-500 mt-1">
          {L(
            'Свёртки идут по бюджету и бывают маленькими — глава копится через несколько свёрток, пока не наберёт столько сообщений (максимум в полтора раза больше). Уже собранные мелкие главы укрупняет кнопка в меморибуке.',
            'Folds follow the budget and can be small — a chapter accumulates over several folds until it has this many messages (at most 1.5×). Existing small chapters are merged by a button in the memorybook.'
          )}
        </p>
      </Field>
      <Field label={L(`Пунктов в главе: до ${mc.chapterMaxPoints ?? 4}`, `Points per chapter: up to ${mc.chapterMaxPoints ?? 4}`)}>
        <input
          type="number"
          min={2}
          max={15}
          className="input w-24"
          value={mc.chapterMaxPoints ?? 4}
          onChange={(e) => patchMem({ chapterMaxPoints: Math.max(2, Math.min(15, Number(e.target.value) || 4)) })}
        />
        <p className="text-[11px] text-gray-500 mt-1">
          {L(
            'Глава — бриф события: пара пунктов, только важное для истории (повороты, решения, сдвиги отношений, раскрытые факты, предметы, раны). Обстановка и диалоги не пишутся.',
            'A chapter is brief and keeps only what matters later: turns, decisions, relationship shifts, revealed facts, items and injuries. No atmosphere or small talk.'
          )}
        </p>
      </Field>
      <Field label={L(`Потолок ответа свёртки: ${mc.summaryMaxTokens ?? 8000} токенов`, `Summary answer cap: ${mc.summaryMaxTokens ?? 8000} tokens`)}>
        <input
          type="number"
          min={1000}
          max={32000}
          step={500}
          className="input w-28"
          value={mc.summaryMaxTokens ?? 8000}
          onChange={(e) =>
            patchMem({ summaryMaxTokens: Math.max(1000, Math.min(32000, Number(e.target.value) || 8000)) })
          }
        />
        <p className="text-[11px] text-gray-500 mt-1">
          {L(
            'Свёртка отдаёт три части сразу — главу, сдвиги персонажей и ПОЛНЫЙ снапшот состояния, — поэтому ответ длинный. Мало токенов = снапшот обрывается на середине (например, на секции «NOW»); тогда движок пересобирает его отдельным запросом.',
            'A fold returns two parts at once — the log entry and the FULL state snapshot — so the answer is long. Too few tokens and the snapshot gets cut mid-way.'
          )}
        </p>
      </Field>
      <Field label={L('Кастомный промпт саммарайзера (опц.)', 'Custom summarizer prompt (opt.)')} tokens={mc.summaryPrompt || ''}>
        <p className="text-[11px] text-gray-500 mb-1">
          {mc.summaryPrompt?.trim()
            ? L(
                '⚠️ Заполнено — работает ВАШ промпт, подробный дефолт движка отключён: у глав не будет названий и ключей от модели (движок подставит свои), снапшот соберётся отдельным запросом. Если саммари выходят мелкими, очистите поле кнопкой ниже.',
                '⚠️ Filled in — YOUR prompt is used and the engine default is off. If summaries come out thin, clear the field with the button below.'
              )
            : L(
                'Пусто — работает дефолт движка: глава с названием и ключами (события, решения, движение отношений, предметы), сдвиги отслеживаемых персонажей и живой снапшот состояния.',
                'Empty — the engine default is used: a titled, keyed chapter (events, decisions, relationship movement, items), shifts of tracked characters and a living state snapshot.'
              )}
        </p>
        <textarea className="input h-20" value={mc.summaryPrompt || ''} onChange={(e) => patchMem({ summaryPrompt: e.target.value || undefined })} />
        {mc.summaryPrompt?.trim() && (
          <button className="btn-ghost !px-2 !py-1 text-xs mt-1" onClick={() => patchMem({ summaryPrompt: undefined })}>
            ↺ {L('Вернуть дефолтный промпт движка', 'Restore the engine default')}
          </button>
        )}
      </Field>
      <div>
        <label className="flex items-center gap-2 text-sm mb-2">
          <input
            type="checkbox"
            checked={!!project.aiConfig.summaryConnection}
            onChange={(e) => onPatch((p) => {
              const g = getConnection();
              p.aiConfig.summaryConnection = e.target.checked ? { provider: g.provider, baseUrl: g.baseUrl, model: g.model } : undefined;
            })}
          />
          {L('Отдельный API для саммари (иначе — основной)', 'Separate API for summary (else — main)')}
        </label>
        {project.aiConfig.summaryConnection && (
          <ApiConnectionField conn={project.aiConfig.summaryConnection} keyRole="summary" onChange={(conn) => onPatch((p) => (p.aiConfig.summaryConnection = conn))} />
        )}
      </div>
    </div>
  );
}

function VectorTab({ project, onPatch, L }: { project?: Project | null; onPatch?: (m: (p: Project) => void) => void; L: Lf }) {
  if (!project || !onPatch) return <p className="text-sm text-gray-400">{L('Откройте проект.', 'Open a project.')}</p>;
  const mc = project.memoryConfig;
  const patchMem = (p: Partial<MemoryConfig>) => onPatch((proj) => Object.assign(proj.memoryConfig, p));
  return (
    <div>
      <p className="text-xs text-gray-500 mb-3">
        {L(
          'Каждый ход движок ищет в свёрнутой истории дословные отрывки, похожие на то, что происходит сейчас, и кладёт их в блок меморибука. Единица поиска — один ход, модели уходит отрывок вокруг совпадения.',
          'Every turn the engine searches the folded history for verbatim passages similar to what is happening now and puts them into the memorybook block. The unit is one turn; the model gets the passage around the match.'
        )}
      </p>
      <div className="flex gap-2 mb-3 flex-wrap">
        {(['keyword', 'builtin', 'custom', 'off'] as VectorizationMode[]).map((m) => (
          <button key={m} className={`chip !px-3 !py-1.5 ${mc.vectorization === m ? 'bg-accent2 text-white' : ''}`} onClick={() => patchMem({ vectorization: m })}>
            {m === 'off' ? L('Выкл', 'Off') : m === 'keyword' ? L('По словам', 'By words') : m === 'builtin' ? L('Встроенная модель', 'Built-in model') : L('Свой API', 'Custom API')}
          </button>
        ))}
      </div>
      {mc.vectorization === 'keyword' && (
        <p className="text-xs text-gray-500">
          {L(
            'Поиск по словам (BM25): без модели, мгновенно, офлайн и на любом языке. Частые слова (имя героини, «сказал») не учитываются, редкие — весят больше. Рекомендуется для русских игр.',
            'Word search (BM25): no model, instant, offline, any language. Frequent words are ignored, rare ones weigh more. Recommended for non-English stories.'
          )}
        </p>
      )}
      {mc.vectorization === 'builtin' && (
        <p className="text-xs text-gray-500">
          {L(
            'Модель смыслов MiniLM (~25 МБ) грузится в браузере и считает в Web Worker. Она обучена на английском: на русском тексте ищет заметно хуже поиска по словам.',
            'The MiniLM meaning model (~25 MB) loads in-browser and runs in a Web Worker. It is English-trained: on non-English text it does noticeably worse than word search.'
          )}
        </p>
      )}
      {mc.vectorization === 'custom' && (
        <ApiConnectionField
          conn={mc.embeddingsConnection || { provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'text-embedding-3-small' }}
          keyRole="embeddings"
          onChange={(conn) => patchMem({ embeddingsConnection: conn })}
        />
      )}
    </div>
  );
}

// Селектор ассетов (Batch 5.4): источник выбора emotion/наряда/музыки — основной
// (как сейчас), отдельное дешёвое подключение, или локальная модель в браузере.
function SelectorTab({ project, onPatch, L }: { project?: Project | null; onPatch?: (m: (p: Project) => void) => void; L: Lf }) {
  if (!project || !onPatch) return <p className="text-sm text-gray-400">{L('Откройте проект.', 'Open a project.')}</p>;
  const cfg = project.aiConfig.assetSelector || { source: 'main' as const };
  const setSource = (source: AssetSelectorSource) =>
    onPatch((p) => {
      const g = getConnection();
      p.aiConfig.assetSelector = {
        source,
        customApi:
          source === 'custom'
            ? p.aiConfig.assetSelector?.customApi || { provider: g.provider, baseUrl: g.baseUrl, model: g.model }
            : undefined,
      };
    });
  const options: { id: AssetSelectorSource; label: string; hint: string }[] = [
    { id: 'main', label: L('Основной', 'Main'), hint: L('Ассеты выбирает сам Рассказчик (как сейчас).', 'The Narrator picks assets itself (as now).') },
    { id: 'custom', label: L('Отдельный API', 'Separate API'), hint: L('Дешёвая/быстрая модель только для выбора ассетов.', 'A cheap/fast model just for asset selection.') },
    { id: 'local', label: L('Локальная', 'Local'), hint: L('Модель MiniLM в браузере (Web Worker), ничего наружу.', 'MiniLM model in-browser (Web Worker), nothing leaves the device.') },
  ];
  return (
    <div>
      <p className="text-xs text-gray-500 mb-3">
        {L(
          'Выбор эмоции (из 11), наряда и музыкального настроения — задача классификации из закрытого списка. Её можно снять с дорогого основного запроса. Эмоции остаются закрытым словарём; невалидный ответ селектора не крашит игру (откат к выбору Рассказчика).',
          'Picking emotion (of 11), outfit and music mood is closed-list classification. It can be offloaded from the expensive main request. Emotions stay a closed vocabulary; an invalid selector reply never crashes the game (falls back to the Narrator\'s choice).'
        )}
      </p>
      <div className="flex gap-2 mb-3 flex-wrap">
        {options.map((o) => (
          <button key={o.id} className={`chip !px-3 !py-1.5 ${cfg.source === o.id ? 'bg-accent2 text-white' : ''}`} onClick={() => setSource(o.id)}>
            {o.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-gray-500 mb-3">{options.find((o) => o.id === cfg.source)?.hint}</p>
      {cfg.source === 'custom' && (
        <ApiConnectionField
          conn={cfg.customApi || { provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: '' }}
          keyRole="assetSelector"
          onChange={(conn) => onPatch((p) => { if (p.aiConfig.assetSelector) p.aiConfig.assetSelector.customApi = conn; })}
        />
      )}
    </div>
  );
}

// РЕЖИМ ВЫБОРА (текстовый РП). Подключаемый по проекту: в конце ответа модель
// предлагает варианты, они показываются кнопками; своё можно написать как обычно.
function ChoicesTab({
  project,
  onPatch,
  L,
}: {
  project?: Project | null;
  onPatch?: (mutator: (p: Project) => void) => void;
  L: Lf;
}) {
  if (!project) return <p className="text-sm text-gray-500">{L('Откройте проект.', 'Open a project.')}</p>;
  const cfg = normalizeChoiceMode(project.choiceMode) ?? { enabled: false, count: 3, paid: false };
  const res = payableResources(project);
  const patch = (p: Partial<typeof cfg>) =>
    onPatch?.((pr) => {
      pr.choiceMode = { ...cfg, ...p };
    });
  return (
    <div className="space-y-4">
      <label className="flex items-start gap-2 cursor-pointer">
        <input type="checkbox" className="mt-1" checked={cfg.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
        <span>
          <span className="font-medium text-sm">{L('Режим выбора', 'Choice mode')}</span>
          <span className="block text-xs text-gray-500 mt-0.5">
            {L(
              'В конце каждого ответа — кнопки с вариантами, что делать дальше. Нажали — модель сама пишет, как герой это делает, и что происходит дальше. Своё можно написать в строке ввода, как обычно. Для тех, кому хочется не писать каждый ход, а отдаться истории.',
              'Each reply ends with buttons: what to do next. Pick one and the model writes your hero doing it and what follows. You can still type your own move.'
            )}
          </span>
        </span>
      </label>
      {cfg.enabled && (
        <>
          <div>
            <div className="text-sm mb-1">{L('Сколько вариантов', 'How many options')}</div>
            <div className="inline-flex rounded-lg overflow-hidden border border-white/10">
              {[2, 3, 4].map((n) => (
                <button
                  key={n}
                  className={`px-4 py-1.5 text-sm ${cfg.count === n ? 'bg-accent text-white' : 'bg-panel2 hover:bg-white/10'}`}
                  onClick={() => patch({ count: n })}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
          <label className={`flex items-start gap-2 ${res.length ? 'cursor-pointer' : 'opacity-60'}`}>
            <input
              type="checkbox"
              className="mt-1"
              disabled={!res.length}
              checked={cfg.paid && res.length > 0}
              onChange={(e) => patch({ paid: e.target.checked })}
            />
            <span>
              <span className="font-medium text-sm">{L('Платные выборы', 'Paid choices')}</span>
              <span className="block text-xs text-gray-500 mt-0.5">
                {res.length
                  ? L(
                      `Изредка один вариант — смелее или выгоднее, но за цену: ${res.map((r) => r.name).join(', ')}. Списывает движок при нажатии; не хватает — кнопка неактивна.`,
                      `Now and then one option costs: ${res.map((r) => r.name).join(', ')}. The engine charges it on click.`
                    )
                  : L(
                      'Платить нечем: в проекте нет статов, и телефон выключен. Добавьте стат (например, деньги) в конструкторе или включите телефон.',
                      'Nothing to pay with: the project has no stats and the phone is off.'
                    )}
              </span>
            </span>
          </label>
        </>
      )}
    </div>
  );
}
