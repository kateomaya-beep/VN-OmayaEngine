import { useEffect, useState } from 'react';
import { Modal } from '../../shared/ui';
import { ApiConnectionField } from '../constructor/editors/ApiConnectionField';
import { cachePromptOn, setCachePrompt, useConnection } from '../../ai/connection';
import { useConnectionPresets } from '../../ai/connectionPresets';
import { isProxyActive, recheckProxy, forgetLearnedModelQuirks } from '../../ai/providers';
import { pushToast } from '../../shared/toast';
import { ImageConnectionField } from './ImageConnectionField';
import { useAssistantConnection, ASSISTANT_KEY_ROLE } from '../../ai/assistantConnection';
import { getApiKey, setApiKey } from '../../ai/keys';
import { usePlayerStore } from '../player/playerStore';

// Глобальное основное подключение к LLM (Batch 3 §2): единый источник истины для
// всей игровой генерации, не на проект. Живёт в верхней панели везде.
export function ConnectionPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  // Открытая история — чтобы её старое подключение картинок переехало в общее.
  const playerProject = usePlayerStore((s) => s.project);
  const asst = useAssistantConnection();
  const { connection, setConnection } = useConnection();
  const { presets, activeId, saveCurrent, apply, remove } = useConnectionPresets();
  const [proxy, setProxy] = useState<boolean | null>(null);
  const [cacheOn, setCacheOn] = useState(cachePromptOn);
  useEffect(() => {
    if (open) isProxyActive().then(setProxy);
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
    <Modal open={open} onClose={onClose} title="Подключение к ИИ (основное)" wide>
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
      <p className="text-xs text-gray-500 mb-4">
        Одно активное подключение на всё приложение. Несколько провайдеров можно держать
        пресетами и переключаться. Ключ хранится только в этом браузере. Отдельные
        подключения для саммари и эмбеддингов — в «Расширениях», для картинок — ниже.
      </p>

      {/* Пресеты подключения: быстрое переключение между провайдерами. */}
      <div className="card !bg-panel2 !p-3 mb-4">
        <label className="label">Пресеты подключения</label>
        <div className="flex gap-2 flex-wrap items-center">
          <select
            className="input flex-1 min-w-[10rem]"
            value={activeId || ''}
            onChange={(e) => e.target.value && apply(e.target.value)}
          >
            <option value="">— выбрать пресет —</option>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.provider === 'anthropic' ? 'Anthropic' : 'OpenAI'} · {p.model || '—'}
              </option>
            ))}
          </select>
          <button
            className="btn-ghost !px-3 text-xs shrink-0"
            onClick={() => {
              const name = window.prompt(
                'Имя пресета (напр. «DeepSeek», «Claude»). Сохранит текущий провайдер, URL, модель и ключ.',
                presets.find((p) => p.id === activeId)?.name || ''
              );
              if (name && name.trim()) saveCurrent(name.trim());
            }}
          >
            💾 Сохранить
          </button>
          {activeId && (
            <button
              className="btn-ghost !px-2 text-xs text-red-300 shrink-0"
              title="Удалить активный пресет"
              onClick={() => {
                const p = presets.find((x) => x.id === activeId);
                if (p && window.confirm(`Удалить пресет «${p.name}»?`)) remove(p.id);
              }}
            >
              🗑
            </button>
          )}
        </div>
        <p className="text-[11px] text-gray-500 mt-1">
          «Сохранить» запоминает текущие настройки под именем (со своим ключом). Выбор из списка —
          мгновенно переключает провайдера.
        </p>
      </div>

      {/* Быстрое подключение к модели НА СВОЁМ КОМПЬЮТЕРЕ. Отдельной «поддержки»
          локальных моделей движку не нужно: LM Studio и Ollama говорят на том же
          OpenAI-совместимом протоколе. Нужен ровно адрес — и вот его-то никто не
          помнит наизусть, а ошибка в нём выглядит как «ничего не работает». */}
      <div className="card !bg-panel2 !p-3 mb-4">
        <label className="label">Модель на своём компьютере</label>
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

      {/* Ассистенту-соавтору — своё подключение, например на модели подешевле.
          Выключено — ассистент ходит через основное, как раньше. */}
      <details className="card !bg-panel2 !p-3 mt-4" open={asst.enabled || undefined}>
        <summary className="cursor-pointer text-sm font-semibold select-none">
          🪄 Ассистент {asst.enabled && asst.conn.model ? `· ${asst.conn.model}` : '· через основное'}
        </summary>
        <div className="mt-3">
          <label className="flex items-start gap-2 text-sm cursor-pointer">
            <input type="checkbox" className="mt-1" checked={asst.enabled} onChange={(e) => asst.set({ enabled: e.target.checked })} />
            <span>
              Отдельное подключение для ассистента
              <span className="block text-[11px] text-gray-500">
                Карточки, лорбук, правки пресета и разборы истории нормально делает и модель подешевле — история при этом
                пишется основной. Ключ свой, хранится только в этом браузере.
              </span>
            </span>
          </label>
          {asst.enabled && (
            <div className="mt-3">
              <button
                className="btn-ghost !px-3 !py-1 text-xs mb-2"
                onClick={() => {
                  // Ключ — тоже: без него шлюз отвечает 401, хотя модели (часто без ключа) подтягиваются.
                  setApiKey(ASSISTANT_KEY_ROLE, getApiKey(connection.provider));
                  asst.set({ conn: { provider: connection.provider, baseUrl: connection.baseUrl, model: asst.conn.model || connection.model } });
                }}
                title="Тот же провайдер, адрес и ключ, что у основного, — останется выбрать модель"
              >
                Взять адрес и ключ из основного
              </button>
              <ApiConnectionField conn={asst.conn} keyRole={ASSISTANT_KEY_ROLE} onChange={(conn) => asst.set({ conn })} />
              {!asst.conn.model && (
                <p className="text-[11px] text-amber-300 mt-1">Пока модель не выбрана, ассистент ходит через основное подключение.</p>
              )}
            </div>
          )}
        </div>
      </details>

      {/* Картинки — тоже общее подключение, рядом с основным: настроить один раз
          на все истории. То же самое открывается в студии. */}
      <details className="card !bg-panel2 !p-3 mt-4">
        <summary className="cursor-pointer text-sm font-semibold select-none">🖼 Картинки (image-API)</summary>
        <div className="mt-3">
          <ImageConnectionField project={playerProject} />
        </div>
      </details>

      {/* Движок сам подстраивается под капризы модели — не приняла глубину
          размышления, не приняла префилл — и ЗАПОМИНАЕТ это, чтобы не платить
          лишним кругом запросов каждый ход. Обратная сторона: одна неудачная
          догадка залипает навсегда, и со стороны это выглядит как «модель вдруг
          стала думать по минуте». Кнопка — выход из такого состояния. */}
      <div className="mt-4 pt-3 border-t border-white/10">
        <button
          className="btn-ghost !px-3 !py-1 text-xs"
          onClick={() => {
            forgetLearnedModelQuirks();
            pushToast('success', 'Выученное про модели сброшено — движок определит их заново.');
          }}
        >
          Забыть выученное про модели
        </button>
        <p className="text-[11px] text-gray-500 mt-1.5">
          Движок запоминает, что именно ваш шлюз не принял у конкретной модели (глубину
          размышления, префилл, поле гашения думалки), — чтобы не тратить лишний запрос на
          каждом ходу. Если провайдер обновил модель и она стала вести себя иначе (типичный
          симптом: ответ вдруг идёт минуту и на экране пусто), нажмите — движок проверит всё
          заново.
        </p>
      </div>
    </Modal>
  );
}

// Адреса по умолчанию у локальных серверов. Оба — OpenAI-совместимые ручки, и
// порт у каждого свой фиксированный: у LM Studio 1234, у Ollama 11434.
const LOCAL_TARGETS = [
  { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', hint: 'вкладка Developer → Start Server' },
  { name: 'Ollama', baseUrl: 'http://localhost:11434/v1', hint: 'ollama serve' },
  { name: 'llama.cpp', baseUrl: 'http://localhost:8080/v1', hint: 'llama-server --port 8080' },
];
