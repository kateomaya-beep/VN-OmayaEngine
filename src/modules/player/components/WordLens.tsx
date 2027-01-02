import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { usePlayerStore } from '../playerStore';
import { findEntry, lookup, sentenceAround, wordAt, type LookupQuery } from '../../../ai/langHelp';
import type { DictionaryEntry } from '../../../shared/types';
import { useDictionaryPanel } from './DictionaryPanel';

// ПЕРЕВОД ПО ТАПУ. Текст ленты не трогаем: слово находим по точке нажатия, поэтому
// прокрутка, выделение, меню и виджеты работают как раньше. Обычный тап — слово, а
// выделенную фразу переводит кнопка: на телефоне выделение делается долгим нажатием, и
// перехватывать его нельзя.

const ZONE = '[data-translate]';
const BLOCK = 'p,li,h1,h2,h3,blockquote';
// Нажатие на это — не на слово.
const BUSY = 'a,button,input,textarea,select,summary,label,[role=button],.nf-widget,img,video';

const textNodes = (root: Node) => {
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const out: Text[] = [];
  while (w.nextNode()) out.push(w.currentNode as Text);
  return out;
};

/** Отрезок текста блока как диапазон DOM (слово может быть разрезано курсивом). */
function rangeOf(block: Element, start: number, end: number): Range | null {
  const r = document.createRange();
  let at = 0;
  let open = false;
  for (const n of textNodes(block)) {
    const next = at + n.data.length;
    if (!open && start < next) {
      r.setStart(n, start - at);
      open = true;
    }
    if (open && end <= next) {
      r.setEnd(n, end - at);
      return r;
    }
    at = next;
  }
  return null;
}

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const d = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const p = d.caretPositionFromPoint?.(x, y);
  if (p) return { node: p.offsetNode, offset: p.offset };
  const r = d.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

interface Target {
  q: LookupQuery;
  rect: { left: number; top: number; bottom: number };
  range: Range;
}
const boxOf = (r: Range) => {
  const b = r.getBoundingClientRect();
  return { left: b.left, top: b.top, bottom: b.bottom };
};

function wordTarget(x: number, y: number): Target | null {
  const caret = caretAt(x, y);
  if (!caret || caret.node.nodeType !== Node.TEXT_NODE) return null;
  const block = caret.node.parentElement?.closest(BLOCK);
  if (!block?.closest(ZONE)) return null;
  const before = document.createRange();
  before.setStart(block, 0);
  before.setEnd(caret.node, caret.offset);
  const text = textNodes(block).map((n) => n.data).join('');
  const hit = wordAt(text, before.toString().length);
  const range = hit && rangeOf(block, hit.start, hit.end);
  // Браузер отдаёт ближайшее место в тексте и для тапа мимо него: в пустоту не реагируем.
  if (!range || ![...range.getClientRects()].some((r) => x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4)) return null;
  return { q: { kind: 'word', text: hit.word, sentence: sentenceAround(text, hit.start, hit.end), context: text.slice(0, 900) }, rect: boxOf(range), range };
}

function selectionTarget(): Target | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0).cloneRange();
  const common = range.commonAncestorContainer;
  const zone = (common instanceof Element ? common : common.parentElement)?.closest(ZONE);
  const text = sel.toString().replace(/\s+/g, ' ').trim();
  if (!zone || text.length > 700 || !/[A-Za-z]/.test(text)) return null;
  const from = (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)?.closest(BLOCK);
  const around = from ? textNodes(from).map((n) => n.data).join('') : text;
  let start = 0;
  if (from) {
    const before = document.createRange();
    before.setStart(from, 0);
    before.setEnd(range.startContainer, range.startOffset);
    start = before.toString().length;
  }
  const single = wordAt(text, 0);
  return {
    q: {
      kind: single && single.end === text.length ? 'word' : 'phrase',
      text,
      sentence: sentenceAround(around, start, Math.min(around.length, start + text.length)),
      context: around.slice(0, 900),
    },
    rect: boxOf(range),
    range,
  };
}

// Подсветка без правки разметки; где браузер её не умеет, просто без подсветки.
function mark(range: Range | null) {
  const css = (window as any).CSS?.highlights;
  const H = (window as any).Highlight;
  if (!css || !H) return;
  if (range) css.set('nf-word', new H(range));
  else css.delete('nf-word');
}

