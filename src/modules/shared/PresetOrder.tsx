import { useState, type ReactNode } from 'react';
import { TokenBadge } from '../../shared/TokenBadge';
import { uid } from '../../shared/utils';
import { useGlobalNotes } from '../../shared/globalNotes';
import type { AdvancedPromptBlock, AuthorNote, LlmRole, NarrativeMode } from '../../shared/types';
import { DEFAULT_BAN_WORDS } from '../../shared/types';
import type { PresetSettings } from '../../ai/presetSettings';
import type { PromptBlock, PromptPreset } from '../../ai/promptPreset';
import type { EngineDirective } from '../../ai/requestTrace';
import { useRequestTrace } from '../../ai/requestTrace';
import { DYN_LABEL, isPlanBlock, missingDynamics, planBlockOf, moveInFlow, placeBlocks, activeGenres, genreName, paceName, pickOne, swapGenres, toggleBlock, toggleGenre, toneName } from '../../ai/presetLayout';
import { cachePromptOn } from '../../ai/connection';
import { prefillRoute } from '../../ai/providers';
import { blockChecks } from '../../ai/thinkingPlan';
import { usePlayerStore } from '../player/playerStore';

// ВЕСЬ ЗАПРОС ОДНИМ СПИСКОМ, в том порядке, в каком его прочтёт модель. Рядом с
// блоками пресета стоит всё остальное, что уходит в запрос: записка, заметки, ваш
// ход, указания движка, префилл. У всего, что можно выключить, — своя галочка.

export const ROLE_LABEL: Record<LlmRole, string> = { system: 'system', user: 'user', assistant: 'assistant' };

export function RoleSelect({ value, onChange, label }: { value: LlmRole; onChange: (r: LlmRole) => void; label: string }) {
  return (
    <select className="input !py-0.5 !px-1.5 !w-auto text-xs nf-role" aria-label={`Роль: ${label}`} title="От чьего имени уходит блок: system — правила, user — вы, assistant — модель" value={value} onChange={(e) => onChange(e.target.value as LlmRole)}>
      {(['system', 'user', 'assistant'] as const).map((r) => (
        <option key={r} value={r}>
          {ROLE_LABEL[r]}
        </option>
      ))}
    </select>
  );
}

/** Место вставки: '' — обычное для этого вида, число — глубина в переписке. */
function DepthSelect({ value, onChange, flow, min = 0, label }: { value: number | undefined; onChange: (d: number | undefined) => void; flow?: string; min?: number; label: string }) {
  const names: Record<number, string> = { 0: 'после хода (0)', 1: 'перед ходом (1)', 2: 'перед последним ответом (2)' };
  const depths = [0, 1, 2, 3, 4, 5, 6, 8, 10].filter((d) => d >= min);
  if (value !== undefined && !depths.includes(value)) depths.push(value);
  return (
    <select className="input !py-0.5 !px-1.5 !w-auto max-w-full text-xs nf-depth" aria-label={`Место: ${label}`} value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}>
      {flow && <option value="">{flow}</option>}
      {depths.map((d) => (
        <option key={d} value={d}>
          {names[d] ?? `глубина ${d}`}
        </option>
      ))}
    </select>
  );
}

