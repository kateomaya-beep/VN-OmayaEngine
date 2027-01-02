import JSZip from 'jszip';
import type { Project, SaveSlot } from '../shared/types';
import { getAssetBlob, putAsset, saveProject, listSaves, putSave } from './db';
import { uid } from '../shared/utils';
import { normalizeProject } from '../shared/factory';

// Export project as a single .zip: project.json + assets/<blobKey>.
// includeProgress=true также кладёт saves.json — все сохранения (автосейв + слоты):
// история, статусы, отношения, память, Game Master, календарь/события. Это ПОЛНЫЙ
// бэкап прохождения. Без прогресса — чистый проект «для новых игроков» / для шаринга.
export async function exportProjectZip(
  project: Project,
  opts: { includeProgress?: boolean } = {}
): Promise<Blob> {
  const zip = new JSZip();
  // Словарик — личное, как и сохранения: чужим вместе с историей не отдаём.
  zip.file('project.json', JSON.stringify(opts.includeProgress ? project : { ...project, dictionary: undefined }, null, 2));
  const assetsFolder = zip.folder('assets')!;
  for (const asset of project.assets) {
    const blob = await getAssetBlob(asset.blobKey);
    if (blob) assetsFolder.file(asset.blobKey, blob);
  }
  if (opts.includeProgress) {
    const saves = await listSaves(project.id);
    if (saves.length) zip.file('saves.json', JSON.stringify(saves, null, 2));
  }
  return zip.generateAsync({ type: 'blob' });
}

// Сколько сохранений у проекта (для подписи в окне экспорта).
export async function countSaves(projectId: string): Promise<number> {
  return (await listSaves(projectId)).length;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface ImportResult {
  project: Project;
  warnings: string[];
}

// Лёгкая проверка целостности перед импортом «чужого» проекта (см. CR v2 §L.5):
// отличаем «это вообще не наш проект» от «наш, но нормализация что-то дочинила».
function looksLikeProjectJson(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return 'meta' in r && 'characters' in r && 'assets' in r && 'aiConfig' in r;
}

// Import: reads zip, re-keys ids to avoid collisions, stores blobs + project.
// keepId — для возврата из архива: тот же id проекта и те же ключи блобов, чтобы
// на проект продолжали указывать снимки мира, отметки и прочие ссылки по id.
export async function importProjectZip(file: File, opts: { keepId?: boolean } = {}): Promise<ImportResult> {
  // Ранняя диагностика частых проблем переноса (пустой/битый файл, не .zip).
  if (!file || file.size === 0) {
    throw new Error(
      `Файл пустой (0 байт)${file?.name ? ` — «${file.name}»` : ''}. ` +
        'Похоже, при переносе бэкап не докачался. Скачайте .zip заново и повторите.'
    );
  }

  // Считываем содержимое СРАЗУ в память. На Android ссылка на файл часто
  // «протухает» до чтения (NotFoundError: "...could not be found at the time an
  // operation was processed") — особенно если .zip выбран из Telegram/облака/кэша.
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch (e) {
    const err = e as Error;
    if (err.name === 'NotFoundError' || /could not be found|not be found/i.test(err.message)) {
      throw new Error(
        `Файл «${file.name}» стал недоступен во время чтения. На Android так бывает, когда .zip ` +
          'открыт прямо из Telegram/облака/кэша. Сохраните файл в «Загрузки» (Downloads) через ' +
          'файловый менеджер и выберите его оттуда.'
      );
    }
    throw new Error('Не удалось прочитать файл «' + file.name + '»: ' + err.message);
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (e) {
    throw new Error(
      `Не удалось открыть архив «${file.name}» (${Math.round(file.size / 1024)} КБ) — ` +
        'файл повреждён или это не .zip (мессенджеры/облако иногда портят файл). ' +
        'Скачайте бэкап заново и импортируйте. [' + (e as Error).message + ']'
    );
  }

  const projFile = zip.file('project.json');
  if (!projFile) {
    const names = Object.keys(zip.files).slice(0, 8).join(', ') || 'пусто';
    throw new Error(
      'В архиве нет project.json — это не экспорт VN Studio. ' +
        `Внутри: ${names}. Экспортируйте проект через «Экспорт» и импортируйте именно этот .zip.`
    );
  }
  const raw = await projFile.async('string');

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error('project.json повреждён (невалидный JSON): ' + (e as Error).message);
  }
  if (!looksLikeProjectJson(parsed)) {
    throw new Error('project.json не похож на проект VN Studio (нет ожидаемых полей).');
  }

  const project = normalizeProject(parsed);
  const warnings: string[] = [];

  // Re-key project id + blobKeys so imports never clobber existing data.
  const newProjectId = opts.keepId ? project.id : uid('proj');
  for (const asset of project.assets) {
    const oldKey = asset.blobKey;
    const newKey = opts.keepId ? oldKey : uid('blob');
    const entry = zip.file(`assets/${oldKey}`);
    if (entry) {
      try {
        const blob = await entry.async('blob');
        const typed = asset.mime ? new Blob([blob], { type: asset.mime }) : blob;
        await putAsset(newKey, typed);
      } catch (e) {
        // Обычно — переполнение хранилища браузера на новом устройстве. Не роняем
        // весь импорт: проект встанет, а недостающие ассеты можно догрузить.
        const msg = (e as Error).name === 'QuotaExceededError' || /quota/i.test((e as Error).message)
          ? 'не хватило места в браузере'
          : (e as Error).message;
        warnings.push(`Ассет «${asset.name}» не сохранён (${msg}).`);
      }
    } else {
      warnings.push(`Ассет «${asset.name}» — файл в архиве не найден, ссылка будет пустой.`);
    }
    asset.blobKey = newKey;
  }

  project.id = newProjectId;
  if (!opts.keepId) {
    project.createdAt = Date.now();
    project.updatedAt = Date.now();
  }
  await saveProject(project);

  // Прогресс (если в архиве есть saves.json). Внутренние ссылки RuntimeState — на
  // asset.id / character.id, которые при импорте НЕ перекеиваются, поэтому сейвы
  // остаются валидными; перекеиваем только projectId и ключ сейва.
  const savesFile = zip.file('saves.json');
  if (savesFile) {
    try {
      const rawSaves = JSON.parse(await savesFile.async('string'));
      if (Array.isArray(rawSaves)) {
        let imported = 0;
        for (const s of rawSaves as SaveSlot[]) {
          if (!s || typeof s.slot !== 'number' || !s.state) continue;
          await putSave({
            slot: s.slot,
            projectId: newProjectId,
            savedAt: typeof s.savedAt === 'number' ? s.savedAt : Date.now(),
            title: typeof s.title === 'string' ? s.title : `Импорт · слот ${s.slot}`,
            state: s.state,
            // Метаданные прохождений (Batch 5.2) переносим как есть. Без них импорт
            // бэкапа схлопывал ВСЕ прохождения в одно «Прежнее», автоснимки
            // превращались в чекпоинты, а «Продолжить» подхватывало не ту ветку —
            // то есть перенос на другое устройство терял разделение историй.
            kind: s.kind,
            playthroughId: s.playthroughId,
            playthroughLabel: s.playthroughLabel,
            playthroughCreatedAt: s.playthroughCreatedAt,
            checkpointId: s.checkpointId,
            parentCheckpointId: s.parentCheckpointId,
            branchName: s.branchName,
          });
          imported++;
        }
        if (imported) warnings.push(`Импортирован прогресс: сохранений — ${imported}.`);
      }
    } catch {
      warnings.push('Не удалось прочитать сохранения из архива — импортирован только проект.');
    }
  }

  return { project, warnings };
}
