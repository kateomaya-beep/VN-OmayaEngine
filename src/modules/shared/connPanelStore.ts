import { create } from 'zustand';

// Розетка («Подключение к ИИ») открывается отовсюду и сразу на нужном разделе:
// подключения живут только в ней, а из Game Master, студии и пресета на неё ведёт
// кнопка «настроить в розетке».
export type ConnSection = 'main' | 'standin' | 'assistant' | 'english' | 'summary' | 'images' | 'embeddings' | 'assets';

interface ConnPanelStore {
  open: boolean;
  section: ConnSection;
  show: (section?: ConnSection) => void;
  setSection: (section: ConnSection) => void;
  close: () => void;
}

export const useConnPanel = create<ConnPanelStore>((set) => ({
  open: false,
  section: 'main',
  show: (section) => set((s) => ({ open: true, section: section ?? s.section })),
  setSection: (section) => set({ section }),
  close: () => set({ open: false }),
}));
