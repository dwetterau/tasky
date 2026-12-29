/** Keeps the most recently used `maxEntries` values. */
export function createLoadCache<Value>(maxEntries: number) {
  const entries = new Map<string, Value>();
  return {
    get(key: string): Value | undefined {
      const value = entries.get(key);
      if (value !== undefined) {
        entries.delete(key);
        entries.set(key, value);
      }
      return value;
    },
    set(key: string, value: Value) {
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > maxEntries) {
        entries.delete(entries.keys().next().value!);
      }
    },
    clear() {
      entries.clear();
    },
  };
}

export type CachedHistory<History> = {
  /** The date asked for; "" means from the beginning. */
  startDate: string;
  loadedAt: number;
  history: History;
};

/** A recent enough history that reaches at least as far back as `startDate`. */
export function findCachedHistory<History>(
  cached: CachedHistory<History> | undefined,
  startDate: string,
  loadedSince: number,
): History | null {
  return cached &&
    cached.startDate <= startDate &&
    cached.loadedAt >= loadedSince
    ? cached.history
    : null;
}
