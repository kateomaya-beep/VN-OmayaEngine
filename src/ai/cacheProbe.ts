// ПРОБА КЭША. Провайдеры (и шлюзы вроде rout.my) берут из кэша только НАЧАЛО
// запроса, совпадающее с прошлым запросом до байта; со скидкой — до 10 раз
// дешевле. Всё, что меняется от хода к ходу, ломает кэш для всего, что стоит
// ПОСЛЕ. Здесь — сравнение запроса хода с прошлым: какая доля начала совпала и
// где именно пошло расхождение. Порядок промпта это не меняет — только меряет.

export interface PrefixReport {
  model: string;
  /** Сколько символов в начале совпало с прошлым ходом. */
  sharedChars: number;
  totalChars: number;
  /** Где расхождение: «системная часть» / «сообщение 12 (user)»; нет — всё совпало. */
  where?: string;
  /** Что было и что стало в месте расхождения (по паре десятков символов). */
  before?: string;
  after?: string;
  /** Расхождение в последних сообщениях прошлого запроса — свежие вставки хода
   *  (пульс сюжета, подсказки) уходят из него на следующем: это нормально. */
  tail?: boolean;
  at: number;
}

type Msg = { role: string; content: unknown };

const asText = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c ?? ''));

let prev: { model: string; segs: string[]; labels: string[] } | null = null;
let last: PrefixReport | null = null;

const snippet = (s: string, i: number) => s.slice(Math.max(0, i - 30), i + 60).replace(/\s+/g, ' ').trim();

// Заголовок блока, внутри которого стоит конец текста: «== MEMORY ==», «TURN
// LENGTH (…)», «[STATE …]». Нужен, чтобы назвать виновника, а не «системная часть».
function blockHeader(upTo: string): string {
  const lines = upTo.split('\n');
  for (let j = lines.length - 1; j >= 0; j--) {
    const l = lines[j].trim();
    if (/^={2,}\s*\S/.test(l) || /^\[[A-Z][^\]]{3,}\]?/.test(l) || /^[A-Z][A-Z0-9 '’&/-]{3,}(\s*\(|:)/.test(l)) {
      return l.replace(/^=+\s*|\s*=+$/g, '').slice(0, 70);
    }
  }
  return '';
}

/** Запрос хода рассказчика: сравнить с прошлым и запомнить. */
export function probePrefix(model: string, messages: Msg[]): PrefixReport {
  const segs = messages.map((m) => `${m.role}\u0000${asText(m.content)}`);
  const labels = messages.map((m, i) => (m.role === 'system' && i === 0 ? 'системная часть (пресет, мир, персонажи…)' : `сообщение ${i + 1} (${m.role})`));
  // Тот же запрос ещё раз (повтор после ошибки, откат с потока) — это не новый ход.
  if (prev && last && prev.model === model && prev.segs.length === segs.length && prev.segs.every((x, i) => x === segs[i])) return last;
  const totalChars = segs.reduce((n, s) => n + s.length, 0);
  let sharedChars = 0;
  let where: string | undefined;
  let before: string | undefined;
  let after: string | undefined;
  let tail = false;
  if (prev && prev.model === model) {
    for (let i = 0; i < segs.length; i++) {
      const a = prev.segs[i];
      const b = segs[i];
      if (a === b) {
        sharedChars += b.length;
        continue;
      }
      let k = 0;
      if (a !== undefined) while (k < a.length && k < b.length && a[k] === b[k]) k++;
      sharedChars += k;
      where = labels[i];
      tail = i >= prev.segs.length - 2 && i > 0;
      // Сообщение просто дописано в конец (прошлый запрос короче) — это не поломка.
      if (a === undefined) where = undefined;
      else {
        // В системной части — какой именно блок: ближайший заголовок над местом.
        if (i === 0 && messages[0].role === 'system') {
          const head = blockHeader(b.slice(b.indexOf('\u0000') + 1, Math.max(0, k)));
          if (head) where = `системная часть, блок «${head}»`;
        }
        before = snippet(a.split('\u0000').slice(1).join('\u0000'), Math.max(0, k - a.indexOf('\u0000') - 1));
        after = snippet(b.split('\u0000').slice(1).join('\u0000'), Math.max(0, k - b.indexOf('\u0000') - 1));
      }
      break;
    }
  }
  prev = { model, segs, labels };
  last = { model, sharedChars, totalChars, where, before, after, tail, at: Date.now() };
  return last;
}

export function lastPrefixReport(): PrefixReport | null {
  return last;
}
