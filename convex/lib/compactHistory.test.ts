import { expect, it } from "vitest";
import { decodeHistory, encodeHistory, type HistoryPoint } from "./compactHistory";

it("round-trips holdings that change, leave and come back", () => {
  const alpha = { ticker: "AAA", name: "Alpha", costBasis: 80 };
  const cash = {
    ticker: "",
    name: "Cash",
    quantity: 0,
    value: 50,
    costBasis: 50,
  };
  const points: HistoryPoint[] = [
    {
      date: "2026-03-02",
      totalValue: 150,
      totalCostBasis: 130,
      holdings: [{ ...alpha, quantity: 10, value: 100 }, cash],
      untracked: [{ ticker: "BBB", quantity: 2 }],
    },
    {
      date: "2026-03-03",
      totalValue: 50,
      totalCostBasis: 50,
      holdings: [cash],
    },
    {
      date: "2026-03-04",
      totalValue: 160,
      totalCostBasis: 130,
      holdings: [cash, { ...alpha, quantity: 10, value: 110 }],
    },
  ];
  expect(decodeHistory(encodeHistory(points))).toEqual(points);
  expect(decodeHistory(encodeHistory([]))).toEqual([]);
});
