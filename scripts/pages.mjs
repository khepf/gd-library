// Writes a plain HTML page for every show, year and band, plus sitemap.xml, from the snapshot in data/.
// The app's own addresses come after a "#", which search engines and link previews never see.
//
//   node scripts/pages.mjs        (after scripts/snapshot.mjs; the weekly GitHub Action runs both)
//
// Writes gd/ and jg/ (both rebuilt from scratch) and sitemap.xml. Play counts and ratings are left out,
// so a page only changes when its show does. Node 18+; no dependencies.

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "../shows.js"; // sets globalThis.JerryShows

const { groupByShow, lineupOn, hasPage } = globalThis.JerryShows;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SITE = "https://jerrytapes.net";
const BANDS = { gd: "Grateful Dead", jg: "Jerry Garcia" };
const TYPES = { SBD: "soundboard", AUD: "audience", MTX: "matrix", FM: "FM broadcast" };

// venues, places and identifiers are typed in by archive.org's uploaders, so everything is escaped
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, word) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
const longDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
const weekday = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long" });
const known = (s) => (/^(unknown|various)\b/i.test(s) ? "" : s);
const where = (show) => [known(show.venue), known(show.location)].filter(Boolean).join(", ");
const deck = (band, show, id) => `/#/${band}/${show.date.slice(0, 4)}/${show.date}${id ? `/${encodeURIComponent(id)}` : ""}`;

// who's on the tape: for Garcia, the side project if every recording agrees on one
function actName(band, show) {
  if (band === "gd") return BANDS.gd;
  const names = new Set(show.recordings.map((r) => r.project.name));
  const [name] = names;
  return names.size === 1 && name !== "Interview" ? name : BANDS.jg;
}

