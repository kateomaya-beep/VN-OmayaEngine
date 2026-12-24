import { useEffect, useState } from 'react';
import { Modal } from '../../shared/ui';
import { TokenBadge } from '../../shared/TokenBadge';
import { useConnection } from '../../ai/connection';
import { useModelControl, type ModelRules } from '../../ai/modelControl';
import { connTarget, forgetLearnedModelQuirks, learnedAbout } from '../../ai/providers';
import { useRequestTrace, type EngineNote, type TraceSegment, type TraceZone } from '../../ai/requestTrace';
import { usePresetSettings } from '../../ai/presetSettings';
import { previewTurn } from '../../ai/gameEngine';
import { usePlayerStore } from '../player/playerStore';

// «ЧТО УХОДИТ МОДЕЛИ»: порядок и глубина каждого куска запроса, настройки, с
// которыми он уходит, и всё, что движок изменил сам — с причиной и кнопкой вернуть.

const ZONES: { id: TraceZone; title: string; hint: string }[] = [
  { id: 'system', title: 'Системная часть', hint: 'начало запроса' },
  { id: 'before', title: 'Перед историей', hint: 'отдельные сообщения' },
  { id: 'history', title: 'Переписка', hint: 'и вставки внутри неё' },
  { id: 'pre-move', title: 'Прямо перед ходом', hint: 'после истории' },
  { id: 'move', title: 'Ваш ход', hint: 'глубина 0 отсчитывается отсюда' },
  { id: 'after', title: 'После хода', hint: 'модель читает последним' },
];

const PARAMS: [string, string][] = [
  ['temperature', 'Температура'],
  ['top_p', 'top_p'],
  ['frequency_penalty', 'Штраф за частоту'],
  ['presence_penalty', 'Штраф за присутствие'],
  ['reasoning_effort', 'Размышление'],
  ['max_tokens', 'Потолок ответа'],
  ['max_completion_tokens', 'Потолок ответа'],
  ['stream', 'Стриминг'],
];

type Preview = Awaited<ReturnType<typeof previewTurn>>;

