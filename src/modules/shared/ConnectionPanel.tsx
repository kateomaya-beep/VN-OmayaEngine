import { LANG_KEY_ROLE, useLangConnection } from '../../ai/langHelp';
import { useRequestTrace } from '../../ai/requestTrace';
import { useEffect, useState } from 'react';
import { Modal } from '../../shared/ui';
import { ApiConnectionField } from '../constructor/editors/ApiConnectionField';
import { cachePromptOn, setCachePrompt, useConnection } from '../../ai/connection';
import { isProxyActive, recheckProxy } from '../../ai/providers';
import { ImageConnectionField } from './ImageConnectionField';
import { useAssistantConnection, ASSISTANT_KEY_ROLE } from '../../ai/assistantConnection';
import { getApiKey, setApiKey } from '../../ai/keys';
import { usePlayerStore } from '../player/playerStore';
import { useConnPanel, type ConnSection } from './connPanelStore';
import { PresetPicker } from './PresetPicker';
import { GenerationSettings } from './PresetPanel';
import { FoldRouteBox } from './FoldNow';
import { StandinSection } from './StandinSection';
import { migrateSideConnections, useSideConnections } from '../../ai/sideConnections';
import type { AssetSelectorSource } from '../../shared/types';

// Глобальное основное подключение к LLM (Batch 3 §2): единый источник истины для
// всей игровой генерации, не на проект. Живёт в верхней панели везде.
const SECTIONS: { id: ConnSection; label: string }[] = [
  { id: 'main', label: '⚡ Основное' },
  { id: 'standin', label: '🔞 Сменщик' },
  { id: 'assistant', label: '🪄 Ассистент' },
  { id: 'english', label: '🔤 Английский' },
  { id: 'summary', label: '🧠 Саммари' },
  { id: 'images', label: '🖼 Картинки' },
  { id: 'embeddings', label: '🔎 Поиск по прошлому' },
  { id: 'assets', label: '🎭 Ассеты' },
];

