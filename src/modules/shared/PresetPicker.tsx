import { useState } from 'react';
import type { ApiConnection } from '../../shared/types';
import { useConnectionPresets, type ConnectionPreset, type PresetTarget } from '../../ai/connectionPresets';

// ПРЕСЕТЫ ПОДКЛЮЧЕНИЙ — ОДИН СПИСОК НА ВСЕ РАЗДЕЛЫ РОЗЕТКИ. Сохранил провайдера
// один раз (адрес, модель, ключ) — и выбираешь его в любом разделе: основное,
// ассистент, саммари, студия, поиск по прошлому, ассеты. В «Картинках» видны и
// пресеты, сохранённые оттуда (NovelAI и т.п.); в текстовых разделах — нет.
export function PresetPicker({
  conn,
  keyRole,
  onApply,
  imageKind,
  forImages,
}: {
  conn: ApiConnection;
  /** Под какой ролью ключ этого раздела (для сохранения — откуда брать ключ). */
  keyRole: string;
  onApply: PresetTarget['apply'];
  /** Раздел «Картинки»: сохранять с типом сервиса. */
  imageKind?: ConnectionPreset['imageKind'];
  forImages?: boolean;
}) {
  const { presets, saveFrom, applyTo, remove } = useConnectionPresets();
  const [picked, setPicked] = useState('');
  const list = presets.filter((p) => forImages || !p.imageKind);
  const cur = list.find((p) => p.id === picked);
  return (
    <div className="nf-preset-picker rounded-lg bg-white/[0.03] border border-white/10 p-2.5 mb-3">
      <div className="flex gap-2 flex-wrap items-center">
        <select
          className="input flex-1 min-w-[10rem] !py-1 text-sm nf-preset-select"
          value={picked}
          onChange={(e) => {
            const id = e.target.value;
            setPicked(id);
            if (id) applyTo(id, { keyRole: forImages ? keyRole : (p) => (keyRole === '*provider*' ? p.provider : keyRole), apply: onApply });
          }}
        >
          <option value="">— пресет подключения —</option>
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.imageKind ? `картинки: ${p.imageKind}` : p.provider === 'anthropic' ? 'Anthropic' : 'OpenAI-совм.'} · {p.model || '—'}
            </option>
          ))}
        </select>
        <button
          className="btn-ghost !px-3 !py-1 text-xs shrink-0 nf-preset-save"
          onClick={() => {
            const name = window.prompt('Имя пресета. Сохранит адрес, модель и ключ — пресет появится во всех разделах розетки.', cur?.name || '');
            if (name?.trim()) saveFrom(name.trim(), conn, keyRole === '*provider*' ? conn.provider : keyRole, imageKind);
          }}
        >
          💾 Сохранить как пресет
        </button>
        {cur && (
          <button
            className="btn-ghost !px-2 !py-1 text-xs text-red-300 shrink-0"
            title="Удалить пресет (из всех разделов)"
            onClick={() => {
              if (window.confirm(`Удалить пресет «${cur.name}»? Он пропадёт из всех разделов.`)) {
                remove(cur.id);
                setPicked('');
              }
            }}
          >
            🗑
          </button>
        )}
      </div>
      <p className="text-[11px] text-gray-500 mt-1">
        Общий список на все разделы: выбор подставит адрес, модель и ключ сюда.
        {forImages ? ' Пресеты текстовых шлюзов дают адрес и ключ — модель картинок выберите ниже.' : ''}
      </p>
    </div>
  );
}