export function RequestInspector() {
  const { open, tab, show, close, last } = useRequestTrace();
  if (!open) return null;
  const tabs = [
    { id: 'next' as const, label: 'Следующий ход' },
    { id: 'last' as const, label: 'Последний отправленный' },
    { id: 'model' as const, label: 'Контроль модели' },
  ];
  return (
    <Modal open onClose={close} title="Что уходит модели" wide>
      <div className="flex gap-2 mb-4 flex-wrap" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={`chip !px-3 !py-1.5 ${tab === t.id ? 'bg-accent2 text-white' : ''}`} onClick={() => show(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'next' && <NextTurn />}
      {tab === 'last' &&
        (last ? (
          <>
            <p className={`text-sm mb-3 ${last.outcome === 'error' ? 'text-red-300' : 'text-gray-300'}`}>
              «{last.model}», {new Date(last.at).toLocaleTimeString('ru')}.{' '}
              {last.outcome === 'ok' ? 'Модель ответила' : last.outcome === 'pending' ? 'Ждём ответа' : `Ошибка: ${last.error ?? ''}`}
              {last.attempts.length > 1 && `, попыток: ${last.attempts.length}`}
            </p>
            {last.attempts.some((a) => a.error) && (
              <ol className="mb-3 space-y-1 text-xs">
                {last.attempts.map((a, i) => (
                  <li key={i} className={a.error ? 'text-amber-300' : 'text-gray-400'}>
                    Попытка {i + 1}: {a.status ? `HTTP ${a.status}` : 'нет ответа'}
                    {a.error && `, ${a.error.slice(0, 200)}`}
                  </li>
                ))}
              </ol>
            )}
            {last.plan !== undefined && (
              <details className="mb-3 text-sm nf-plan-result">
                <summary className={`cursor-pointer ${last.plan ? 'text-emerald-300' : 'text-amber-300'}`}>
                  {last.plan ? 'Думалка сработала: модель написала план' : 'Думалка не сработала: модель пропустила план'}
                </summary>
                <p className="mt-2 text-xs whitespace-pre-wrap bg-black/30 rounded-lg p-2">{last.plan || 'Попробуйте включить стриминг и повторить ход. Если модель пропускает план постоянно, поставьте в «Контроле модели» план чек-листом.'}</p>
              </details>
            )}
            <RequestView segments={last.segments} notes={[...last.sentNotes, ...last.notes]} body={last.attempts[last.attempts.length - 1]?.body} />
          </>
        ) : (
          <p className="text-sm text-gray-400">В этой вкладке браузера ходов ещё не было. Сделайте ход, и здесь появится ровно то, что ушло модели.</p>
        ))}
      {tab === 'model' && <ModelControl />}
    </Modal>
  );
}

function NextTurn() {
  const project = usePlayerStore((s) => s.project);
  const state = usePlayerStore((s) => s.state);
  // Предпросмотр зависит от настроек — пересобираем при любой их правке.
  const settings = usePresetSettings((s) => s.settings);
  const connection = useConnection((s) => s.connection);
  const [move, setMove] = useState('');
  const [data, setData] = useState<Preview | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!project || !state) return;
    let alive = true;
    const t = setTimeout(() => {
      previewTurn(project, state, move || '(ваш ход)').then(
        (d) => alive && (setData(d), setError('')),
        (e) => alive && setError((e as Error).message)
      );
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [project, state, move, settings, connection]);

  if (!project || !state) return <p className="text-sm text-gray-400">Откройте историю: предпросмотр собирается из её мира, памяти и переписки.</p>;
  return (
    <>
      <input className="input mb-2" value={move} onChange={(e) => setMove(e.target.value)} placeholder="Впишите ход, чтобы увидеть, какие записи лорбука он включит" aria-label="Пробный ход" />
      <p className="text-xs text-gray-500 mb-3">Модели ничего не отправляется. Воспоминания, найденные по смыслу, случайные события и макросы со случайностью в настоящем ходе могут отличаться.</p>
      {error && <p className="text-sm text-red-300 mb-3">Не удалось собрать запрос: {error}</p>}
      {data ? <RequestView segments={data.trace.segments} notes={[...data.notes, ...data.trace.notes]} body={data.body} /> : !error && <p className="text-sm text-gray-400">Собираю…</p>}
    </>
  );
}

function RequestView({ segments, notes, body }: { segments: TraceSegment[]; notes: EngineNote[]; body?: Record<string, any> }) {
  const [copied, setCopied] = useState(false);
  const last = body?.messages?.[body.messages.length - 1];
  return (
    <div className="space-y-4">
      <section>
        <h4 className="font-semibold mb-2">Что движок изменил сам</h4>
        {notes.length === 0 ? (
          <p className="text-sm text-emerald-300">Ничего: запрос собран по вашим настройкам.</p>
        ) : (
          <ul className="space-y-2">
            {notes.map((n, i) => (
              <li key={i} className="rounded-lg bg-amber-500/10 px-3 py-2 text-sm nf-engine-note">
                <div className="text-amber-200">{n.what}</div>
                <div className="text-xs text-gray-300 mt-0.5">{n.why}</div>
                {n.fix && <div className="text-xs text-gray-400 mt-0.5">{n.fix}</div>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {body && (
        <section>
          <h4 className="font-semibold mb-2">Настройки в запросе</h4>
          <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1.5 text-sm">
            {PARAMS.filter(([k]) => k in body).map(([k, label]) => (
              <div key={k} className="flex justify-between gap-2">
                <dt className="text-gray-400">{label}</dt>
                <dd>{body[k] === true ? 'да' : String(body[k])}</dd>
              </div>
            ))}
          </dl>
          {!('temperature' in body) && <p className="text-xs text-gray-400 mt-1">Температура не отправляется.</p>}
          {!('reasoning_effort' in body) && <p className="text-xs text-gray-400 mt-1">Глубина размышления не отправляется: её выбирает сама модель.</p>}
        </section>
      )}

      <section>
        <h4 className="font-semibold mb-2">Порядок запроса, сверху вниз</h4>
        <div className="space-y-3">
          {ZONES.map((z) => {
            const items = segments.filter((s) => s.zone === z.id);
            if (!items.length) return null;
            return (
              <div key={z.id} className="nf-zone" data-zone={z.id}>
                <div className="flex items-baseline gap-2 text-sm mb-1">
                  <span className="font-medium text-gray-200">{z.title}</span>
                  <span className="text-xs text-gray-500">{z.hint}</span>
                  <TokenBadge className="ml-auto" text={items.map((s) => s.content)} />
                </div>
                {groupHistory(items).map((g, i) => (Array.isArray(g) ? <HistoryRow key={i} items={g} /> : <SegmentRow key={i} seg={g} />))}
              </div>
            );
          })}
          {last?.role === 'assistant' && (
            <div>
              <div className="text-sm font-medium text-gray-200 mb-1">Префилл: начало ответа модели</div>
              <pre className="text-xs whitespace-pre-wrap bg-black/30 rounded-lg p-2">{String(last.content)}</pre>
            </div>
          )}
        </div>
      </section>

      {body && (
        <details>
          <summary className="cursor-pointer text-sm">Запрос как есть (JSON), сообщений: {body.messages?.length ?? 0}</summary>
          <p className="text-xs text-gray-500 my-2">Соседние сообщения одной роли здесь уже склеены, если так выбрано в «Обработке промпта». Ключа API внутри нет, но есть вся ваша история.</p>
          <button
            className="btn-ghost !px-3 !py-1 text-xs mb-2"
            onClick={() => {
              void navigator.clipboard?.writeText(JSON.stringify(body, null, 2)).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? 'Скопировано' : 'Копировать'}
          </button>
          <pre className="text-[11px] whitespace-pre-wrap break-words bg-black/30 rounded-lg p-2 max-h-96 overflow-y-auto">{JSON.stringify(body, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}

// Переписку сворачиваем в одну строку, но вставки внутри неё остаются на месте.
function groupHistory(items: TraceSegment[]): (TraceSegment | TraceSegment[])[] {
  const out: (TraceSegment | TraceSegment[])[] = [];
  for (const s of items) {
    const prev = out[out.length - 1];
    if (s.label !== 'История') out.push(s);
    else if (Array.isArray(prev)) prev.push(s);
    else out.push([s]);
  }
  return out;
}

function HistoryRow({ items }: { items: TraceSegment[] }) {
  return (
    <details className="border-t border-white/5 py-1.5 text-sm">
      <summary className="cursor-pointer flex items-center gap-2">
        <span className="flex-1">Сообщений переписки: {items.length}</span>
        <TokenBadge text={items.map((s) => s.content)} />
      </summary>
      <div className="mt-2 space-y-2 max-h-80 overflow-y-auto">
        {items.map((s, i) => (
          <div key={i}>
            <div className="text-[11px] text-gray-500">{s.role === 'user' ? 'вы' : 'модель'}</div>
            <pre className="text-xs whitespace-pre-wrap font-sans">{s.content}</pre>
          </div>
        ))}
      </div>
    </details>
  );
}

function SegmentRow({ seg }: { seg: TraceSegment }) {
  return (
    <details className="border-t border-white/5 py-1.5 text-sm">
      <summary className="cursor-pointer flex items-center gap-2">
        <span className="flex-1 min-w-0 truncate">{seg.label}</span>
        {seg.depth !== undefined && <span className="text-xs text-emerald-300 whitespace-nowrap">глубина {seg.depth}</span>}
        <span className="text-xs text-gray-500">{seg.role}</span>
        <TokenBadge text={seg.content} />
      </summary>
      <pre className="mt-2 text-xs whitespace-pre-wrap break-words bg-black/30 rounded-lg p-2 max-h-80 overflow-y-auto">{seg.content}</pre>
    </details>
  );
}

function ModelControl() {
  const connection = useConnection((s) => s.connection);
  const { strict, rules, setStrict, setRule } = useModelControl();
  const [, bump] = useState(0);
  const target = connTarget(connection);
  const rule = rules[target] ?? {};
  const learned = learnedAbout(target);
  const auto = (refused: boolean, otherwise: string) => (strict ? 'отправляется как настроено' : refused ? otherwise : 'отправляется');

  const rows: { key: keyof ModelRules; label: string; now: string; options: [string, string][] }[] = [
    {
      key: 'prefill',
      label: 'Префилл',
      now: auto(learned.prefill, 'модель отказалась, уходит просьбой в конце запроса'),
      options: [['always', 'Всегда настоящий'], ['text', 'Просьбой в конце запроса'], ['never', 'Не слать']],
    },
    {
      key: 'sampling',
      label: 'Температура, top_p и штрафы',
      now: auto(learned.sampling, 'модель отказалась, не отправляются'),
      options: [['always', 'Всегда слать'], ['never', 'Не слать']],
    },
    {
      key: 'effort',
      label: 'Глубина размышления',
      now: auto(learned.effort, 'модель отказалась, не отправляется') + (!strict && learned.alwaysThinks ? '; ступень подгоняется, потому что модель думает всегда' : ''),
      options: [['always', 'Слать ровно выбранное'], ['never', 'Не слать']],
    },
    {
      key: 'plan',
      label: 'План размышления',
      now: !strict && learned.alwaysThinks ? 'блок «План размышления» в пресете пишется в тегах; общий план уходит чек-листом' : 'в тегах <thinking>',
      options: [['tags', 'В тегах <thinking>'], ['native', 'Чек-листом, без тегов']],
    },
  ];

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-300">
        Модель: <b>{connection.model || 'не выбрана'}</b>
        <span className="block text-xs text-gray-500 break-all">{connection.baseUrl}</span>
      </p>
      {connection.provider === 'anthropic' && <p className="text-xs text-amber-300">Правила ниже действуют только для OpenAI-совместимых адресов.</p>}
      <label className="flex items-start gap-2 text-sm cursor-pointer nf-strict">
        <input type="checkbox" className="mt-1" checked={strict} onChange={(e) => setStrict(e.target.checked)} />
        <span>
          Не менять мои настройки
          <span className="block text-xs text-gray-400 mt-0.5">
            Движок шлёт ровно то, что вы выбрали. Если модель откажется, вы увидите её ответ вместо тихой замены. Без галочки движок подстраивается сам и показывает каждую замену в этом окне. Чисто технические поля (имя
            потолка ответа, просьба прислать счёт токенов) он подбирает в любом случае.
          </span>
        </span>
      </label>
      <div className="space-y-3">
        {rows.map((r) => (
          <div key={r.key} className="grid sm:grid-cols-2 gap-1 sm:gap-3 items-center border-t border-white/5 pt-3">
            <div className="text-sm">
              {r.label}
              {!rule[r.key] && <span className="block text-xs text-gray-400">Сейчас: {r.now}</span>}
            </div>
            <select
              className={`input !py-1.5 nf-rule-${r.key}`}
              aria-label={r.label}
              value={rule[r.key] ?? ''}
              onChange={(e) => setRule(target, { [r.key]: e.target.value || undefined } as ModelRules)}
            >
              <option value="">{strict ? 'Как настроено' : 'Решает движок'}</option>
              {r.options.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
      <p className="text-xs text-gray-400">Правила запоминаются отдельно для каждой модели и адреса.</p>
      <div>
        <button
          className="btn-ghost !px-3 !py-1 text-xs"
          onClick={() => {
            forgetLearnedModelQuirks();
            bump((x) => x + 1);
          }}
        >
          Забыть выученное про все модели
        </button>
        <p className="text-xs text-gray-500 mt-1">Движок заново проверит, что модели принимают. Ваши правила выше останутся.</p>
      </div>
    </div>
  );
}
