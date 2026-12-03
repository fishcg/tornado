import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { api } from "@/api/client";
import { prefetchImages } from "@/cache/imageCache";

const STORAGE_KEY = "@tornado_avatars_cache_v1";

type Avatars = Record<string, string>; // mood -> url

type State = {
  byChar: Record<string, Avatars>; // characterName -> Avatars
  loadingChar: string | null;
  hydrated: boolean;
  hydrate: () => Promise<void>;
  load: (charName: string) => Promise<Avatars | null>;
  setOne: (charName: string, mood: string, url: string) => void;
  pick: (charName: string, mood: string) => string | null;
};

function persistAvatars(byChar: Record<string, Avatars>) {
  AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(byChar)).catch(() => {});
}

export const useAvatars = create<State>((set, get) => ({
  byChar: {},
  loadingChar: null,
  hydrated: false,

  hydrate: async () => {
    if (get().hydrated) return;
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          set((cur) => ({ byChar: { ...parsed, ...cur.byChar }, hydrated: true }));
          const urls: string[] = [];
          for (const moods of Object.values(parsed as Record<string, Avatars>)) {
            if (moods && typeof moods === "object") urls.push(...Object.values(moods));
          }
          prefetchImages(urls);
          return;
        }
      }
    } catch {}
    set({ hydrated: true });
  },

  load: async (charName) => {
    if (!charName) return null;
    if (get().loadingChar === charName) return get().byChar[charName] || null;
    set({ loadingChar: charName });
    try {
      const r = await api<{ character: string; avatars: Avatars; stale: boolean }>("GET", "/avatars");
      if (r.character !== charName) {
        set({ loadingChar: null });
        return null;
      }
      const nextByChar = { ...get().byChar, [charName]: r.avatars };
      set({ byChar: nextByChar, loadingChar: null });
      persistAvatars(nextByChar);
      prefetchImages(Object.values(r.avatars || {}));
      return r.avatars;
    } catch {
      set({ loadingChar: null });
      return get().byChar[charName] || null;
    }
  },

  setOne: (charName, mood, url) => {
    const cur = get().byChar;
    const nextChar = { ...(cur[charName] || {}), [mood]: url };
    const nextByChar = { ...cur, [charName]: nextChar };
    set({ byChar: nextByChar });
    persistAvatars(nextByChar);
    prefetchImages([url]);
  },

  pick: (charName, mood) => {
    const m = get().byChar[charName] || {};
    if (mood && mood !== "neutral" && m[mood]) return m[mood];
    return m["neutral"] || m[mood] || Object.values(m)[0] || null;
  },
}));
