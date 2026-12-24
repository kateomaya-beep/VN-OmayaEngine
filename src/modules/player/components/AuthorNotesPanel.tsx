import { useState } from 'react';
import { Modal } from '../../../shared/ui';
import { useLang } from '../../../shared/i18n';
import { uid } from '../../../shared/utils';
import { usePlayerStore } from '../playerStore';
import { useGlobalNotes } from '../../../shared/globalNotes';
import { usePresetSettings } from '../../../ai/presetSettings';
import type { AuthorNote } from '../../../shared/types';
import { TokenBadge } from '../../../shared/TokenBadge';

// Менеджер авторских заметок для ИИ. Записи создаются/правятся/удаляются/копируются.
// Настройки случайных событий переехали в панель «Расширения» → «События».
export function AuthorNotesPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const lang = useLang((s) => s.lang);
  const L = (ru: string, en: string) => (lang === 'en' ? en : ru);
  const [tab, setTab] = useState<'project' | 'global'>('project');
  const ooc = usePlayerStore((s) => s.state?.oocNote ?? '');
  const setOoc = usePlayerStore((s) => s.setOocNote);
  // Отметка «сохранено». Записка пишется в сейв сразу, кнопка «Сохранить» ей не
  // нужна — но видеть, что правка ПРИНЯТА, нужно: она невидима в ленте, и раньше
  // её действительно откатывало ходом (см. carryPlayerEdits), так что доверие к
  // молчаливому сохранению подорвано по делу.
  const [oocSaved, setOocSaved] = useState(false);
  // Проектные заметки живут в сейве, универсальные — в localStorage (все истории).
  const projectNotes = usePlayerStore((s) => s.state?.authorNotes ?? []);
  const setProjectNotes = usePlayerStore((s) => s.setAuthorNotes);
  const globalNotes = useGlobalNotes((s) => s.notes);
  const setGlobalNotes = useGlobalNotes((s) => s.setNotes);
  const notes = tab === 'project' ? projectNotes : globalNotes;
  const setNotes = tab === 'project' ? setProjectNotes : setGlobalNotes;
  const engineOff = usePresetSettings((s) => s.settings.engineOff) ?? [];
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);
  if (!open) return null;

  const isEditing = (id: string) => id in drafts;
  const startEdit = (n: AuthorNote) => setDrafts((d) => ({ ...d, [n.id]: n.text }));
  const cancelEdit = (id: string) =>
    setDrafts((d) => {
      const { [id]: _, ...rest } = d;
      return rest;
    });
  const confirm = (id: string) => {
    const text = drafts[id] ?? '';
    setNotes(notes.map((n) => (n.id === id ? { ...n, text } : n)));
    cancelEdit(id);
  };
  const remove = (id: string) => {
    setNotes(notes.filter((n) => n.id !== id));
    cancelEdit(id);
  };
  const create = () => {
    const n: AuthorNote = { id: uid('note'), text: '' };
    setNotes([...notes, n]);
    setDrafts((d) => ({ ...d, [n.id]: '' }));
  };
  const copy = (n: AuthorNote) => {
    navigator.clipboard?.writeText(n.text).catch(() => {});
    setCopied(n.id);
    setTimeout(() => setCopied((c) => (c === n.id ? null : c)), 1200);
  };

  return (
    <Modal open={open} onClose={onClose} title={L('Авторские заметки для ИИ', "AI author's notes")}>
      {engineOff.some((k) => k === 'ooc' || k === 'notes') && (
        <p className="text-xs text-amber-300 mb-3">
          {L('Сейчас не отправляются: ', 'Not being sent: ')}
          {[engineOff.includes('ooc') && L('OOC-записка', 'OOC note'), engineOff.includes('notes') && L('авторские заметки', "author's notes")].filter(Boolean).join(', ')}
          {L('. Включаются галочкой в пресете.', '. Turn them on in the preset.')}
        </p>
      )}
      {/* НЕВИДИМАЯ OOC-ЗАПИСКА — первым делом, а не в конце списка: из всего, что
          есть в этой панели, она действует строже всего, и искать её под списком
          заметок было бы странно. */}
      <div className="mb-4 rounded-xl border border-emerald-400/25 bg-emerald-500/[0.06] p-3">
        <div className="flex items-baseline justify-between gap-2">
          <label className="label !text-emerald-300">
            {L('Невидимая OOC-записка', 'Invisible OOC note')}
          </label>
          <TokenBadge text={ooc} />
        </div>
        <p className="text-[11px] text-gray-400 mb-2">
          {L(
            'Уходит в запрос ровно перед вашим ходом — последним, что модель читает перед тем, как писать. В ленте не показывается и в переписку не попадает. Сюда пишут условия, а не события: «прямая речь строго в кавычках», «не заканчивай ход вопросом», «сегодня он простужен».',
            'Goes into the request right before your move — the last thing the model reads before writing. Never shown in the feed, never added to the chat. For conditions, not events: "speech strictly in quotes", "do not end the turn with a question".'
          )}
        </p>
        <textarea
          className="input h-24 text-sm"
          value={ooc}
          placeholder={L(
            'Прямая речь — только в «кавычках». Не заканчивай ход вопросом к игроку.',
            'Speech only in quotes. Do not end the turn with a question to the player.'
          )}
          onChange={(e) => {
            setOoc(e.target.value);
            setOocSaved(true);
            window.setTimeout(() => setOocSaved(false), 1500);
          }}
        />
        <div className="h-4 mt-1 text-[11px] text-emerald-300/90">
          {oocSaved ? L('✓ сохранено — уйдёт со следующим ходом', '✓ saved — applies from the next turn') : ''}
        </div>
        <p className="text-[11px] text-gray-500 mt-1.5">
          {L(
            'Чем короче, тем строже исполняется: это не место для описаний мира — для них есть лор и заметки ниже, у которых можно выбрать место.',
            'The shorter, the better obeyed: not a place for world description — that is what the lore and the notes below are for (their place is adjustable).'
          )}
        </p>
      </div>

      <div className="flex gap-1.5 mb-3 p-1 rounded-xl bg-black/30 border border-white/10">
        <button
          onClick={() => setTab('project')}
          className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${
            tab === 'project' ? 'bg-[var(--pl-accent,#8b5cf6)] text-white' : 'text-gray-300 hover:bg-white/5'
          }`}
        >
          📗 {L('Этот проект', 'This project')} ({projectNotes.length})
        </button>
        <button
          onClick={() => setTab('global')}
          className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${
            tab === 'global' ? 'bg-[var(--pl-accent,#8b5cf6)] text-white' : 'text-gray-300 hover:bg-white/5'
          }`}
        >
          🌍 {L('Все проекты', 'All projects')} ({globalNotes.length})
        </button>
      </div>
      <p className="text-xs text-gray-500 mb-3">
        {tab === 'project'
          ? L(
              'Заметки этой истории — живут в её сейве. Каждая уходит в каждый ход, пока не удалите; место выбирается у самой записи. Подтверждённую запись нельзя случайно изменить: жмите «Редактировать».',
              "Notes for this story only — stored in its save. Each note is sent every turn until removed; pick its place on the note itself. A confirmed note is locked from accidental edits: press Edit."
            )
          : L(
              'Универсальные заметки — действуют во ВСЕХ ваших историях (хранятся в браузере). Сюда — постоянные правила подачи: «не пиши за меня», «больше диалогов», «без пафоса».',
              'Universal notes — applied in ALL your stories (stored in this browser). Use them for lasting style rules: "never act for me", "more dialogue", "no purple prose".'
            )}
      </p>

      <div className="space-y-2 max-h-[55vh] overflow-y-auto scrollbar-thin pr-1">
        {notes.length === 0 && <p className="text-sm text-gray-600">{L('Пока нет заметок.', 'No notes yet.')}</p>}
        {notes.map((n, i) => {
          const editing = isEditing(n.id);
          return (
            <div key={n.id} className="rounded-lg border border-white/10 bg-panel2 p-3">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs text-gray-500">
                  {L('Запись', 'Note')} #{i + 1}
                  {!editing && !n.text.trim() && <span className="text-gray-600"> · {L('пусто', 'empty')}</span>}
                </span>
                <div className="flex gap-1.5">
                  {editing ? (
                    <button className="btn-primary !px-2.5 !py-1 text-xs" onClick={() => confirm(n.id)}>
                      ✓ {L('Подтвердить', 'Confirm')}
                    </button>
                  ) : (
                    <>
                      <button className="btn-ghost !px-2.5 !py-1 text-xs" onClick={() => startEdit(n)}>
                        ✎ {L('Редактировать', 'Edit')}
                      </button>
                      <button className="btn-ghost !px-2.5 !py-1 text-xs" onClick={() => copy(n)}>
                        {copied === n.id ? '✓' : '📋'} {L('Копировать', 'Copy')}
                      </button>
                    </>
                  )}
                  <button className="btn-danger !px-2 !py-1 text-xs" onClick={() => remove(n.id)} title={L('Удалить', 'Delete')}>
                    🗑
                  </button>
                </div>
              </div>
              <div className="flex justify-between items-center -mt-1 mb-1 gap-2">
                <select
                  className="input !py-0.5 !px-1.5 !w-auto text-xs"
                  aria-label={L('Место заметки в запросе', 'Note position')}
                  value={n.depth ?? ''}
                  onChange={(e) => setNotes(notes.map((x) => (x.id === n.id ? { ...x, depth: Number(e.target.value) || undefined } : x)))}
                >
                  <option value="">{L('После хода (строже всего)', 'After your move (strictest)')}</option>
                  <option value="1">{L('Перед ходом', 'Before your move')}</option>
                  {[...new Set([2, 3, 4, 6, 8, 10, ...(n.depth && n.depth > 1 ? [n.depth] : [])])].map((d) => (
                    <option key={d} value={d}>
                      {L(`Глубина ${d}`, `Depth ${d}`)}
                    </option>
                  ))}
                </select>
                <TokenBadge text={editing ? drafts[n.id] || '' : n.text} />
              </div>
              {editing ? (
                <textarea
                  className="input h-24 text-sm"
                  autoFocus
                  placeholder={L('Инструкция для ИИ…', 'Instruction for the AI…')}
                  value={drafts[n.id]}
                  onChange={(e) => setDrafts((d) => ({ ...d, [n.id]: e.target.value }))}
                />
              ) : (
                <div className="text-sm whitespace-pre-wrap text-gray-200 min-h-[1.5rem]">
                  {n.text.trim() || <span className="text-gray-600">— {L('пустая запись', 'empty note')} —</span>}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <button className="btn-ghost !py-2 text-sm mt-3 w-full" onClick={create}>
        + {L('Создать запись', 'New note')}
      </button>
    </Modal>
  );
}
