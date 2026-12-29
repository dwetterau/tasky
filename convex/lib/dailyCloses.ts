/**
 * Market closes for the weeks before an account's first snapshot, stored as
 * one number per weekday. Every close in a series shares one split basis.
 */
export type DailyCloses = {
  /** First weekday covered. */
  from: string;
  /** Last day covered. */
  through: string;
  /** One per weekday from `from`; 0 before the first known price. */
  closes: number[];
};

const DAY_MS = 86_400_000;

function dayOf(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / DAY_MS);
}

function isWeekday(day: number): boolean {
  // Day 0 (1970-01-01) was a Thursday.
  const weekday = (day + 4) % 7;
  return weekday !== 0 && weekday !== 6;
}

/** Weekdays from `from` to `through`, both included. */
export function weekdays(from: string, through: string): string[] {
  const dates: string[] = [];
  for (let day = dayOf(from); day <= dayOf(through); day += 1) {
    if (isWeekday(day)) {
      dates.push(new Date(day * DAY_MS).toISOString().slice(0, 10));
    }
  }
  return dates;
}

/** Holidays and days without a trade keep the close before them. */
export function toDailyCloses(
  bars: Array<{ date: string; close: number }>,
  from: string,
  through: string,
): DailyCloses {
  const sorted = [...bars]
    .filter((bar) => Number.isFinite(bar.close) && bar.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  const dates = weekdays(from, through);
  let next = 0;
  let close = 0;
  const closes = dates.map((date) => {
    while (next < sorted.length && sorted[next]!.date <= date) {
      close = sorted[next]!.close;
      next += 1;
    }
    return close;
  });
  return { from: dates[0] ?? from, through, closes };
}

/** The last close on or before `date`, or null when none is known. */
export function closeOn(series: DailyCloses, date: string): number | null {
  if (date < series.from) return null;
  const start = dayOf(series.from);
  const end = dayOf(date);
  const weeks = Math.floor((end - start) / 7);
  let index = weeks * 5;
  for (let day = start + weeks * 7 + 1; day <= end; day += 1) {
    if (isWeekday(day)) index += 1;
  }
  const close = series.closes[Math.min(index, series.closes.length - 1)];
  return close ? close : null;
}
