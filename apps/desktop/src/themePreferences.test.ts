import { assert, it } from "@effect/vitest";
import { restoreThemePreferences } from "./themePreferences.ts";

it("restores the selected theme after storage loss and preserves explicit resets", () => {
  const items = new Map([
    ["t3code:theme", "custom"],
    ["t3code:theme-halves:v1", "{}"],
    ["other", "ignore"],
  ]);
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
  const writes: Readonly<Record<string, string>>[] = [];
  const save = async (value: Readonly<Record<string, string>>) => {
    writes.push(value);
  };
  const sync = restoreThemePreferences(storage, null, save);
  items.delete("t3code:theme-halves:v1");
  sync();
  sync();
  assert.deepEqual(writes, [
    { "t3code:theme": "custom", "t3code:theme-halves:v1": "{}" },
    { "t3code:theme": "custom" },
  ]);
  items.clear();
  restoreThemePreferences(storage, writes[1]!, save);
  assert.deepEqual(Object.fromEntries(items), { "t3code:theme": "custom" });
});
