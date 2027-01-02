import { useEffect, useMemo, useState } from 'react';
import { create } from 'zustand';
import { Modal } from '../../../shared/ui';
import { usePlayerStore } from '../playerStore';
import { getProject, listProjects, saveProject } from '../../../storage/db';
import { dropKept, keptWords, mergeWords, type StoredWord } from '../../../storage/dictionary';

export const useDictionaryPanel = create<{ open: boolean }>(() => ({ open: false }));

/** Словарик: слова этой истории или всех сразу. */
export function DictionaryPanel() {
  const open = useDictionaryPanel((s) => s.open);
  const project = usePlayerStore((s) => s.project);
  const [all, setAll] = useState(false);
  const [others, setOthers] = useState<StoredWord[]>([]);
  const [find, setFind] = useState('');
  const close = () => useDictionaryPanel.setState({ open: false });

  useEffect(() => {
    if (!open || !all) return;
    let alive = true;
    void listProjects().then((list) => {
      if (!alive) return;
      const rest = list.filter((p) => p.id !== project?.id).map((p) => (p.dictionary ?? []).map((e) => ({ ...e, story: p.meta.title })));
      setOthers(mergeWords(...rest, keptWords()));
    });
    return () => {
      alive = false;
    };
  }, [open, all, project?.id]);

  const words = useMemo(() => {
    const own = (project?.dictionary ?? []).map((e) => ({ ...e, story: project!.meta.title }));
    const q = find.trim().toLowerCase();
    return mergeWords(own, all ? others : []).filter((e) => !q || [e.text, e.base, e.translation, e.sentence].some((x) => x?.toLowerCase().includes(q)));
  }, [project, others, all, find]);

  const remove = async (e: StoredWord) => {
    await usePlayerStore.getState().patchProject((p) => void (p.dictionary = p.dictionary?.filter((x) => x.id !== e.id)));
    if (!others.some((x) => x.id === e.id)) return;
    dropKept(e.id);
    for (const p of await listProjects()) {
      if (p.id === project?.id || !p.dictionary?.some((x) => x.id === e.id)) continue;
      const fresh = await getProject(p.id);
      if (fresh) await saveProject({ ...fresh, dictionary: fresh.dictionary?.filter((x) => x.id !== e.id) });
    }
    setOthers((list) => list.filter((x) => x.id !== e.id));
  };

  return (
    <Modal open={open} onClose={close} title="Словарик" wide>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        {[false, true].map((v) => (
          <button key={String(v)} className={`chip !px-3 !py-1.5 text-xs ${all === v ? 'bg-accent2 text-white' : ''}`} aria-pressed={all === v} onClick={() => setAll(v)}>
            {v ? 'Все истории' : 'Эта история'}
          </button>
        ))}
        <input className="input !py-1.5 text-sm flex-1 min-w-[140px]" placeholder="Найти слово или перевод" value={find} onChange={(e) => setFind(e.target.value)} />
        <span className="text-xs text-gray-400 tabular-nums">{words.length}</span>
      </div>
      {!words.length && (
        <p className="text-sm text-gray-400 py-8 text-center">
          {find ? 'Ничего не нашлось.' : 'Пока пусто. Нажмите на слово в тексте рассказчика, и оно появится здесь.'}
        </p>
      )}
      <ul className="nf-dictionary">
        {words.map((e) => (
          <li key={e.id} className="flex items-start gap-2 py-2.5 border-b border-white/10 last:border-0">
            <div className="flex-1 min-w-0 text-sm">
              <p className="m-0 break-words">
                <b>{e.text}</b>
                {e.ipa && <span className="text-gray-400"> {e.ipa}</span>}
                {e.base && <span className="text-gray-400"> (от {e.base})</span>}
                <span className="block">{e.translation}</span>
              </p>
              {e.note && <p className="m-0 mt-0.5 text-xs text-gray-300">{e.note}</p>}
              {e.sentence && e.sentence !== e.text && <p className="m-0 mt-1 text-xs text-gray-400 italic break-words">{e.sentence}</p>}
              {all && e.story && <p className="m-0 mt-0.5 text-[11px] text-gray-500">{e.story}</p>}
            </div>
            <button className="shrink-0 w-8 h-8 rounded-lg text-gray-500 hover:bg-white/10 hover:text-red-300" aria-label={`Убрать «${e.text}»`} title="Убрать из словарика" onClick={() => void remove(e)}>
              ✕
            </button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
