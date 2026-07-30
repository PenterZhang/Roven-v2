import { create } from 'zustand'

type SettingsIntent = 'imessage-contact'

interface UIState {
  settingsOpen: boolean
  settingsIntent: SettingsIntent | null
  openSettings: () => void
  openIMessageContactSettings: () => void
  toggleSettings: () => void
  closeSettings: () => void
  clearSettingsIntent: () => void
}

export const useUIStore = create<UIState>((set) => ({
  settingsOpen: false,
  settingsIntent: null,
  openSettings: () => set({ settingsOpen: true, settingsIntent: null }),
  openIMessageContactSettings: () => set({ settingsOpen: true, settingsIntent: 'imessage-contact' }),
  toggleSettings: () => set((s) => ({
    settingsOpen: !s.settingsOpen,
    settingsIntent: null,
  })),
  closeSettings: () => set({ settingsOpen: false, settingsIntent: null }),
  clearSettingsIntent: () => set({ settingsIntent: null }),
}))