export function WordLens({ feed }: { feed: RefObject<HTMLDivElement> }) {
  const [picked, setPicked] = useState<Target | null>(null);
  const [phrase, setPhrase] = useState<Target | null>(null);
  const [entry, setEntry] = useState<DictionaryEntry | null>(null);
  const [error, setError] = useState('');
  const card = useRef<HTMLDivElement>(null);
  const isOpen = useRef(false);
  isOpen.current = !!picked;
  const turn = useRef(0);

  const close = () => {
    turn.current++;
    setPicked(null);
    mark(null);
  };
  const open = async (t: Target) => {
    const id = ++turn.current;
    setPhrase(null);
    setPicked(t);
    setError('');
    mark(t.range);
    const st = usePlayerStore.getState();
    const known = findEntry(st.project?.dictionary, t.q);
    setEntry(known ?? null);
    if (known) return;
    const story = st.project?.id;
    try {
      const e = await lookup(t.q);
      // Сохраняем, даже если окошко уже закрыли: запрос потрачен.
      const now = usePlayerStore.getState();
      if (now.project?.id === story && !findEntry(now.project?.dictionary, t.q))
        void now.patchProject((p) => void (p.dictionary = [...(p.dictionary ?? []), e]));
      if (turn.current === id) setEntry(e);
    } catch (err) {
      if (turn.current === id) setError((err as Error).message);
    }
  };
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const el = feed.current;
    if (!el) return;
    let skip = false;
    const onDown = (e: PointerEvent) => {
      if (card.current?.contains(e.target as Node)) return;
      const sel = window.getSelection();
      // Этот тап снимает выделение или закрывает меню — слово под ним ни при чём.
      skip = (!!sel && !sel.isCollapsed) || !!document.querySelector('[data-menu-open]');
      if (isOpen.current) close();
    };
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element;
      if (skip || e.button !== 0 || e.defaultPrevented || !t.closest?.(ZONE) || t.closest(BUSY)) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const hit = wordTarget(e.clientX, e.clientY);
      if (hit) void openRef.current(hit);
    };
    const onSelect = () => setPhrase(isOpen.current ? null : selectionTarget());
    const onScroll = () => isOpen.current && close();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && isOpen.current && close();
    document.addEventListener('pointerdown', onDown, true);
    // На самой ленте, а не на документе: иначе iOS не шлёт click с обычного текста.
    el.addEventListener('click', onClick);
    el.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('selectionchange', onSelect);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      el.removeEventListener('click', onClick);
      el.removeEventListener('scroll', onScroll);
      document.removeEventListener('selectionchange', onSelect);
      document.removeEventListener('keydown', onKey);
      mark(null);
    };
  }, [feed]);

  // Ставим под словом, а если не влезает — над ним. Размер известен только после вёрстки.
  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !picked) return;
    const { rect } = picked;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const below = rect.bottom + 8;
    const top = below + h <= window.innerHeight - 8 ? below : rect.top - h - 8;
    el.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - w - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(top, window.innerHeight - h - 8))}px`;
  }, [picked, entry, error]);

  return (
    <>
      {phrase && !picked && (
        <div className="absolute inset-x-0 bottom-2 z-20 flex justify-center pointer-events-none">
          <button
            className="pointer-events-auto rounded-full px-4 py-2 text-sm font-medium text-[#1c1526] bg-[var(--pl-accent)] shadow-[0_6px_24px_rgba(0,0,0,0.5)] nf-translate-phrase"
            // Иначе нажатие сначала сняло бы выделение вместе с этой кнопкой.
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              void open(phrase);
              window.getSelection()?.removeAllRanges();
            }}
          >
            Перевести выделенное
          </button>
        </div>
      )}
      {picked && (
        <div
          ref={card}
          role="dialog"
          aria-label="Перевод"
          className="fixed z-40 w-[min(340px,calc(100vw-16px))] max-h-[60vh] overflow-y-auto rounded-2xl p-3.5 text-sm text-gray-100 bg-[#17121f] border border-[rgba(180,150,255,0.35)] shadow-[0_16px_40px_rgba(0,0,0,0.6)] nf-word-card"
        >
          <div className="flex items-start gap-2">
            <div className="flex-1 min-w-0">
              <span className={`font-semibold break-words ${picked.q.kind === 'word' ? 'text-base' : ''}`}>{picked.q.text}</span>
              {entry?.ipa && <span className="ml-2 text-gray-400">{entry.ipa}</span>}
              {entry?.base && <span className="block text-xs text-gray-400">от {entry.base}</span>}
            </div>
            <button className="shrink-0 -mt-1 -mr-1 w-8 h-8 rounded-lg text-gray-400 hover:bg-white/10" aria-label="Закрыть" onClick={close}>
              ✕
            </button>
          </div>
          {error ? (
            <div className="mt-2">
              <p className="text-red-300 text-xs whitespace-pre-line">{error}</p>
              <button className="btn-ghost !py-1 !px-3 text-xs mt-2" onClick={() => void open(picked)}>
                Ещё раз
              </button>
            </div>
          ) : entry ? (
            <>
              <p className="mt-1.5 text-[15px] leading-snug">{entry.translation}</p>
              {entry.note && <p className="mt-1.5 text-xs text-gray-300">{entry.note}</p>}
              <button
                className="mt-2 text-xs text-[color:var(--pl-accent-bright)] underline"
                onClick={() => {
                  close();
                  useDictionaryPanel.setState({ open: true });
                }}
              >
                В словарике
              </button>
            </>
          ) : (
            <p className="mt-1.5 text-gray-400">перевожу…</p>
          )}
        </div>
      )}
    </>
  );
}