function page({ path, title, description, crumbs, body }) {
  const url = SITE + path;
  const trail = [["Jerry Tapes", "/"], ...crumbs];
  const ld = {
    "@context": "https://schema.org", "@type": "BreadcrumbList",
    itemListElement: trail.map(([name, href], i) => ({ "@type": "ListItem", position: i + 1, name, item: SITE + href })),
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<script src="/show.js"></script>
<title>${esc(title)} | Jerry Tapes</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${url}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Jerry Tapes">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${SITE}/og-image.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Permanent+Marker&amp;display=swap">
<link rel="stylesheet" href="/show.css">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
</head>
<body>
<a class="logo" href="/">Jerry Tapes</a>
<main>
<nav class="crumbs" aria-label="Breadcrumb">${trail.slice(0, -1).map(([name, href]) => `<a href="${href}">${esc(name)}</a>`).join(" › ")}</nav>
${body}
</main>
<footer>Recordings courtesy of the <a href="https://archive.org">Internet Archive</a>. · <a href="/privacy.html">Privacy Policy</a></footer>
</body>
</html>
`;
}

const link = (band, s, text) => `<a href="/${band}/${s.date}/">${text}</a>`;
const list = (items) => `<ul>\n${items.map((i) => `<li>${i}</li>`).join("\n")}\n</ul>`;

function showPage(band, show, i, shows, related) {
  const act = actName(band, show), date = longDate(show.date), at = where(show), year = show.date.slice(0, 4);
  const types = [...new Set(show.recordings.map((r) => TYPES[r.type]).filter(Boolean))];
  const n = show.recordings.length;
  const choice = `${plural(n, "recording")}${types.length ? ` (${types.join(", ")})` : ""}`;
  const people = band === "gd" ? lineupOn(show.date) : [];
  const { sameVenue, sameDay } = related;
  const prev = shows[i - 1], next = shows[i + 1];
  const section = (heading, items) => (items.length ? `<h2>${heading}</h2>\n${list(items)}\n` : "");
  const body = `<h1>${esc(date)}<span>${esc(act)}</span></h1>
<p class="where">${esc([weekday(show.date), at].filter(Boolean).join(" · "))}</p>
<p><a class="play" href="${esc(deck(band, show))}">▶ Play this show</a></p>
<p>Free to stream in the Jerry Tapes cassette deck, with ${esc(choice)} of this date to choose from.</p>
${section("Recordings", show.recordings.map((r) => `<span class="tag">${r.type}</span><a href="${esc(deck(band, show, r.id))}">${esc(r.id)}</a>`))
}${section("The band on this date", people.map((p) => `${esc(p.name)}: ${esc(p.role)}`))
}${section(`More from ${esc(known(show.venue))}`, sameVenue.map((s) => link(band, s, longDate(s.date))))
}${section(`Also played on ${esc(date.replace(/, \d+$/, ""))}`, sameDay.map(([b, s]) => `${link(b, s, s.date.slice(0, 4))} ${esc([actName(b, s), where(s)].filter(Boolean).join(", "))}`))
}<nav class="near" aria-label="Nearby shows"><span>${prev ? `← ${link(band, prev, longDate(prev.date))}` : ""}</span><span>${next ? `${link(band, next, longDate(next.date))} →` : ""}</span></nav>`;
  return page({
    path: `/${band}/${show.date}/`,
    title: [`${act}, ${date}`, at].filter(Boolean).join(" · "),
    description: `Listen free to ${act}${at ? ` at ${at}` : ""} on ${date}. ${choice} to choose from, streamed from the Internet Archive.`,
    crumbs: [[BANDS[band], `/${band}/`], [year, `/${band}/${year}/`], [date, `/${band}/${show.date}/`]],
    body,
  });
}

async function main() {
  const all = {}; // band -> shows with a page, oldest first
  for (const band of Object.keys(BANDS)) {
    const years = (await readdir(join(ROOT, "data", band))).filter((f) => /^\d{4}\.json$/.test(f)).sort();
    all[band] = [];
    for (const f of years) all[band].push(...groupByShow(JSON.parse(await readFile(join(ROOT, "data", band, f), "utf8")), band).filter(hasPage));
    if (!all[band].length) throw new Error(`no ${band} shows in data/; run scripts/snapshot.mjs first`);
  }

  const push = (map, k, v) => { if (map.has(k)) map.get(k).push(v); else map.set(k, [v]); };
  const byDay = new Map();
  for (const [band, shows] of Object.entries(all)) for (const s of shows) push(byDay, s.date.slice(5), [band, s]);
  for (const v of byDay.values()) v.sort(([, a], [, b]) => a.date.localeCompare(b.date));

  const files = new Map(); // site path -> html
  for (const [band, shows] of Object.entries(all)) {
    const name = BANDS[band];
    const venueKey = (s) => (known(s.venue) ? where(s).toLowerCase() : "");
    const byVenue = new Map(), byYear = new Map();
    for (const s of shows) { push(byYear, s.date.slice(0, 4), s); push(byVenue, venueKey(s), s); }

    shows.forEach((s, i) => {
      // the nearest few at the same venue, in date order
      const here = venueKey(s) ? byVenue.get(venueKey(s)) : [s];
      const at = here.indexOf(s);
      const sameVenue = here.slice(Math.max(0, at - 5), at + 6).filter((o) => o !== s);
      const sameDay = byDay.get(s.date.slice(5)).filter(([, o]) => o !== s);
      files.set(`/${band}/${s.date}/`, showPage(band, s, i, shows, { sameVenue, sameDay }));
    });

    const years = [...byYear.keys()];
    const yearLinks = (skip) => `<ul class="years">\n${years.map((y) => `<li>${y === skip ? `<strong>${y}</strong>` : `<a href="/${band}/${y}/">${y}</a>`}</li>`).join("\n")}\n</ul>`;
    for (const [y, ys] of byYear) {
      files.set(`/${band}/${y}/`, page({
        path: `/${band}/${y}/`,
        title: `${name} live shows, ${y}`,
        description: `Every ${name} show from ${y} with a recording on the Internet Archive: ${plural(ys.length, "show")}, free to stream.`,
        crumbs: [[name, `/${band}/`], [y, `/${band}/${y}/`]],
        body: `<h1>${y}<span>${name}</span></h1>
<p><a class="play" href="/#/${band}/${y}">Open the ${y} box</a></p>
<h2>${plural(ys.length, "show")}</h2>
${list(ys.map((s) => `${link(band, s, longDate(s.date))} ${esc([band === "jg" && actName(band, s) !== name ? actName(band, s) : "", where(s)].filter(Boolean).join(", "))}`))}
<h2>Other years</h2>
${yearLinks(y)}`,
      }));
    }
    files.set(`/${band}/`, page({
      path: `/${band}/`,
      title: `${name} live shows, ${years[0]}–${years[years.length - 1]}`,
      description: `${plural(shows.length, `${name} show`)} from ${years[0]} to ${years[years.length - 1]}, by year. Free to stream from the Internet Archive.`,
      crumbs: [[name, `/${band}/`]],
      body: `<h1>${name}<span>${years[0]}–${years[years.length - 1]}</span></h1>
<p><a class="play" href="/#/${band}">See the wall of boxes</a></p>
<h2>${plural(shows.length, "show")}, by year</h2>
${yearLinks()}`,
    }));
  }

  for (const band of Object.keys(BANDS)) await rm(join(ROOT, band), { recursive: true, force: true });
  for (const [path, html] of files) {
    const file = join(ROOT, path, "index.html");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, html);
  }
  const urls = ["/", ...files.keys()].map((p) => `<url><loc>${SITE}${p}</loc></url>`);
  await writeFile(join(ROOT, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`);
  console.log(`Wrote ${files.size} pages and sitemap.xml.`);
}

main().catch((err) => { console.error(err); process.exit(1); });
