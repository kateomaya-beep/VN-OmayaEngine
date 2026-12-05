import { useEffect, useState } from 'react';
import type { Project, RuntimeState } from '../../../shared/types';
import { estimateContextBreakdown } from '../../../ai/promptBuilder';
import { getPresetSettings } from '../../../ai/presetSettings';
import { isCalibrated, lastTurnUsage } from '../../../ai/tokenCalibration';
import { activeTokenizer, TOKENIZER_LABEL } from '../../../ai/tokenCount';
import { liveHistoryAllowance, liveHistoryTokens } from '../../../ai/memoryEngine';
import { effectiveContextBudget } from '../../../ai/gatewayLimit';
import { lastPrefixReport } from '../../../ai/cacheProbe';
import { clearSpend, recentSpend, spendToday } from '../../../ai/spendLog';
import { streamUsageDropped } from '../../../ai/providers';
import { getConnection } from '../../../ai/connection';
import { FoldNowButton } from '../../shared/FoldNow';

// Кэш провайдера: сколько прошлого хода прочитано из кэша и почему не больше.
// Кэш берёт только НАЧАЛО запроса, совпавшее с прошлым до байта: всё, что
// меняется от хода к ходу, обрывает его для всего, что стоит ниже.
function CacheLine({ real }: { real: ReturnType<typeof lastTurnUsage> }) {
  const p = lastPrefixReport();
  if (!real && !p) return null;
  const pct = p && p.totalChars ? Math.round((p.sharedChars / p.totalChars) * 100) : null;
  const cachedPct = real?.cachedTokens && real.promptTokens ? Math.round((real.cachedTokens / real.promptTokens) * 100) : null;
  return (
    <div className="nf-cache-line rounded-lg bg-white/[0.04] px-2 py-1.5 space-y-0.5">
      <div>
        Кэш:{' '}
        {cachedPct !== null ? (
          <b className="text-emerald-300">{cachedPct}% прошлого хода прочитано из кэша</b>
        ) : real ? (
          <span>шлюз не сообщил о кэше — либо кэш не сработал, либо модель его не отдаёт</span>
        ) : (
          <span>—</span>
        )}
      </div>
      {pct !== null && (
        <div>
          Начало запроса совпало с прошлым ходом на <b className="text-gray-200">{pct}%</b>
          {pct >= 95 ? ' — кэшу есть где развернуться.' : ''}
        </div>
      )}
      {p?.where && (
        <div className={p.tail ? 'text-gray-500' : 'text-amber-300/90'}>
          Расходится: {p.where}. Было «{p.before}…», стало «{p.after}…».{' '}
          {p.tail
            ? 'Это хвост истории: служебные вставки прошлого хода в нём уже не нужны — так и должно быть.'
            : 'Всё ниже этого места из кэша не берётся.'}
        </div>
      )}
    </div>
  );
}

const k = (n: number) => (n >= 10000 ? `${Math.round(n / 1000)}к` : n >= 1000 ? `${(n / 1000).toFixed(1)}к` : String(n));

