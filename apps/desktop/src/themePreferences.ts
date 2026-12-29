const keys = [
  "t3code:theme",
  "t3code:theme-follow-system",
  "t3code:theme-appearance-mode",
  "t3code:theme-halves:v1",
  "t3code:theme-style:v1",
  "t3code:theme-setting-overrides:v1",
  "t3code:themes:v1",
  "t3code:legacy-visual-settings-migrated:v1",
];

type Preferences = Readonly<Record<string, string>>;

export function restoreThemePreferences(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  saved: Preferences | null,
  save: (preferences: Preferences) => Promise<void>,
) {
  if (saved) {
    for (const key of keys) {
      const value = saved[key] ?? null;
      if (storage.getItem(key) === value) continue;
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    }
  }

  let last = saved;
  function sync() {
    const next: Record<string, string> = {};
    let changed = false;
    for (const key of keys) {
      const value = storage.getItem(key);
      if (value !== null) next[key] = value;
      if (value !== (last?.[key] ?? null)) changed = true;
    }
    if (!changed) return;
    last = next;
    void save(next).catch((error) => {
      if (last === next) last = null;
      globalThis.reportError(error);
    });
  }
  if (!saved) sync();
  return sync;
}
