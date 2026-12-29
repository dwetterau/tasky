import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
const crons = cronJobs();
crons.interval(
  "dispatch homepage exports",
  { minutes: 1 },
  internal.homepage.dispatch,
  {},
);
crons.daily(
  "sync portfolio prices",
  { hourUTC: 22, minuteUTC: 15 },
  internal.portfolioSync.dispatchDaily,
  {},
);
crons.hourly(
  "clean MCP refresh claims",
  { minuteUTC: 40 },
  internal.mcpAuth.cleanup,
  {},
);
crons.weekly(
  "prune unused MCP clients",
  { dayOfWeek: "sunday", hourUTC: 22, minuteUTC: 40 },
  internal.mcpAuth.pruneClients,
  {},
);
crons.daily(
  "sync journals",
  { hourUTC: 9, minuteUTC: 15 },
  internal.journalImport.dispatch,
  {},
);
crons.daily(
  "clean webhook deliveries",
  { hourUTC: 8, minuteUTC: 50 },
  internal.webhookForwards.cleanupDeliveries,
  {},
);
crons.daily(
  "clean Ask Claude history",
  { hourUTC: 8, minuteUTC: 55 },
  internal.askClaude.cleanup,
  {},
);
crons.daily(
  "clean portfolio load records",
  { hourUTC: 9, minuteUTC: 0 },
  internal.portfolio.cleanupLoads,
  {},
);
export default crons;