// Расход за сегодня по назначению запросов. Ход — это не один запрос: рядом идут
// свёртка памяти, Game Master, добор сводки, студия; цифра шлюза — их сумма.
function SpendToday() {
  const [, bump] = useState(0);
  const { groups, total } = spendToday();
  const conn = getConnection();
  const blind = streamUsageDropped(conn.baseUrl, conn.model);
  if (!total.n) return <div className="nf-spend text-gray-500">Расход за сегодня появится после первых запросов.</div>;
  const avg = total.n - total.unknown > 0 ? Math.round((total.prompt + total.output) / (total.n - total.unknown)) : 0;
  const sentAvg = total.sent ? Math.round(total.sent / total.n) : 0;
  return (
    <div className="nf-spend rounded-lg bg-white/[0.04] px-2 py-1.5 space-y-1">
      <div className="flex justify-between gap-2">
        <b className="text-gray-200">Расход сегодня</b>
        <button className="text-gray-500 hover:text-gray-300" onClick={() => (clearSpend(), bump((x) => x + 1))}>
          сбросить
        </button>
      </div>
      {groups.map((g) => (
        <div key={g.purpose} className="nf-spend-row">
          <div className="flex justify-between gap-2">
            <span className="truncate text-gray-300">{g.purpose}</span>
            <span className="shrink-0">{g.n} зап.</span>
          </div>
          {g.sent > 0 && (
            <div className="text-gray-400">
              отправили {g.sentExact ? '' : '≈'}
              {k(Math.round(g.sent / g.n))} в среднем, самый большой {k(g.sentMax)}
            </div>
          )}
          <div className="text-gray-500">
            {g.n === g.unknown
              ? 'шлюз: счёт не прислал'
              : `шлюз: вход ${k(g.prompt)}${g.cached ? ` (из кэша ${Math.round((g.cached / Math.max(1, g.prompt)) * 100)}%)` : ''} · выход ${k(g.output)}${g.reasoning ? ` · размышление ${k(g.reasoning)}` : ''}`}
          </div>
        </div>
      ))}
      <div className="pt-1 border-t border-white/10">
        Всего: <b className="text-gray-200">{total.n}</b> запр.
        {sentAvg ? `, отправили в среднем ${k(sentAvg)}` : ''}
        {total.n > total.unknown
          ? `; по счёту шлюза вход ${k(total.prompt)}${total.cached ? ` (из кэша ${k(total.cached)})` : ''}, выход ${k(total.output)}${avg ? `, в среднем ${k(avg)} на запрос` : ''}`
          : ''}
        .
      </div>
      {total.unknown > 0 && (
        <div className="text-amber-300/90">
          У {total.unknown} запр. шлюз не прислал счёт токенов — их в сумме нет.
          {blind ? ' Для этой модели мы перестали просить счёт в потоке (шлюз рвал слова), поэтому ходы не считаются.' : ''}
        </div>
      )}
      <details className="nf-spend-recent">
        <summary className="cursor-pointer text-gray-300">Последние запросы</summary>
        <div className="mt-1 space-y-0.5">
          {recentSpend(12).map((e, i) => (
            <div key={i} className="flex justify-between gap-2">
              <span className="truncate">
                {new Date(e.at).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })} {e.purpose}
                {e.images ? ` · ${e.images} карт.` : ''}
              </span>
              <span className="shrink-0 text-gray-400">
                {e.sent !== undefined ? `${e.sentExact ? '' : '≈'}${k(e.sent)}` : '—'}
                {e.prompt ? ` / шлюз ${k(e.prompt)}` : ''}
              </span>
            </div>
          ))}
        </div>
      </details>
      <div className="text-gray-500">
        «Отправили» — наш счёт ровно того текста, что ушёл в шлюз; «шлюз» — его собственный счёт. Здесь сырые токены. Панель шлюза может считать «с учётом множителей моделей» — тогда её цифра больше во столько
        раз, каков множитель модели.
      </div>
    </div>
  );
}

