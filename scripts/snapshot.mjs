// Builds the static snapshot in data/ that the app reads before asking archive.org.
// Shows from 1965–1995 don't change, but new tapes are still uploaded and download counts move,
// so .github/workflows/snapshot.yml runs this weekly and commits whatever changed.
//
//   node scripts/snapshot.mjs
//
// Writes:
//   data/index.json        { version, counts: { gd: { "1977": 60, … }, jg: { … } } }  (shows per year, for the wall)
//   data/<band>/<year>.json  that band's year: archive.org search docs, trimmed to the fields the app uses
//   data/days/<MM-DD>.json   { gd: [docs], jg: [docs] }: every year's docs for that day (the On This Day box)
//
// The app and scripts/pages.mjs group the docs into shows (groupByShow in shows.js), so grouping lives in one place.
// Node 18+; no dependencies.

import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// keep in step with ARTISTS in app.js
const BANDS = {
  gd: { query: "collection:GratefulDead", first: 1965, last: 1995 },
  jg: { query: 'creator:"Jerry Garcia" AND collection:taperssection', first: 1970, last: 1995 },
};
const FIELDS = ["identifier", "date", "title", "venue", "coverage", "downloads", "avg_rating"];
const ROWS = 10000; // per year; the busiest year has far fewer
const OUT = join(fileURLToPath(new URL("..", import.meta.url)), "data");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function search(q) {
  const params = new URLSearchParams({ q, rows: String(ROWS), output: "json" });
  FIELDS.forEach((f) => params.append("fl[]", f));
  params.append("sort[]", "date asc");
  const url = `https://archive.org/advancedsearch.php?${params}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "jerrytapes-snapshot/1.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { response } = await res.json();
      if (response.numFound > ROWS) throw new Error(`${response.numFound} results, more than ${ROWS}`);
      return response.docs || [];
    } catch (err) {
      if (attempt >= 5) throw new Error(`${q}: ${err.message}`);
      await sleep(2000 * 2 ** attempt);
    }
  }
}

// only what groupByShow reads; empty fields dropped. The title is only read for a missing venue or location.
function trim(d) {
  if (!d.identifier || !d.date) return null;
  const out = { identifier: d.identifier, date: String(d.date).slice(0, 10) };
  const str = (v) => (Array.isArray(v) ? v[0] : v) || "";
  if (str(d.venue)) out.venue = String(str(d.venue)).trim();
  if (str(d.coverage)) out.coverage = String(str(d.coverage)).trim();
  if (!(out.venue && out.coverage) && str(d.title)) out.title = String(str(d.title)).trim();
  if (d.downloads) out.downloads = d.downloads;
  if (d.avg_rating) out.avg_rating = d.avg_rating;
  return out;
}

const byDateThenId = (a, b) => a.date.localeCompare(b.date) || a.identifier.localeCompare(b.identifier);

// one doc per line, so the weekly commit's diff shows which tapes changed
const lines = (docs) => (docs.length ? `[\n${docs.map((d) => JSON.stringify(d)).join(",\n")}\n]\n` : "[]\n");

async function main() {
  const years = {}; // band -> year -> docs
  const jobs = [];
  for (const [band, b] of Object.entries(BANDS)) {
    years[band] = {};
    for (let y = b.first; y <= b.last; y++) jobs.push([band, y]);
  }
  // a few at a time, to be polite to archive.org
  const worker = async () => {
    while (jobs.length) {
      const [band, y] = jobs.shift();
      const docs = (await search(`${BANDS[band].query} AND year:${y}`)).map(trim).filter(Boolean).sort(byDateThenId);
      years[band][y] = docs;
      console.log(`${band} ${y}: ${docs.length} recordings`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  // every file, by path under data/
  const files = new Map();
  const counts = {};
  // every day of the year gets a file, even with no shows, so the app never has to ask archive.org
  const days = {}; // "MM-DD" -> { gd: [], jg: [] }
  for (let d = new Date(Date.UTC(2000, 0, 1)); d.getUTCFullYear() === 2000; d.setUTCDate(d.getUTCDate() + 1)) {
    days[d.toISOString().slice(5, 10)] = Object.fromEntries(Object.keys(BANDS).map((band) => [band, []])); // 2000 has Feb 29
  }
  for (const band of Object.keys(BANDS)) {
    counts[band] = {};
    for (const [y, docs] of Object.entries(years[band])) {
      files.set(`${band}/${y}.json`, lines(docs));
      counts[band][y] = new Set(docs.map((d) => d.date)).size; // shows, not recordings
      for (const d of docs) {
        const md = d.date.slice(5, 10);
        if (days[md]) days[md][band].push(d); // skips "1966-00-00" and the like
      }
    }
  }
  for (const md of Object.keys(days).sort()) {
    const body = Object.entries(days[md]).map(([band, docs]) => `"${band}": ${lines(docs.sort(byDateThenId)).trimEnd()}`);
    files.set(`days/${md}.json`, `{\n${body.join(",\n")}\n}\n`);
  }
  // The version is a hash of the data, not a date, so a week with no changes commits nothing.
  // The app adds it to every data URL, so browsers never mix an old file with a new index.
  const hash = createHash("sha256");
  for (const [path, body] of [...files].sort(([a], [b]) => a.localeCompare(b))) hash.update(path).update(body);
  const index = { version: hash.digest("hex").slice(0, 12), counts };

  // rebuild data/ from scratch so nothing stale is left behind
  await rm(OUT, { recursive: true, force: true });
  for (const [path, body] of files) {
    await mkdir(dirname(join(OUT, path)), { recursive: true });
    await writeFile(join(OUT, path), body);
  }
  await writeFile(join(OUT, "index.json"), JSON.stringify(index, null, 2) + "\n");
  console.log(`Wrote ${files.size + 1} files to data/ (version ${index.version}).`);
}

main().catch((err) => { console.error(err); process.exit(1); });
