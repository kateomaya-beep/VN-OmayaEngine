import { ApiConnectionField } from '../constructor/editors/ApiConnectionField';
import { useConnection } from '../../ai/connection';
import { STANDIN_KEY_ROLE, useStandin, type StandinWay, type StandinWhen } from '../../ai/standin';
import { PresetPicker } from './PresetPicker';

const WHENS: { id: StandinWhen; label: string; hint: string }[] = [
  { id: 'relay', label: 'Основная передаёт сама', hint: 'Основная пишет сколько может: разговоры о сексе, флирт, поцелуи, лёгкую эротику. Дойдя до графической сцены, она останавливается, и сменщик продолжает с этого места в том же ответе. Отказ и ошибка фильтра тоже передают ход. Чтобы она не смазывала сцену вместо передачи, в пресете «Открытый мир» есть тумблер «🔞 Эстафета: не смазывать сцены».' },
  { id: 'refusal', label: 'Только после отказа', hint: 'Основная ничего не знает о сменщике. Он пишет, только если она отказалась («Извините, я не могу…») или её остановил фильтр.' },
  { id: 'words', label: 'Заранее, по словам', hint: 'Движок сам отдаёт ход сменщику, когда видит в вашей реплике и последнем ответе действие, а не разговор. Без лишнего запроса, но может ошибиться. Отказ тоже передаёт ход.' },
];
const WAYS: { id: StandinWay; label: string; hint: string }[] = [
  { id: 'replace', label: 'Пишет вместо основной', hint: 'Пока сцена идёт, каждый ход пишет только сменщик. Быстрее и дешевле.' },
  { id: 'draft', label: 'Дописывает поверх', hint: 'Два запроса на каждый ход идущей сцены: основная пишет черновик, сменщик доводит его до готового хода. Черновик остаётся вариантом, к нему можно вернуться стрелкой ‹. Если основная отказалась, сменщик пишет сам.' },
];

function Check({ on, set, title, hint, cls }: { on: boolean; set: (v: boolean) => void; title: string; hint: string; cls?: string }) {
  return (
    <label className="flex items-start gap-2 text-sm cursor-pointer">
      <input type="checkbox" className={`mt-1 ${cls ?? ''}`} checked={on} onChange={(e) => set(e.target.checked)} />
      <span>
        {title}
        <span className="block text-[11px] text-gray-400">{hint}</span>
      </span>
    </label>
  );
}

export function StandinSection() {
  const s = useStandin();
  const main = useConnection((x) => x.connection.model);
  const ready = !!(s.conn.baseUrl && s.conn.model);
  return (
    <div className="nf-conn-standin space-y-4">
      <p className="text-xs text-gray-400">
        Вторая модель для сцен 18+ в текстовом РП. Историю ведёт {main || 'основная'}, а графическую сцену
        пишет сменщик: с тем же пресетом, миром и историей. Сцена закончилась, и он отдаёт ход обратно.
      </p>
      <Check cls="nf-standin-on" on={s.enabled} set={(enabled) => s.set({ enabled })} title="Включить сменщика" hint="Только для сцен между взрослыми. Если по карточке или тексту в сцене есть кто-то младше 18, сменщик её не берёт." />
      {s.enabled && (
        <>
          <div>
            <PresetPicker conn={s.conn} keyRole={STANDIN_KEY_ROLE} onApply={(conn) => s.set({ conn })} />
            <ApiConnectionField conn={s.conn} keyRole={STANDIN_KEY_ROLE} onChange={(conn) => s.set({ conn })} />
            {!ready && <p className="text-xs text-amber-300 mt-1">Укажите адрес и модель. Пока их нет, всё пишет основная.</p>}
          </div>
          <div>
            <p className="font-medium text-sm mb-1.5">Когда звать</p>
            <div className="flex gap-2 flex-wrap mb-1.5">
              {WHENS.map((w) => (
                <button key={w.id} aria-pressed={s.when === w.id} className={`chip !px-3 !py-1.5 text-xs ${s.when === w.id ? 'bg-accent2 text-white' : ''}`} onClick={() => s.set({ when: w.id })}>
                  {w.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-gray-400">{WHENS.find((w) => w.id === s.when)!.hint}</p>
          </div>
          <div>
            <p className="font-medium text-sm mb-1.5">Пока сцена идёт</p>
            <div className="flex gap-2 flex-wrap mb-1.5">
              {WAYS.map((w) => (
                <button key={w.id} aria-pressed={s.way === w.id} className={`chip !px-3 !py-1.5 text-xs ${s.way === w.id ? 'bg-accent2 text-white' : ''}`} onClick={() => s.set({ way: w.id })}>
                  {w.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-gray-400">{WAYS.find((w) => w.id === s.way)!.hint}</p>
          </div>
          <label className="block text-sm">
            Правила для сменщика
            <textarea
              className="input h-32 text-sm mt-1 nf-standin-prompt"
              value={s.prompt}
              placeholder={'Например:\nSIMULATE: медленный темп, разговоры во время сцены, юмор.\nAVOID: пошлые метафоры, одинаковые стоны, внезапная грубость.'}
              onChange={(e) => s.set({ prompt: e.target.value })}
            />
            <span className="block text-xs text-gray-400 mt-1">Видит только он. Пресет, формат ответа и задачу «продолжи чужую историю незаметно» движок объясняет сам.</span>
          </label>
          <label className="block text-sm">
            Свои слова-сигналы
            <input className="input text-sm mt-1" value={s.words} placeholder="кекс, пошалим" onChange={(e) => s.set({ words: e.target.value })} />
            <span className="block text-xs text-gray-400 mt-1">По ним движок понимает, что сцена ещё идёт, а в режиме «по словам» и что она началась. Достаточно начала слова.</span>
          </label>
          <Check on={s.hide} set={(hide) => s.set({ hide })} title="Не показывать эти сцены основной модели" hint="Обычно не нужно. Включите, если основная отказывается продолжать уже после сцены: вместо текста она увидит одну нейтральную строку." />
          <label className="flex items-center gap-2 text-sm flex-wrap">
            Бюджет контекста
            <input type="number" min={2000} step={1000} className="input !w-28 !py-1 text-sm" value={s.contextBudget ?? ''} placeholder="как у всех" onChange={(e) => s.set({ contextBudget: Number(e.target.value) || undefined })} />
            <span className="text-xs text-gray-400">токенов. Уменьшите для локальной модели с маленьким окном.</span>
          </label>
        </>
      )}
    </div>
  );
}
