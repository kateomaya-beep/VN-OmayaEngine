import { usePlayerStore } from '../player/playerStore';
import { useProjectStore } from '../constructor/projectStore';
import { usePresetSettings } from '../../ai/presetSettings';
import { storyLanguage, type StoryLanguage } from '../../ai/storyLanguage';
import type { Project } from '../../shared/types';

/** История, открытая сейчас в игре или в конструкторе: язык принадлежит ей. */
export function useOpenStory(): { project: Project; set: (lang: StoryLanguage) => void } | null {
  const played = usePlayerStore((s) => s.project);
  const edited = useProjectStore((s) => s.project);
  const at = location.hash;
  if (played && at.includes(`/play/${played.id}`))
    return { project: played, set: (l) => void usePlayerStore.getState().patchProject((p) => void (p.storyLanguage = l)) };
  if (edited && at.includes(`/project/${edited.id}`)) return { project: edited, set: (l) => useProjectStore.getState().update((p) => void (p.storyLanguage = l)) };
  return null;
}

export function StoryLanguageField() {
  const story = useOpenStory();
  const cfg = usePresetSettings((s) => s.settings);
  const patch = usePresetSettings((s) => s.patch);
  const now = story ? storyLanguage(story.project, cfg) : cfg.newStoryLanguage ?? cfg.narrativeLanguage;
  return (
    <div className="nf-story-lang">
      <label className="label">{story ? `Язык истории «${story.project.meta.title}»` : 'Язык новых историй'}</label>
      <div className="flex gap-2">
        {(['ru', 'en'] as const).map((l) => (
          <button
            key={l}
            className={`chip !px-3 !py-1.5 ${now === l ? 'bg-accent2 text-white' : ''}`}
            aria-pressed={now === l}
            onClick={() => (story ? story.set(l) : patch({ newStoryLanguage: l }))}
          >
            {l === 'ru' ? 'Русский' : 'English'}
          </button>
        ))}
      </div>
      <p className="text-[11px] text-gray-500 mt-1">
        {story
          ? 'Только для этой истории, действует со следующего хода. Остальные не меняются.'
          : 'Начатые истории не меняются: у каждой язык свой, он переключается здесь же, когда история открыта.'}
        {now === 'en' &&
          ' Русские правила языка в блоках заменяются английскими при отправке, сами блоки остаются как были. В РП: нажмите на слово в тексте рассказчика, чтобы увидеть перевод.'}
      </p>
    </div>
  );
}
