import { expect, it } from "vitest";
import { createLoadCache, findCachedHistory } from "./portfolioLoadCache";

it("forgets the least recently used value first", () => {
  const cache = createLoadCache<number>(2);
  cache.set("a", 1);
  cache.set("b", 2);
  cache.get("a");
  cache.set("c", 3);
  expect(cache.get("a")).toBe(1);
  expect(cache.get("b")).toBeUndefined();
  expect(cache.get("c")).toBe(3);
});

it("reuses a history only when it is recent and reaches far enough back", () => {
  const cached = { startDate: "2026-03-01", loadedAt: 100, history: "h" };
  expect(findCachedHistory(cached, "2026-03-15", 50)).toBe("h");
  expect(findCachedHistory(cached, "2026-02-01", 50)).toBeNull();
  expect(findCachedHistory(cached, "", 50)).toBeNull();
  expect(findCachedHistory(cached, "2026-03-15", 101)).toBeNull();
  expect(
    findCachedHistory({ ...cached, startDate: "" }, "2020-01-01", 50),
  ).toBe("h");
  expect(findCachedHistory(undefined, "", 0)).toBeNull();
});
