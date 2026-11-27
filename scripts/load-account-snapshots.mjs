#!/usr/bin/env node
/**
 * Loads prepared account snapshot records into Airtable.
 *
 *   node scripts/load-account-snapshots.mjs <baseId> <records.json> [--write]
 *        [--replace-source <source>]
 *
 * records.json is an array of { fields } objects keyed by field name or id,
 * one per account and day, each with a unique Name ("<accountId>:<date>").
 * A record whose Name already exists is skipped, so a run can be repeated.
 * Without --write nothing is created; the script only reports what it would do.
 *
 * --replace-source also overwrites stored records whose Snapshot JSON carries
 * that "source" (an earlier backfill), and no others: a snapshot the daily
 * sync captured has no source and is never touched.
 *
 * The token is read from AIRTABLE_BACKFILL_TOKEN, in the environment or in
 * .env.local. It needs read and write access to the base.
 */
import { readFileSync } from "node:fs";

const TABLE = "Account Snapshots";
const NAME_FIELD = "Name";
const BATCH = 10;
const THROTTLE_MS = 220;

const [baseId, file, ...flags] = process.argv.slice(2);
const write = flags.includes("--write");
const replaceSource = flags.includes("--replace-source")
  ? flags[flags.indexOf("--replace-source") + 1]
  : null;
if (!baseId || !file) {
  console.error("usage: load-account-snapshots.mjs <baseId> <records.json> [--write]");
  process.exit(2);
}

function readToken() {
  if (process.env.AIRTABLE_BACKFILL_TOKEN) return process.env.AIRTABLE_BACKFILL_TOKEN;
  try {
    const line = readFileSync(".env.local", "utf8")
      .split("\n")
      .find((entry) => entry.startsWith("AIRTABLE_BACKFILL_TOKEN="));
    return line?.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
  } catch {
    return undefined;
  }
}
const token = readToken();
if (!token) {
  console.error("AIRTABLE_BACKFILL_TOKEN is not set");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tableUrl = `https://api.airtable.com/v0/${baseId}/${encodeURIComponent(TABLE)}`;

async function request(url, init = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });
    if (response.status === 429 && attempt < 5) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    const body = await response.json();
    if (!response.ok) {
      throw new Error(
        `Airtable ${response.status}: ${body?.error?.message ?? body?.error?.type ?? "request failed"}`,
      );
    }
    return body;
  }
}

/** Every stored snapshot, keyed by Name. Duplicates keep the first seen. */
async function fetchExisting(fields) {
  const byName = new Map();
  let offset;
  do {
    const params = new URLSearchParams({ pageSize: "100", returnFieldsByFieldId: "true" });
    for (const field of fields) params.append("fields[]", field);
    if (offset) params.set("offset", offset);
    const page = await request(`${tableUrl}?${params}`);
    for (const record of page.records) {
      const name = record.fields[fields[0]];
      if (typeof name === "string" && !byName.has(name)) byName.set(name, record);
    }
    offset = page.offset;
    await sleep(THROTTLE_MS);
  } while (offset);
  return byName;
}

const records = JSON.parse(readFileSync(file, "utf8"));
const fieldKeys = Object.keys(records[0]?.fields ?? {});
const usesFieldIds = fieldKeys.every((key) => /^fld[A-Za-z0-9]{14}$/.test(key));
if (!usesFieldIds) {
  console.error("records must be keyed by field id so they can be compared after loading");
  process.exit(2);
}
// The Name field is the first key of every prepared record.
const nameKey = fieldKeys[0];
const names = records.map((record) => record.fields[nameKey]);
if (new Set(names).size !== names.length) {
  console.error(`records.json repeats a ${NAME_FIELD}`);
  process.exit(2);
}

const jsonKey = fieldKeys.find(
  (key) => typeof records[0].fields[key] === "string" && records[0].fields[key].startsWith("{"),
);
const existing = await fetchExisting(replaceSource ? [nameKey, jsonKey] : [nameKey]);
const missing = records.filter((record) => !existing.has(record.fields[nameKey]));
const sourceOf = (stored) => {
  try {
    return JSON.parse(stored.fields[jsonKey] ?? "null")?.source ?? null;
  } catch {
    return null;
  }
};
const replacements = replaceSource
  ? records.flatMap((record) => {
      const stored = existing.get(record.fields[nameKey]);
      return stored && sourceOf(stored) === replaceSource
        ? [{ id: stored.id, fields: record.fields }]
        : [];
    })
  : [];
const untouched = records.length - missing.length - replacements.length;
console.log(
  `${records.length} prepared: ${missing.length} to create, ${replacements.length} to replace, ${untouched} already stored and left alone`,
);
if (!write) {
  console.log("dry run: pass --write to create them");
  process.exit(0);
}

let created = 0;
for (let index = 0; index < missing.length; index += BATCH) {
  const batch = missing.slice(index, index + BATCH);
  const result = await request(tableUrl, {
    method: "POST",
    body: JSON.stringify({ records: batch, returnFieldsByFieldId: true }),
  });
  created += result.records.length;
  await sleep(THROTTLE_MS);
}
console.log(`created ${created}`);

let replaced = 0;
for (let index = 0; index < replacements.length; index += BATCH) {
  const result = await request(tableUrl, {
    method: "PATCH",
    body: JSON.stringify({
      records: replacements.slice(index, index + BATCH),
      returnFieldsByFieldId: true,
    }),
  });
  replaced += result.records.length;
  await sleep(THROTTLE_MS);
}
if (replaceSource) console.log(`replaced ${replaced}`);

// Read everything back and compare each prepared record with what is stored.
const stored = await fetchExisting(fieldKeys);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const written = new Set(
  [...missing, ...replacements.map((entry) => ({ fields: entry.fields }))].map(
    (record) => record.fields[nameKey],
  ),
);
let matched = 0;
for (const record of records.filter((entry) => written.has(entry.fields[nameKey]))) {
  const found = stored.get(record.fields[nameKey]);
  const ok =
    found !== undefined &&
    fieldKeys.every((key) => {
      const want = record.fields[key];
      const got = found.fields[key];
      if (typeof want === "string" && want.startsWith("{")) {
        return same(JSON.parse(want), JSON.parse(got ?? "null"));
      }
      return same(want, got);
    });
  if (ok) matched += 1;
  else console.log(`MISMATCH ${record.fields[nameKey]}`);
}
console.log(`verified ${matched} of ${written.size} written`);
process.exit(matched === written.size ? 0 : 1);