// Живой счётчик токенов/контекста (см. CR v2 §J) — пересчитывается после каждого
// хода (не на каждый рендер), чтобы не грузить лишний раз. По нажатию — состав
// запроса: что сколько занимает, и сколько насчитал провайдер на прошлом ходу.
export function TokenCounter({ project, state }: { project: Project; state: RuntimeState }) {
  const [data, setData] = useState<{ total: number; parts: { label: string; tokens: number }[]; exact: boolean; factor: number } | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    estimateContextBreakdown(project, state, '').then((d) => {
      if (alive) setData(d);
    });
    return () => {
      alive = false;
    };
  }, [state.turnCount, state.history.length]);

  if (!data) return null;
  const budget = getPresetSettings().contextBudget;
  // Шлюз считает своим токенайзером — показываем запрос в ЕГО единицах: именно с
  // ними сравнивается бюджет и именно по ним шлюз решает, принять ли запрос.
  const shown = Math.round(data.total * data.factor);
  // До свёртки: сколько ещё может вырасти живая история, пока не сработает свёртка
  // по объёму (тот же расчёт, что в maybeCompress), — в единицах шлюза.
  const allowance = liveHistoryAllowance(effectiveContextBudget(budget));
  const live = liveHistoryTokens(project, state);
  const left = Math.round((allowance - live) * data.factor);
  const exchanges = Math.max(1, Math.floor(state.history.length / 2));
  // Сразу после свёртки в истории один-два обмена — по ним средний ход не оценить.
  // Нижняя граница — длина хода из пресета (~2,5 токена на русское слово).
  const ps0 = getPresetSettings();
  const perTurn = Math.max(live / exchanges, (ps0.turnLength?.min ?? 300) * 2.5);
  const turnsLeft = perTurn > 0 ? Math.floor((allowance - live) / perTurn) : null;
  const gw = data.factor > 1.01;
  const over = shown > budget;
  const real = lastTurnUsage();
  const max = Math.max(1, ...data.parts.map((p) => p.tokens));

  return (
    <div className="relative">
      <button
        className={`nf-tok-counter bg-black/60 backdrop-blur rounded-lg px-2.5 py-1 text-[11px] ${over ? 'text-amber-400' : 'text-gray-400'}`}
        title="Размер запроса к ИИ — нажмите, чтобы увидеть состав"
        onClick={() => setOpen((v) => !v)}
      >
        {data.exact && !gw ? '' : '≈'}
        {shown.toLocaleString('ru')} / {budget.toLocaleString('ru')} ток. {open ? '▴' : '▾'}
      </button>
      {open && (
        <div className="nf-tok-breakdown absolute right-0 z-20 mt-1 w-72 max-w-[85vw] rounded-xl border border-white/10 bg-panel p-3 shadow-xl text-[11px] text-gray-300">
          <div className="nf-fold-left mb-2.5 rounded-lg bg-white/[0.04] px-2.5 py-1.5">
            {left > 0 ? (
              <>
                До свёртки памяти: <b className="text-gray-100">≈{left.toLocaleString('ru')}</b> ток.
                {turnsLeft !== null && turnsLeft > 0 ? ` (примерно ${turnsLeft} ход.)` : ''}
              </>
            ) : (
              <>Свёртка памяти — сразу после следующего ответа.</>
            )}
            <div className="text-gray-500">
              После неё дословно останутся последние {Math.max(1, getPresetSettings().liveWindow) * 2} сообщ.
            </div>
            <div className="mt-1.5">
              <FoldNowButton compact />
            </div>
          </div>
          <div className="font-semibold text-xs mb-2">Из чего состоит запрос</div>
          <div className="space-y-1.5">
            {data.parts.map((p) => (
              <div key={p.label}>
                <div className="flex justify-between gap-2">
                  <span className="truncate">{p.label}</span>
                  <span className="text-gray-400 shrink-0">{p.tokens.toLocaleString('ru')}</span>
                </div>
                <div className="h-1 rounded bg-white/5 overflow-hidden">
                  <div className="h-full bg-accent2/70" style={{ width: `${Math.round((p.tokens / max) * 100)}%` }} />
                </div>
              </div>
            ))}
          </div>
          <div className="mt-2.5 pt-2 border-t border-white/10 text-gray-400 space-y-1">
            {real ? (
              <div>
                Прошлый ход по счёту провайдера: <b className="text-gray-200">{real.promptTokens.toLocaleString('ru')}</b> ток.
                {real.cachedTokens ? ` (из кэша ${real.cachedTokens.toLocaleString('ru')})` : ''}
                {real.estimate ? ` · прикидка была ${real.estimate.toLocaleString('ru')}` : ''}
              </div>
            ) : (
              <div>Счёт провайдера появится после хода (если шлюз его отдаёт).</div>
            )}
            <CacheLine real={real} />
            <SpendToday />
            {gw && (
              <div className="text-amber-300/90">
                Ваш шлюз считает токены по-своему — в {data.factor.toFixed(2)} раза больше словаря модели (узнали
                из его отказа). Число вверху — по счёту шлюза, потолок держится по нему.
              </div>
            )}
            <div>
              {data.exact
                ? `Посчитано точно — ${TOKENIZER_LABEL[activeTokenizer() ?? 'gemma3']}, как у провайдера. Бюджет держится по этому счёту.`
                : isCalibrated()
                  ? 'У этой модели словарь не опубликован — счёт приблизительный (≈), подстроен под счёт провайдера.'
                  : 'У этой модели словарь не опубликован — счёт приблизительный (≈); после первого хода подстроится под счёт провайдера.'}
            </div>
            <div>
              Бюджет — цель, а не только потолок: живая история растёт до него, потом сворачивается в память. Меньше бюджет —
              дешевле ход.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
