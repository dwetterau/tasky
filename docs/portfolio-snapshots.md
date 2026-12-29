# Portfolio account snapshots

Tasky's portfolio sync reads every configured Airtable view in `Positions`,
deduplicates Position records by Airtable record ID, refreshes each non-empty
ticker once, and writes one snapshot per Investment Account per day.

Each Position must link to exactly one record through its `Account` field. The
linked records must live in the `Investment Accounts` table.

## Airtable setup

Create a table named `Account Snapshots` with these exact fields:

- `Name`: single line text (primary field)
- `Account`: link to another record in `Investment Accounts`
- `Date`: date
- `Snapshot JSON`: long text
- `Total Value`: currency or number
- `Total Cost Basis`: currency or number
- `Position Count`: number (integer)
- `Schema Version`: number (integer)

The Airtable token configured in Tasky needs record read/write access to this
table, plus read access to `Investment Accounts` and read/write access to
`Positions`.

Snapshot names are deterministic:

```text
<Investment Account record ID>:<YYYY-MM-DD>
```

Dates use the Tasky user's stored IANA timezone. If no user setting exists,
Tasky falls back to the homepage enrollment timezone and then UTC. Running sync
more than once on the same day updates the existing account/day rows. The JSON
payload preserves every raw Position record, including positions with the same
ticker and positions with an empty ticker (cash). It stores each Position's
record ID, ticker, name, quantity, cost basis, value, and prior market value
when available, along with account-level totals and a schema version.

The old `Price History` table is no longer read or written and can remain as
archival data.

## What a page load reads

Airtable stays the source of truth, but loads are served from Convex:

- `portfolioSnapshotArchive` holds one document per account and month, as
  compact text (`convex/lib/compactPositions.ts`): each holding is named once,
  and its share count and cost are written only on days they change. A sync
  adds its own snapshots; otherwise Airtable is asked for the last few days at
  most every six hours. After changing older snapshots in Airtable, run
  `portfolio:rebuildSnapshotCache`.
- `portfolioPositionViews` and `portfolioPositionRecords` hold each portfolio
  view's Positions for five minutes. The web page first shows whatever is
  stored, however old, then replaces it.
- `portfolioDailyCloses` holds the market closes from before an account's first
  snapshot (`convex/lib/dailyCloses.ts`). Those days are over, so each ticker is
  fetched once, from Alpaca or else Yahoo.
- The web page asks for history only when the chosen chart and range use it,
  and keeps what it has loaded while moving between portfolios. An open tab
  loads again only when the user comes back to it and the data is old. The
  phone loads a portfolio when it is opened.

When the archive is missing or in an older format, the first load starts a
rebuild in the background and reads from Airtable until that finishes, so
loads are slower for a minute or so.

Each load is recorded in `portfolioLoads` for 30 days: when, which client,
which portfolios, how far back, how long the server took, and the Airtable
requests and bytes it used. It holds no tickers or amounts. The
`readPortfolioLoads` MCP tool reads it. Live price polls are not recorded.

## Live 1D view

On the 1D horizon the portfolio page does not wait for the daily snapshot. It
polls `portfolioLive.getIntraday`, which reads Alpaca snapshots and 5-minute
bars for the tickers on screen and stores nothing. Share counts still come from
Airtable `Positions`; each holding is repriced at the latest trade and measured
from the previous close.

- Polling runs every 5 seconds while trades are arriving and the tab is
  visible, every two minutes otherwise, and stops in a
  background tab. Only the latest prices are fetched each time; the day's
  5-minute price path is fetched again every five minutes.
- Prices use Alpaca's IEX feed (the free plan), so they can differ by a few
  cents from the consolidated tape.
- Holdings Alpaca cannot price (cash, mutual funds) keep their snapshot value.
- If Alpaca is unreachable or returns nothing, the page falls back to the
  snapshot-based 1D figures.
- The latest price includes pre-market and after-hours trades, so 1D figures
  keep moving outside regular hours. Regular and extended hours come from
  Alpaca's market calendar, which also handles early-close days.

## Detailed 1W and 1M views

On the 1W and 1M horizons the "Over time" chart has two modes. "Snapshot" is
the daily-snapshot chart described above. "Detailed" (the default) is the same
view as live 1D, drawn across every trading day in the window from
`portfolioLive.getWindow`: 15-minute bars for a week, 30-minute bars for a
month, regular hours only, with trading days and early closes taken from
Alpaca's market calendar.

- Percent change follows price alone, measured from the close before the
  window. The total's percent weighs each move by what was held at the time.
- Dollar change is a running gain weighted by the shares actually held: each
  session's moves use that day's share count from the account snapshots, and
  the overnight gap into a session uses the previous day's. Buying or selling
  changes how much later moves count but is not itself a gain or loss.
- An account whose snapshots begin part-way through the window is not assumed
  to have been empty before. A position whose cost basis differs from its
  value on that first day by more than 2% was evidently owned earlier, so the
  account is older than its snapshots and everything in it counts for the whole
  window. Otherwise the account is new and counts from that day.
- Map, Bars and the header figures still use the snapshot baseline on these
  horizons, so their totals can differ slightly from the Detailed chart.

## Value change and return

On the 1W, 1M, 3M and YTD horizons the dollars beside a value are the change in
that value since the baseline snapshot, split into the part that came from
price and the part that came from shares bought or sold
(`convex/lib/portfolioAttribution.ts`). The return percent follows price alone,
so selling shares lowers the value but not the return.

The web page and the phone's map share one calculation
(`convex/lib/portfolioPeriod.ts`), so a holding reads the same in every
portfolio:

- A range starts on its real date, whatever the portfolio's own start date and
  however late an account began being recorded. An account that evidently
  existed before its first snapshot is taken to have held the same shares until
  then, at each day's market close. The page says so wherever it does this.
- A holding bought during the range is measured from when it was bought, and
  one that was not trading yet from its first close; the date is then shown.
  Returns never fall back to the gain since purchase. Splits are taken out.
- The portfolio's return is time-weighted: each step's price gain relative to
  what was held going into it, compounded. It includes holdings sold since.
- Holdings with no market price before their account's first snapshot, such as
  individual bonds, are not counted as money coming in. They are shown
  separately as first recorded.
- Total, and the phone's history chart, show only what was recorded.
- An account that skips days between two snapshots, such as one recorded
  monthly, keeps its last known positions for them, at that day's prices where
  another account has one.
- The 1D change multiplies the price move by today's shares, so trades since
  the last snapshot are not a gain. Cash is flat.
- Total leaves out positions with no cost basis entered, since their gain is
  unknown.

`convex/portfolioConsistency.test.ts` invents households at random and checks
that these figures agree with each other. Two cases cannot be told from
snapshots and are left out: a trade on the same day as a split, and a split
while a ticker was not held.

## Mutual funds

Mutual funds have no live price. Where one tracks the same index as an
exchange-traded fund (`src/lib/fundProxies.ts`), its price is estimated by
applying that fund's moves to the mutual fund's last known price, and it is
marked "≈" in the holdings table. Holdings with neither a live price nor a
stand-in keep their snapshot value.