function Row({
  name,
  on,
  onToggle,
  tokens,
  tag,
  controls,
  children,
  className = '',
}: {
  name: ReactNode;
  on?: boolean;
  onToggle?: (on: boolean) => void;
  tokens?: string | string[];
  tag?: ReactNode;
  controls?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const plain = typeof name === 'string' ? name : undefined;
  return (
    <div className={`nf-order-row border-t border-white/5 py-1.5 ${className}`} data-name={plain}>
      <div className="flex items-center gap-2 flex-wrap">
        {controls}
        {onToggle ? <input type="checkbox" checked={!!on} onChange={(e) => onToggle(e.target.checked)} aria-label={`Отправлять: ${plain ?? ''}`} /> : <span className="w-[13px]" />}
        <button className={`flex-1 min-w-[8rem] text-left text-sm break-words ${on === false ? 'text-gray-500' : 'text-gray-100'}`} aria-expanded={children ? open : undefined} disabled={!children} onClick={() => setOpen(!open)}>
          {name}
          {children && <span className="text-gray-500 ml-1.5">{open ? '▾' : '▸'}</span>}
        </button>
        {tag}
        {tokens !== undefined && <TokenBadge className={on === false ? 'opacity-50' : ''} text={tokens} />}
      </div>
      {open && children && <div className="mt-2 mb-1 space-y-2">{children}</div>}
    </div>
  );
}

function Zone({ title, hint, children, id }: { title: string; hint: string; children: ReactNode; id: string }) {
  return (
    <section className="nf-order-zone mb-4" data-zone={id}>
      <div className="flex items-baseline gap-2 mb-1 flex-wrap">
        <h4 className="font-semibold text-sm">{title}</h4>
        <span className="text-xs text-gray-400">{hint}</span>
      </div>
      {children}
    </section>
  );
}

export function PresetOrder({
  preset,
  cfg,
  mode,
  alien,
  onBlocks,
  patch,
  blockExtras,
}: {
  preset: PromptPreset;
  cfg: PresetSettings;
  mode: NarrativeMode;
  /** Чужой пресет: длину хода и стоп-слова по умолчанию движок ему не навязывает. */
  alien: boolean;
  onBlocks: (blocks: PromptBlock[]) => void;
  patch: (p: Partial<PresetSettings>) => void;
  /** Что панель показывает внутри раскрытого блока: перенос, сброс, предупреждения. */
  blockExtras: (b: PromptBlock) => ReactNode;
}) {
  const [hideOff, setHideOff] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const inGame = usePlayerStore((s) => !!s.state);
  const ooc = usePlayerStore((s) => s.state?.oocNote ?? '');
  const setOoc = usePlayerStore((s) => s.setOocNote);
  const projectNotes = usePlayerStore((s) => s.state?.authorNotes ?? NO_NOTES);
  const setProjectNotes = usePlayerStore((s) => s.setAuthorNotes);
  const globalNotes = useGlobalNotes((s) => s.notes);
  const setGlobalNotes = useGlobalNotes((s) => s.setNotes);

  const isRp = mode === 'rp';
  const cache = cachePromptOn();
  const places = placeBlocks(preset.blocks, cache);
  const blocks = preset.blocks;
  const off = new Set(cfg.engineOff ?? []);
  const toggleEngine = (key: EngineDirective, on: boolean) => {
    const next = new Set(off);
    if (on) next.delete(key);
    else next.add(key);
    patch({ engineOff: next.size ? [...next] : undefined });
  };
  const planBlock = planBlockOf(blocks);
  const switches = [
    { cls: 'nf-tone', title: 'Тон мира', none: 'Без тона', group: toneName, hint: 'Какие люди и чем всё кончается. Всегда один. Свой тон: блок, который начинается со строки «WORLD TONE: НАЗВАНИЕ — ON».' },
    { cls: 'nf-genres', title: 'Жанры', none: 'Без жанра', group: genreName, hint: 'Что происходит. Первый выбранный главный, следующий добавляется вторым. Сочетаются с любым тоном. Свой жанр: блок со строкой «GENRE: НАЗВАНИЕ — ON» в начале.' },
    { cls: 'nf-rel-pace', title: 'Отношения', none: 'По ситуации', group: paceName, hint: 'Как быстро растут чувства и доверие к вашему герою, при любом тоне и жанре. В смуте секс чувств не ждёт. «По ситуации»: правила о темпе нет, решают характеры и момент.' },
  ].map((x) => {
    const order = ['rp_ow_chill', 'rp_ow_real', 'rp_ow_grey'];
    const at = (b: PromptBlock) => (order.indexOf(b.builtinKey ?? '') + order.length + 1) % (order.length + 1);
    const list = blocks.filter((b) => x.group(b) !== undefined);
    return { ...x, list: x.group === toneName ? [...list].sort((a, b) => at(a) - at(b)) : list };
  });
  const genresOn = activeGenres(blocks);
  const planOn = planBlock ? planBlock.enabled && !!planBlock.content.trim() : !!cfg.guidedThinking && !alien;
  const patchBlock = (id: string, p: Partial<PromptBlock>) => onBlocks(blocks.map((b) => (b.id === id ? { ...b, ...p } : b)));
  const dropOn = (toId: string) => {
    if (!dragId || dragId === toId) return;
    const from = blocks.findIndex((b) => b.id === dragId);
    const to = blocks.findIndex((b) => b.id === toId);
    const next = [...blocks];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onBlocks(next);
  };
  // Глубина, на которой вставка окажется на самом деле: кэш прижимает её к ходу.
  const real = (d: number) => (cache ? Math.min(d, 1) : d);

  const blockRow = (b: PromptBlock) => {
    if (hideOff && !b.enabled) return null;
    const history = b.dynamic === 'history';
    const plan = isPlanBlock(b);
    const checks = plan ? blockChecks(blocks) : [];
    // Место этих блоков от порядка списка не зависит — стрелок у них нет.
    const inDepth = b.injectDepth !== undefined || plan;
    const place = places.get(b.id);
    return (
      <div
        key={b.id}
        draggable={!inDepth}
        onDragStart={() => setDragId(b.id)}
        onDragEnd={() => setDragId(null)}
        onDragOver={(e) => e.preventDefault()}
        onDrop={() => dropOn(b.id)}
        className={dragId === b.id ? 'opacity-50' : ''}
      >
        <Row
          name={b.name}
          on={b.enabled}
          onToggle={(enabled) => onBlocks(toggleBlock(blocks, b.id, enabled))}
          tokens={b.dynamic ? undefined : b.content}
          className={history ? 'bg-accent2/10 rounded-lg px-2' : ''}
          tag={
            <>
              {b.dynamic && !history && <span className="text-[11px] text-gray-500">заполняет движок</span>}
              {toneName(b) !== undefined && <span className="text-[11px] text-gray-500">тон</span>}
              {genreName(b) !== undefined && <span className="text-[11px] text-gray-500">{genresOn[1]?.id === b.id ? 'второй жанр' : 'жанр'}</span>}
              {place === 'live' && <span className="text-[11px] text-amber-300">перенёс кэш</span>}
              {!history && !plan && <RoleSelect label={b.name} value={b.role || 'system'} onChange={(role) => patchBlock(b.id, { role })} />}
            </>
          }
          controls={
            <span className={`inline-flex shrink-0 ${inDepth ? 'invisible' : ''}`}>
              {([-1, 1] as const).map((d) => {
                const next = moveInFlow(blocks, b.id, d);
                return (
                  <button key={d} className="w-7 h-7 text-xs text-[#d6cdf0] rounded hover:bg-white/10 disabled:opacity-25" disabled={next === blocks} aria-label={`Переместить «${b.name}» ${d < 0 ? 'выше' : 'ниже'}`} onClick={() => onBlocks(next)}>
                    {d < 0 ? '▲' : '▼'}
                  </button>
                );
              })}
            </span>
          }
        >
          {history ? undefined : (
            <>
              <div className="flex items-center gap-2 flex-wrap text-xs text-gray-400">
                <input className="input !py-1 text-sm flex-1 min-w-[10rem]" aria-label="Название блока" value={b.name} onChange={(e) => patchBlock(b.id, { name: e.target.value })} />
                {!plan && <DepthSelect label={b.name} flow="по порядку списка" value={b.injectDepth} onChange={(injectDepth) => patchBlock(b.id, { injectDepth })} />}
              </div>
              {b.dynamic ? (
                <p className="text-xs text-gray-400">Текст собирает движок из вашей истории. Увидеть его целиком можно в «Что уходит модели».</p>
              ) : (
                <textarea className="input h-40 text-sm font-mono" aria-label={`Текст: ${b.name}`} value={b.content} onChange={(e) => patchBlock(b.id, { content: e.target.value })} />
              )}
              {plan && (
                <div className="text-xs text-gray-400 space-y-1 nf-plan-help">
                  <p>Модель пишет эти шаги в начале ответа, внутри &lt;thinking&gt;, и только потом сцену. В ленте план не виден: прочитать его можно в «Что уходит модели» → «Последний отправленный».</p>
                  <p>
                    На место <code>{'{{checks}}'}</code> встают строки «CHECK: …» из включённых блоков. Сейчас их {checks.length}
                    {checks.length ? `: ${checks.map((c) => c.split(':')[0]).join(', ')}.` : '.'} Такую строку можно добавить в любой блок.
                  </p>
                </div>
              )}
              {blockExtras(b)}
            </>
          )}
        </Row>
      </div>
    );
  };

  const engineRow = (key: EngineDirective, name: string, about: string) =>
    hideOff && off.has(key) ? null : (
      <Row key={key} name={name} on={!off.has(key)} onToggle={(on) => toggleEngine(key, on)} tag={<span className="text-[11px] text-gray-500">указание движка</span>}>
        <p className="text-xs text-gray-400">{about}</p>
      </Row>
    );

  // ── Заметки ──
  const notes = [
    ...globalNotes.map((n) => ({ n, global: true })),
    ...projectNotes.map((n) => ({ n, global: false })),
  ].filter((x) => x.n.text.trim());
  const patchNote = (x: { n: AuthorNote; global: boolean }, p: Partial<AuthorNote>) => {
    const list = x.global ? globalNotes : projectNotes;
    (x.global ? setGlobalNotes : setProjectNotes)(list.map((n) => (n.id === x.n.id ? { ...n, ...p } : n)));
  };
  const noteRow = (x: { n: AuthorNote; global: boolean }) =>
    hideOff && off.has('notes') ? null : (
      <Row
        key={x.n.id}
        name={`📝 Заметка${x.global ? ' для всех историй' : ''}: ${x.n.text.trim().slice(0, 60)}`}
        on={!off.has('notes')}
        onToggle={(on) => toggleEngine('notes', on)}
        tokens={x.n.text}
        tag={<DepthSelect label="заметка" flow="в указаниях после хода" min={1} value={x.n.depth} onChange={(depth) => patchNote(x, { depth })} />}
      >
        <textarea className="input h-24 text-sm" aria-label="Текст заметки" value={x.n.text} onChange={(e) => patchNote(x, { text: e.target.value })} />
        <p className="text-xs text-gray-400">Галочка включает и выключает все авторские заметки сразу. Удалить или добавить заметку можно в панели заметок в игре.</p>
      </Row>
    );

  // ── Свои вставки прежнего вида (общие для всех пресетов) ──
  const adv = cfg.advancedBlocks ?? [];
  const patchAdv = (i: number, p: Partial<AdvancedPromptBlock> | null) => patch({ advancedBlocks: p ? adv.map((b, j) => (j === i ? { ...b, ...p } : b)) : adv.filter((_, j) => j !== i) });
  const advRow = (b: AdvancedPromptBlock, i: number) => (
    <Row
      key={`adv${i}`}
      name={`Общая вставка: ${b.content.trim().slice(0, 50) || 'пусто'}`}
      tokens={b.content}
      tag={<RoleSelect label="общая вставка" value={b.role ?? 'user'} onChange={(role) => patchAdv(i, { role: role === 'user' ? undefined : role })} />}
    >
      <textarea className="input h-24 text-sm" aria-label="Текст вставки" value={b.content} onChange={(e) => patchAdv(i, { content: e.target.value })} />
      <div className="flex gap-2 items-center flex-wrap">
        <DepthSelect label="общая вставка" value={b.depth} onChange={(d) => patchAdv(i, { depth: d ?? 0 })} />
        <select className="input !py-0.5 !w-auto text-xs" aria-label="Режим вставки" value={b.mode ?? ''} onChange={(e) => patchAdv(i, { mode: (e.target.value || undefined) as NarrativeMode | undefined })}>
          <option value="">в обоих режимах</option>
          <option value="vn">только новелла</option>
          <option value="rp">только РП</option>
        </select>
        <button className="btn-danger !px-2 !py-1 text-xs" onClick={() => patchAdv(i, null)}>
          Удалить
        </button>
      </div>
      <p className="text-xs text-gray-400">Работает во всех пресетах.</p>
    </Row>
  );

  // Всё, что вставляется «на глубину», — в том же порядке, что и у сборщика.
  const inserts: { depth: number; row: ReactNode }[] = [
    ...blocks.filter((b) => b.injectDepth !== undefined).map((b) => ({ depth: real(b.injectDepth!), row: blockRow(b) })),
    ...adv.flatMap((b, i) => (!b.mode || b.mode === mode ? [{ depth: real(Math.max(0, Math.floor(b.depth))), row: advRow(b, i) }] : [])),
    ...notes.filter((x) => x.n.depth).map((x) => ({ depth: real(x.n.depth!), row: noteRow(x) })),
  ];
  const at = (d: number) => inserts.filter((x) => x.depth === d).map((x) => x.row);
  const inside = [...new Set(inserts.map((x) => x.depth))].filter((d) => d > 1).sort((a, b) => b - a);
  const rows = (p: string) => blocks.filter((b) => places.get(b.id) === p).map(blockRow);
  const historyOn = blocks.some((b) => b.dynamic === 'history' && b.enabled);

  const ban = cfg.banWords ?? (alien ? '' : DEFAULT_BAN_WORDS);
  const hasLang = blocks.some((b) => b.builtinKey === 'language' || b.builtinKey === 'rp_language');
  const route = prefillRoute();
  const before = rows('before');
  // Зоны «перед перепиской» обычно нет: номера идут подряд без неё.
  const hasBefore = before.some(Boolean) || !historyOn;
  const n = (i: number) => (hasBefore ? i : i - 1);

  return (
    <div className="nf-preset-order">
      <div className="flex items-center gap-3 flex-wrap mb-3">
        <label className="flex items-center gap-2 text-sm cursor-pointer">
          <input type="checkbox" checked={hideOff} onChange={(e) => setHideOff(e.target.checked)} />
          Скрыть выключенное
        </label>
        <button className="btn-ghost !px-3 !py-1 text-xs ml-auto nf-open-inspector" onClick={() => useRequestTrace.getState().show('next')}>
          Что уходит модели
        </button>
      </div>
      {switches.map((x) => {
        if (!x.list.length) return null;
        const many = x.group === genreName;
        const on = many ? genresOn : x.list.filter((b) => b.enabled);
        // Тон есть всегда; «без тона» показываем, только если его уже выключили галочкой.
        const chips = x.group === toneName && on.length ? x.list : [null, ...x.list];
        return (
          <div key={x.cls} className={`mb-4 ${x.cls}`} role={many ? 'group' : 'radiogroup'} aria-label={x.title}>
            <p className="font-medium text-sm mb-1.5">{x.title}</p>
            <div className="flex flex-wrap gap-1.5">
              {chips.map((m) => {
                const active = m ? on.some((b) => b.id === m.id) : !on.length;
                const place = many && m && on.length > 1 ? on.findIndex((b) => b.id === m.id) : -1;
                return (
                  <button
                    key={m?.id ?? 'none'}
                    {...(many ? { 'aria-pressed': active } : { role: 'radio', 'aria-checked': active })}
                    className={`rounded-full border px-3 py-1.5 text-xs ${active ? 'border-accent bg-accent/25 text-white' : 'border-white/15 text-gray-300 hover:bg-white/10'}`}
                    onClick={() => onBlocks(many ? toggleGenre(blocks, m?.id ?? null) : pickOne(blocks, m?.id ?? null, x.group))}
                  >
                    {m ? m.name.replace(/^\S+\s*(Режим|Тон|Жанр):\s*|Отношения:\s*/gu, '') : x.none}
                    {place >= 0 && <span className="text-gray-300"> · {place ? 'второй' : 'главный'}</span>}
                  </button>
                );
              })}
            </div>
            {many && on.length > 1 && (
              <button className="text-xs text-accent underline mt-1.5 nf-swap-genres" onClick={() => onBlocks(swapGenres(blocks))}>
                Поменять главный и второй местами
              </button>
            )}
            <p className="text-xs text-gray-400 mt-1.5">{x.hint}</p>
          </div>
        );
      })}
      <p className="text-xs text-gray-400 mb-4">Модель читает этот список сверху вниз. Чем ниже блок, тем он ближе к её ответу и тем сильнее действует. Нажмите на название, чтобы открыть текст.</p>

      <Zone id="system" title="1. Системная часть" hint="правила, мир, память: начало запроса">
        {rows('system')}
        {missingDynamics(blocks, isRp ? 'rp' : 'vn').map((k) => (
          <Row
            key={k}
            name={DYN_LABEL[k]}
            on
            onToggle={() => {
              // Выключить то, чего в пресете нет, можно одним способом: завести блок выключенным.
              const at = blocks.findIndex((b) => b.dynamic === 'history');
              const block: PromptBlock = { id: uid('blk'), name: `↳ ${DYN_LABEL[k]}`, enabled: false, content: '', dynamic: k };
              onBlocks(at < 0 ? [...blocks, block] : [...blocks.slice(0, at), block, ...blocks.slice(at)]);
            }}
            tag={<span className="text-[11px] text-amber-300">нет в пресете, добавил движок</span>}
          />
        ))}
        {!(alien && isRp) && engineRow('length', 'Длина хода', `Сейчас ${cfg.turnLength.min}–${cfg.turnLength.max} слов. Число задаётся ниже, в «Параметрах хода». Повторяется одной строкой в самом конце.`)}
        {engineRow('language', 'Язык повествования', 'На каком языке писать историю. Выбирается ниже, в «Параметрах хода».')}
        {cfg.narrativeLanguage !== 'en' && !hasLang && !alien && engineRow('style', 'Стиль русского', 'Современный литературный русский, без «ишь» и «гляди-ка».')}
        {cfg.narrativeLanguage === 'en' && !hasLang && !alien && engineRow('style', 'Стиль английского', 'Современная английская проза, а не перевод с русского.')}
        {engineRow('order', 'Пояснение порядка', 'Говорит модели, что переписка новее памяти и важнее её.')}
      </Zone>

      {hasBefore && (
        <Zone id="before" title="2. Перед перепиской" hint="отдельными сообщениями">
          {before}
          {!historyOn && <p className="text-xs text-amber-300">Блок «История переписки» выключен или отсутствует: переписка всё равно уйдёт, после всех блоков.</p>}
        </Zone>
      )}

      <Zone id="history" title={`${n(3)}. Переписка`} hint="ваши ходы и ответы модели">
        {rows('history')}
        {inside.map((d) => (
          <div key={d}>
            <p className="text-xs text-emerald-300 mt-2">
              Внутри переписки, глубина {d}
              {d === 2 && ': перед последним ответом модели'}
            </p>
            {at(d)}
          </div>
        ))}
      </Zone>

      <Zone id="pre-move" title={`${n(4)}. Прямо перед вашим ходом`} hint="сильное место для правил сцены">
        {rows('below')}
        {at(1)}
        {rows('live')}
        {!(hideOff && off.has('ooc')) && (
          <Row name="📝 Невидимая OOC-записка" on={!off.has('ooc')} onToggle={(on) => toggleEngine('ooc', on)} tokens={ooc} tag={!ooc.trim() && <span className="text-[11px] text-gray-500">пусто</span>}>
            {inGame ? <textarea className="input h-24 text-sm" aria-label="Текст OOC-записки" value={ooc} placeholder="Условие на ближайшие ходы: «не заканчивай вопросом»" onChange={(e) => setOoc(e.target.value)} /> : <p className="text-xs text-gray-400">Своя у каждой истории. Откройте историю, чтобы её написать.</p>}
          </Row>
        )}
      </Zone>

      <Zone id="move" title={`${n(5)}. Ваш ход`} hint="то, что вы написали">
        {null}
      </Zone>

      <Zone id="after" title={`${n(6)}. После хода`} hint="последнее, что читает модель">
        {at(0)}
        {engineRow('now', 'Состояние прямо сейчас', 'Номер хода, время, место, кто в сцене. Не даёт истории откатываться назад.')}
        {notes.filter((x) => !x.n.depth).map(noteRow)}
        {engineRow('reminders', 'Напоминания по включённым блокам', 'Одна строка на каждое важное правило: кто что знает, не писать за вас, открытый мир.')}
        {!(hideOff && off.has('banwords')) && (
          <Row name="Стоп-слова" on={!off.has('banwords')} onToggle={(on) => toggleEngine('banwords', on)} tokens={ban}>
            <textarea className="input h-28 text-sm" aria-label="Стоп-слова" value={ban} placeholder="воздух загустел, повисла тишина" onChange={(e) => patch({ banWords: e.target.value })} />
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-xs text-gray-400 flex-1">Через запятую или с новой строки.</p>
              <button className="btn-ghost !px-3 !py-1 text-xs" disabled={ban === DEFAULT_BAN_WORDS} onClick={() => patch({ banWords: DEFAULT_BAN_WORDS })}>
                Вернуть стандартный список
              </button>
            </div>
          </Row>
        )}
        {rows('plan')}
        <Row name={planOn && !planBlock ? 'План размышления и формат ответа' : 'Формат ответа'} tag={<span className="text-[11px] text-gray-500">всегда</span>}>
          <p className="text-xs text-gray-400">Без этого движок не разберёт ответ: какой формат нужен и где оставить сводку для Game Master.{!planBlock && ' План размышления включается ниже, в «Параметрах хода».'}</p>
        </Row>
      </Zone>

      <Zone id="prefill" title={`${n(7)}. Префилл`} hint="начало ответа, которое модель продолжает">
        <textarea className="input h-20 font-mono text-sm nf-prefill" aria-label="Префилл" value={cfg.prefill || ''} placeholder={isRp ? 'Пусто. Например: «Хорошо, продолжаю сцену:»' : 'Пусто. Например: {"scene":'} onChange={(e) => patch({ prefill: e.target.value || undefined })} />
        <p className="text-xs text-gray-400 mt-1 nf-prefill-route">
          {route === 'real' && 'Уйдёт настоящим префиллом. Если модель откажется (так делает Gemini), движок передаст этот же текст просьбой «начни ответ с…» и скажет об этом.'}
          {route === 'text' && 'Эта модель получает его просьбой «начни ответ с…» в конце запроса. Это слабее настоящего префилла: модель может и не послушаться.'}
          {route === 'off' && 'Для этой модели префилл выключен в «Контроле модели».'}{' '}
          <button className="underline" onClick={() => useRequestTrace.getState().show('model')}>
            Изменить для этой модели
          </button>
        </p>
        {!!cfg.prefill && planOn && !/<think/i.test(cfg.prefill) && <p className="text-xs text-amber-300 mt-1">Включён и план размышления. Чтобы работали оба, закончите префилл строкой &lt;thinking&gt;. Иначе план уйдёт чек-листом, без тегов.</p>}
        {isRp && !!cfg.prefill && (
          <label className="flex items-start gap-2 mt-2 text-sm cursor-pointer">
            <input type="checkbox" className="mt-1" checked={cfg.hidePrefill} onChange={(e) => patch({ hidePrefill: e.target.checked })} />
            <span>
              Прятать префилл в ленте
              <span className="block text-xs text-gray-400">Снимите, если он открывает разметку, например одинокую «*».</span>
            </span>
          </label>
        )}
      </Zone>
    </div>
  );
}

const NO_NOTES: AuthorNote[] = [];
