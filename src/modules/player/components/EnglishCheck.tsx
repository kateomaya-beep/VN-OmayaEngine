import { useEffect, useRef, useState } from 'react';
import { checkEnglish, type CheckResult } from '../../../ai/langHelp';
import { useDictionaryPanel } from './DictionaryPanel';

/** Уже отправленное сообщение, которое попросили проверить из меню. */
export interface SentCheck {
  text: string;
  before: string;
  /** Подставить исправленное в это сообщение; false — его успели изменить. */
  apply: (fixed: string) => boolean;
}

// ПРОВЕРКА АНГЛИЙСКОГО. Сама не включается никогда: только по кнопке. Результат живёт
// здесь, на экране; в историю и рассказчику он не уходит, пока автор не подставит его сам.
export function EnglishCheck({ draft, before, onReplace, sent, onSentDone }: {
  draft: string;
  before: string;
  onReplace: (text: string) => void;
  sent: SentCheck | null;
  onSentDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<CheckResult | null>(null);
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);

  const run = async (text: string, context: string) => {
    abort.current?.abort();
    const c = (abort.current = new AbortController());
    setBusy(true);
    setRes(null);
    setError('');
    try {
      const r = await checkEnglish(text, context, c.signal);
      if (!c.signal.aborted) setRes(r);
    } catch (e) {
      if (!c.signal.aborted) setError((e as Error).message);
    } finally {
      if (abort.current === c) setBusy(false);
    }
  };
  const close = () => {
    abort.current?.abort();
    setBusy(false);
    setRes(null);
    setError('');
    onSentDone();
  };
  useEffect(() => {
    if (sent) void run(sent.text, sent.before);
  }, [sent]);
  useEffect(() => () => abort.current?.abort(), []);

  const text = draft.trim();
  const shown = busy || !!res || !!error;
  // Отправили или стёрли черновик — разбор больше не к чему.
  useEffect(() => {
    if (!text && shown && !sent) close();
  }, [text]);

  const same = !!res && res.corrected.trim() === res.source.trim();
  const stale = !!res && !sent && text !== res.source;
  return (
    <div className="relative px-3 sm:px-4 pt-2 bg-[var(--pl-bubble-bg)] border-t border-[rgba(180,150,255,0.14)] nf-english">
      <div className="max-w-4xl mx-auto">
        {shown && (
          <div className="mb-2 rounded-xl border border-[rgba(180,150,255,0.25)] bg-black/25 p-3 text-sm max-h-[40vh] overflow-y-auto nf-check-card" aria-live="polite">
            <div className="flex items-start gap-2">
              <div className="flex-1 min-w-0">
                {busy && <p className="m-0 text-gray-400">проверяю…</p>}
                {error && <p className="m-0 text-xs text-red-300 whitespace-pre-line">{error}</p>}
                {res && same && <p className="m-0 text-emerald-300">Всё верно, исправлять нечего.</p>}
                {res && !same && (
                  <>
                    <p className="m-0 whitespace-pre-wrap break-words leading-snug">{res.corrected}</p>
                    {!!res.notes.length && (
                      <ul className="m-0 mt-2 pl-4 list-disc text-xs text-gray-300 space-y-1">
                        {res.notes.map((n, i) => (
                          <li key={i}>{n}</li>
                        ))}
                      </ul>
                    )}
                    <div className="mt-2.5 flex items-center gap-2 flex-wrap">
                      <button
                        className="btn-primary !py-1 !px-3 text-xs disabled:opacity-40"
                        disabled={stale}
                        onClick={() => {
                          if (sent && !sent.apply(res.corrected)) {
                            setRes(null);
                            setError('Это сообщение уже изменилось, подставить исправление некуда.');
                            return;
                          }
                          if (!sent) onReplace(res.corrected);
                          close();
                        }}
                      >
                        Подставить
                      </button>
                      {stale && <span className="text-xs text-gray-400">Текст с тех пор изменился, проверьте ещё раз.</span>}
                    </div>
                  </>
                )}
              </div>
              <button className="shrink-0 -mt-1 -mr-1 w-8 h-8 rounded-lg text-gray-400 hover:bg-white/10" aria-label="Закрыть проверку" onClick={close}>
                ✕
              </button>
            </div>
          </div>
        )}
        <div className="flex items-center justify-between gap-2 text-xs">
          <button className="rounded-full px-3 py-1.5 text-gray-300 hover:bg-white/10" onClick={() => useDictionaryPanel.setState({ open: true })}>
            📖 Словарик
          </button>
          <button
            className="rounded-full px-3 py-1.5 border border-[rgba(180,150,255,0.35)] text-gray-100 hover:bg-white/10 disabled:opacity-40 nf-check"
            disabled={!text || busy}
            onClick={() => {
              onSentDone();
              void run(text, before);
            }}
          >
            ✓ Проверить
          </button>
        </div>
      </div>
    </div>
  );
}
