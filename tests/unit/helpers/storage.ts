/** `localStorage` as the browser's, kept in memory. */
export function memoryStorage(entries: Record<string, string> = {}): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const items = new Map(Object.entries(entries));
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}
