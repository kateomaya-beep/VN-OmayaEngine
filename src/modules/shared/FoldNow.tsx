import { useState } from 'react';
import type { Project } from '../../shared/types';
import { usePlayerStore, type FoldOutcome } from '../player/playerStore';
import { getConnection } from '../../ai/connection';
import { peekSummaryConnection } from '../../ai/sideConnections';
import { useSideConnections } from '../../ai/sideConnections';
import { useConnPanel } from './connPanelStore';
import { pushToast, updateToast } from '../../shared/toast';

// СВЁРТКА ПАМЯТИ ВРУЧНУЮ. Свёртка (она же саммари) обычно идёт сама, в фоне после
// хода. Раньше запустить её было нельзя, а после неудачи она ещё и выжидала пару
// ходов — история тем временем переставала влезать в запрос. Кнопка сворачивает
// сразу и говорит прямо, чем кончилось.

/** Через что идёт свёртка: отдельный API для саммари или основное подключение. */
export function foldRoute(project: Project): { via: string; model: string; legacyModel?: string } {
  const own = peekSummaryConnection(project);
  const conn = own || getConnection();
  const legacy = project.aiConfig.summarizerModel?.trim() || undefined;
  let host = conn.baseUrl;
  try {
    host = new URL(conn.baseUrl).host;
  } catch {
    /* как есть */
  }
  return {
    via: own ? `отдельный API для саммари (${host})` : `основное подключение (${host})`,
    model: legacy || conn.model || '(модель не выбрана)',
    legacyModel: legacy,
  };
}

export function foldOutcomeText(r: FoldOutcome): { kind: 'success' | 'info' | 'error'; text: string } {
  if (r.status === 'folded') return { kind: 'success', text: `Память свёрнута: ${r.count} сообщ. ушли в главу и снапшот.` };
  if (r.status === 'busy') return { kind: 'info', text: 'Свёртка уже идёт — дождитесь её.' };
  if (r.status === 'failed')
    return { kind: 'error', text: 'Свёртка не удалась — текст ошибки в уведомлении выше и в Журнале. История цела.' };
  return { kind: 'info', text: 'Сворачивать пока нечего: живая история короткая — всё и так идёт в запрос дословно.' };
}

export function FoldNowButton({ compact }: { compact?: boolean }) {
  const fold = usePlayerStore((s) => s.foldMemoryNow);
  const has = usePlayerStore((s) => !!s.state);
  const [busy, setBusy] = useState(false);
  if (!has) return null;
  return (
    <button
      className={`btn-ghost nf-fold-now ${compact ? '!px-2 !py-0.5 text-[11px]' : '!px-3 !py-1 text-xs'}`}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const id = pushToast('info', 'Сворачиваю память…');
        try {
          const r = foldOutcomeText(await fold());
          updateToast(id, r.kind, r.text);
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? 'Сворачиваю…' : '🗜 Свернуть память сейчас'}
    </button>
  );
}

/** Блок в Game Master → Саммари: чем идёт свёртка и кнопка. */
export function FoldRouteBox({ project, onPatch, inConnPanel }: { project: Project; onPatch?: (m: (p: Project) => void) => void; inConnPanel?: boolean }) {
  useSideConnections((s) => s.summary); // перерисовка при смене подключения саммари
  const r = foldRoute(project);
  return (
    <div className="nf-fold-route rounded-lg border border-white/10 p-3 space-y-2 text-xs">
      <div>
        Свёртка памяти — это и есть саммари: одна и та же операция. Идёт через <b>{r.via}</b>, модель{' '}
        <b className="text-gray-100">{r.model}</b>.{' '}
        {inConnPanel ? (
          'Поменять — ниже, в этом разделе.'
        ) : (
          <button className="underline nf-goto-conn" onClick={() => useConnPanel.getState().show('summary')}>
            Настроить в розетке
          </button>
        )}
      </div>
      {r.legacyModel && (
        <div className="text-amber-300">
          В проекте записана своя модель саммарайзера «{r.legacyModel}» (из старой версии или импорта) — она перебивает модель
          подключения и для свёртки, и для студии картинок.{' '}
          {onPatch && (
            <button
              className="underline"
              onClick={() => onPatch((p) => (p.aiConfig.summarizerModel = undefined))}
            >
              Сбросить
            </button>
          )}
        </div>
      )}
      <FoldNowButton />
      <p className="text-[11px] text-gray-500">
        Сворачивает старую часть живой истории в главу прямо сейчас, не дожидаясь следующего хода, — даже если прошлая
        свёртка не удалась. Последние сообщения остаются дословно.
      </p>
    </div>
  );
}