// РОЗЕТКА — единственное место, где настраиваются подключения к ИИ. Все общие на
// все истории (ключи — только в этом браузере). У каждого раздела те же пресеты
// подключений: сохранил провайдера один раз — выбираешь где угодно.
export function ConnectionPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  // Открытая история — чтобы её старые подключения (картинки, саммари, поиск,
  // ассеты) переехали в общие.
  const playerProject = usePlayerStore((s) => s.project);
  const section = useConnPanel((s) => s.section);
  const setSection = useConnPanel((s) => s.setSection);
  const { connection, setConnection } = useConnection();
  const [proxy, setProxy] = useState<boolean | null>(null);
  const [cacheOn, setCacheOn] = useState(cachePromptOn);
  useEffect(() => {
    if (open) isProxyActive().then(setProxy);
    if (open) migrateSideConnections(playerProject);
  }, [open]);
  if (!open) return null;
  // АДРЕС, с которого открыто приложение. Без него плашка «прокси нет» была
  // тупиком: она советует «запустите через лаунчер», а человек через лаунчер и
  // сидит — на другом устройстве. Чаще всего причина именно в адресе: телефон
  // открывает не локальный сервер, а выложенную статику (или сервер лаунчера,
  // который слушает только сам компьютер).
  const origin = typeof location !== 'undefined' ? location.origin : '';
  const isFile = origin.startsWith('file:');
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/i.test(origin);
  return (
    <Modal open={open} onClose={onClose} title="Подключения к ИИ" wide>
      <div className="flex gap-1.5 flex-wrap mb-4 nf-conn-tabs">
        {SECTIONS.map((t) => (
          <button
            key={t.id}
            className={`chip !px-3 !py-1.5 text-xs nf-conn-tab-${t.id} ${section === t.id ? 'bg-accent2 text-white' : ''}`}
            onClick={() => setSection(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {section === 'standin' && <StandinSection />}
      {section === 'assistant' && <AssistantSection />}
      {section === 'english' && <EnglishSection />}
      {section === 'summary' && <SummarySection />}
      {section === 'images' && <ImageConnectionField project={playerProject} />}
      {section === 'embeddings' && <EmbeddingsSection />}
      {section === 'assets' && <AssetsSection />}
      {section === 'main' && (
      <>
      {/* Статус локального прокси (как в SillyTavern: запрос идёт через наш сервер). */}
      {proxy !== null && (
        <div
          className={`mb-3 rounded-lg border px-3 py-2 text-xs ${
            proxy
              ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-300'
              : 'border-amber-400/30 bg-amber-500/10 text-amber-200'
          }`}
        >
          {proxy ? (
            '🛡 Локальный прокси активен — запросы к ИИ идут через наш сервер (без CORS, как в SillyTavern). Работают любые провайдеры.'
          ) : (
            <>
              <div>
                ⚠ Локального прокси нет — запросы идут напрямую из браузера, возможен CORS.
              </div>
              <div className="mt-1.5 opacity-90">
                Открыто по адресу: <b className="break-all">{origin || '(неизвестно)'}</b>
              </div>
              <div className="mt-1.5">
                {isFile
                  ? 'Это файл на диске, а не сервер: прокси взяться неоткуда. Запустите launcher/start-omaya.sh и откройте адрес, который он напечатает.'
                  : isLocal
                    ? 'Адрес правильный, но сервер по нему не отвечает — лаунчер закрыт или упал. Проверьте его окно и нажмите «Проверить снова».'
                    : 'Это НЕ сервер лаунчера. С телефона его видно, только если запустить лаунчер с ключом --lan и открыть напечатанный им адрес вида http://192.168.х.х:5173 (телефон и компьютер — в одной сети Wi-Fi). Обычный запуск слушает только сам компьютер.'}
              </div>
              <button
                className="btn-ghost !px-3 !py-1 text-xs mt-2"
                onClick={() => recheckProxy().then(setProxy)}
              >
                Проверить снова
              </button>
            </>
          )}
        </div>
      )}
      <p className="text-xs text-gray-500 mb-3">
        Основное подключение: рассказчик, Game Master, телефон — и всё, что не настроено отдельно в других разделах.
        Ключи хранятся только в этом браузере.
      </p>
      <PresetPicker conn={connection} keyRole="*provider*" onApply={(c) => setConnection(c)} />

      {/* Быстрое подключение к модели НА СВОЁМ КОМПЬЮТЕРЕ. Отдельной «поддержки»
          локальных моделей движку не нужно: LM Studio и Ollama говорят на том же
          OpenAI-совместимом протоколе. Нужен ровно адрес — и вот его-то никто не
          помнит наизусть, а ошибка в нём выглядит как «ничего не работает». */}
      <details className="card !bg-panel2 !p-3 mb-4">
        <summary className="cursor-pointer text-sm font-semibold select-none">🖥 Модель на своём компьютере (LM Studio, Ollama, llama.cpp)</summary>
        <div className="mt-3">
        <div className="flex gap-2 flex-wrap items-center">
          {LOCAL_TARGETS.map((t) => (
            <button
              key={t.name}
              className={`btn-ghost !px-3 text-xs ${
                connection.baseUrl.replace(/\/$/, '') === t.baseUrl ? '!border-emerald-400/60 text-emerald-200' : ''
              }`}
              title={`${t.baseUrl} — ${t.hint}`}
              onClick={() =>
                setConnection({ provider: 'openai-compatible', baseUrl: t.baseUrl, model: connection.model })
              }
            >
              🖥 {t.name}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-gray-500 mt-2">
          Подставит адрес и провайдера. Ключ таким серверам не нужен — оставьте поле пустым.
          Дальше нажмите ⟳ рядом с «Моделью»: список подтянется из того, что у вас загружено.
          В LM Studio модель должна быть ЗАГРУЖЕНА и сервер запущен (вкладка Developer →
          Start Server), иначе список придёт пустым.
        </p>
        <p className="text-[11px] text-gray-500 mt-1">
          Под маленькую модель стоит включить «🖥 Модель у меня на компьютере» в пресете (🎚):
          она подгонит контекст, длину хода и сам пресет — без этого локальная модель почти
          наверняка захлебнётся.
        </p>
        </div>
      </details>

      <ApiConnectionField
        conn={connection}
        keyRole={connection.provider}
        onChange={(conn) => setConnection(conn)}
      />

      <label className="nf-cache-toggle flex items-start gap-2 text-sm cursor-pointer mt-3 rounded-lg border border-white/10 p-3">
        <input
          type="checkbox"
          className="mt-1"
          checked={cacheOn}
          onChange={(e) => {
            setCachePrompt(e.target.checked);
            setCacheOn(e.target.checked);
          }}
        />
        <span>
          Кэшировать запрос
          <span className="block text-[11px] text-gray-500 mt-0.5">
            Начало запроса перестаёт меняться от хода к ходу — провайдер может брать его из кэша (обычно в разы дешевле).
            Наверху — пресет, мир и анкеты; перед историей — главы памяти и снапшот; всё, что меняется каждый ход
            (состояние персонажей, Game Master, часы и деньги, лорбук, вспомненное из памяти), — одним блоком после
            истории, перед вашим ходом. Содержимое то же, меняется только порядок. Если игра стала хуже — снимите
            галочку: запрос снова соберётся как раньше. Сработал ли кэш — видно в счётчике токенов (блок «Кэш»).
          </span>
        </span>
      </label>

      <div className="mt-4">
        <GenerationSettings />
      </div>

      {/* Движок подстраивает запрос под модель. Что он изменил и как это запретить —
          в одном месте, вместе с картой запроса. */}
      <div className="mt-4 pt-3 border-t border-white/10">
        <button className="btn-ghost !px-3 !py-1 text-xs" onClick={() => useRequestTrace.getState().show('model')}>
          Контроль модели
        </button>
        <p className="text-[11px] text-gray-400 mt-1.5">
          Что движок меняет в запросе под эту модель (префилл, температура, глубина размышления) и как ему это запретить.
          Там же сбрасывается выученное, если модель вдруг стала вести себя иначе.
        </p>
      </div>
      </>
      )}
    </Modal>
  );
}

// ── Разделы ─────────────────────────────────────────────────────────────────

function AssistantSection() {
  const asst = useAssistantConnection();
  const connection = useConnection((s) => s.connection);
  return (
    <div className="nf-conn-assistant">
      <label className="flex items-start gap-2 text-sm cursor-pointer mb-3">
        <input type="checkbox" className="mt-1" checked={asst.enabled} onChange={(e) => asst.set({ enabled: e.target.checked })} />
        <span>
          Отдельное подключение для ассистента
          <span className="block text-[11px] text-gray-500">
            Карточки, лорбук, правки пресета и разборы истории нормально делает и модель подешевле — история при этом
            пишется основной. Выключено — ассистент ходит через основное.
          </span>
        </span>
      </label>
      {asst.enabled && (
        <>
          <PresetPicker conn={asst.conn} keyRole={ASSISTANT_KEY_ROLE} onApply={(c) => asst.set({ conn: c })} />
          <button
            className="btn-ghost !px-3 !py-1 text-xs mb-2"
            onClick={() => {
              setApiKey(ASSISTANT_KEY_ROLE, getApiKey(connection.provider));
              asst.set({ conn: { provider: connection.provider, baseUrl: connection.baseUrl, model: asst.conn.model || connection.model } });
            }}
          >
            Взять адрес и ключ из основного
          </button>
          <ApiConnectionField conn={asst.conn} keyRole={ASSISTANT_KEY_ROLE} onChange={(conn) => asst.set({ conn })} />
          {!asst.conn.model && <p className="text-[11px] text-amber-300 mt-1">Пока модель не выбрана, ассистент ходит через основное подключение.</p>}
        </>
      )}
    </div>
  );
}

function EnglishSection() {
  const eng = useLangConnection();
  const connection = useConnection((s) => s.connection);
  return (
    <div className="nf-conn-english">
      <p className="text-xs text-gray-500 mb-3">
        Перевод слов и фраз по нажатию и кнопка «Проверить» в английских историях. К рассказчику эти запросы не попадают.
      </p>
      <label className="flex items-start gap-2 text-sm cursor-pointer mb-3">
        <input type="checkbox" className="mt-1" checked={eng.enabled} onChange={(e) => eng.set({ enabled: e.target.checked })} />
        <span>
          Отдельное подключение для перевода и проверки
          <span className="block text-[11px] text-gray-500">
            Хватит быстрой недорогой модели, лучше без долгого размышления: перевод придёт скорее. Выключено — запросы идут через основное.
          </span>
        </span>
      </label>
      {eng.enabled && (
        <>
          <PresetPicker conn={eng.conn} keyRole={LANG_KEY_ROLE} onApply={(c) => eng.set({ conn: c })} />
          <button
            className="btn-ghost !px-3 !py-1 text-xs mb-2"
            onClick={() => {
              setApiKey(LANG_KEY_ROLE, getApiKey(connection.provider));
              eng.set({ conn: { provider: connection.provider, baseUrl: connection.baseUrl, model: eng.conn.model || connection.model } });
            }}
          >
            Взять адрес и ключ из основного
          </button>
          <ApiConnectionField conn={eng.conn} keyRole={LANG_KEY_ROLE} onChange={(conn) => eng.set({ conn })} />
          {!eng.conn.model && <p className="text-[11px] text-amber-300 mt-1">Пока модель не выбрана, запросы идут через основное подключение.</p>}
        </>
      )}
    </div>
  );
}

function SummarySection() {
  const side = useSideConnections();
  const project = usePlayerStore((s) => s.project);
  const patchProject = usePlayerStore((s) => s.patchProject);
  const connection = useConnection((s) => s.connection);
  const sum = side.summary ?? { enabled: false, conn: { provider: connection.provider, baseUrl: connection.baseUrl, model: connection.model } };
  return (
    <div className="nf-conn-summary space-y-3">
      <p className="text-xs text-gray-500">
        Свёртка памяти — это и есть саммари: старая часть истории сворачивается в главу меморибука и снапшот. Подключение
        общее на все истории.
      </p>
      {project && <FoldRouteBox project={project} onPatch={(m) => void patchProject(m)} inConnPanel />}
      <label className="flex items-start gap-2 text-sm cursor-pointer">
        <input
          type="checkbox"
          className="mt-1 nf-summary-own"
          checked={sum.enabled}
          onChange={(e) => side.setSummary({ enabled: e.target.checked, conn: sum.conn })}
        />
        <span>
          Отдельное подключение для саммари
          <span className="block text-[11px] text-gray-500">
            Выключено — свёртка идёт через основное. Пересказывать уже случившееся нормально умеет и модель подешевле.
          </span>
        </span>
      </label>
      {sum.enabled && (
        <>
          <PresetPicker conn={sum.conn} keyRole="summary" onApply={(c) => side.setSummary({ conn: c })} />
          <ApiConnectionField conn={sum.conn} keyRole="summary" onChange={(conn) => side.setSummary({ conn })} />
        </>
      )}
    </div>
  );
}

function EmbeddingsSection() {
  const side = useSideConnections();
  const conn = side.embeddings?.conn ?? { provider: 'openai-compatible' as const, baseUrl: 'https://api.openai.com/v1', model: 'text-embedding-3-small' };
  return (
    <div className="nf-conn-embeddings">
      <p className="text-xs text-gray-500 mb-3">
        Нужно, только если в Game Master → «Поиск по прошлому» выбран режим «Свой API»: тогда похожие отрывки прошлого ищутся
        моделью эмбеддингов по этому подключению. В режимах «По словам» и «Встроенная модель» не используется.
      </p>
      <PresetPicker conn={conn} keyRole="embeddings" onApply={(c) => side.setEmbeddings({ conn: c })} />
      <ApiConnectionField conn={conn} keyRole="embeddings" onChange={(c) => side.setEmbeddings({ conn: c })} />
    </div>
  );
}

function AssetsSection() {
  const side = useSideConnections();
  const connection = useConnection((s) => s.connection);
  const a = side.assets ?? { source: 'main' as AssetSelectorSource, conn: { provider: connection.provider, baseUrl: connection.baseUrl, model: connection.model } };
  const options: { id: AssetSelectorSource; label: string; hint: string }[] = [
    { id: 'main', label: 'Как рассказчик', hint: 'Эмоции, наряды, фон и музыку выбирает сам рассказчик (обычно так).' },
    { id: 'custom', label: 'Отдельный API', hint: 'Дешёвая и быстрая модель только для выбора ассетов.' },
    { id: 'local', label: 'Локальная', hint: 'Модель MiniLM в браузере, ничего не уходит наружу.' },
  ];
  return (
    <div className="nf-conn-assets">
      <p className="text-xs text-gray-500 mb-3">
        Только для визуальной новеллы: кто выбирает эмоцию спрайта, наряд, фон и музыку. В текстовом РП не используется.
      </p>
      <div className="flex gap-2 mb-2 flex-wrap">
        {options.map((o) => (
          <button
            key={o.id}
            className={`chip !px-3 !py-1.5 nf-assets-${o.id} ${a.source === o.id ? 'bg-accent2 text-white' : ''}`}
            onClick={() => side.setAssets({ source: o.id, conn: a.conn })}
          >
            {o.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-gray-500 mb-3">{options.find((o) => o.id === a.source)?.hint}</p>
      {a.source === 'custom' && (
        <>
          <PresetPicker conn={a.conn} keyRole="assetSelector" onApply={(c) => side.setAssets({ conn: c })} />
          <ApiConnectionField conn={a.conn} keyRole="assetSelector" onChange={(c) => side.setAssets({ conn: c })} />
        </>
      )}
    </div>
  );
}

// Адреса по умолчанию у локальных серверов. Оба — OpenAI-совместимые ручки, и
// порт у каждого свой фиксированный: у LM Studio 1234, у Ollama 11434.
const LOCAL_TARGETS = [
  { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', hint: 'вкладка Developer → Start Server' },
  { name: 'Ollama', baseUrl: 'http://localhost:11434/v1', hint: 'ollama serve' },
  { name: 'llama.cpp', baseUrl: 'http://localhost:8080/v1', hint: 'llama-server --port 8080' },
];
