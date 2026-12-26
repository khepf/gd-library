/* =========================================================
   Jerry Tapes: turning archive.org's search results into shows.
   Shared by the app (loaded before app.js) and scripts/pages.mjs, so the show pages
   and the app always agree on what a show is.
   ========================================================= */
(() => {
  "use strict";

  // Garcia projects, recognised from the archive.org identifier. First match wins.
  const PROJECTS = [
    [/jgb|garcia[-_ ]?band/, "JGB", "Jerry Garcia Band"],
    [/legion|[._-]lom[._-]/, "LoM", "Legion of Mary"],
    [/recon/, "Recon", "Reconstruction"],
    [/jgms|saunders|merl/, "G/S", "Garcia & Saunders"],
    [/jgjk|kahn/, "G/K", "Garcia & Kahn"],
    [/oaitw|old.?(and|&).?in/, "OAITW", "Old & In the Way"],
    [/grisman|jgdg|[._-]dg[._-]/, "G/G", "Garcia & Grisman"],
    [/jgab|acoustic/, "JGAB", "Jerry Garcia Acoustic Band"],
    [/interview/, "Intv", "Interview"],
  ];
  const DEFAULT_PROJECT = ["JG", "Jerry Garcia"];

  // Who was in the band on a given date. [name, instruments, from, to] (inclusive, ISO dates)
  const GD_LINEUP = [
    ["Jerry Garcia", "lead guitar, vocals"],
    ["Bob Weir", "rhythm guitar, vocals"],
    ["Phil Lesh", "bass, vocals"],
    ["Bill Kreutzmann", "drums"],
    ["Mickey Hart", "drums, percussion", "1967-09-29", "1971-02-18"],
    ["Mickey Hart", "drums, percussion", "1974-10-20"],
    ["Ron “Pigpen” McKernan", "organ, harmonica, vocals", "", "1971-08-26"],
    ["Ron “Pigpen” McKernan", "organ, harmonica, vocals", "1971-12-01", "1972-06-17"],
    ["Tom Constanten", "keyboards", "1968-11-23", "1970-01-30"],
    ["Keith Godchaux", "piano", "1971-10-19", "1979-02-17"],
    ["Donna Jean Godchaux", "vocals", "1971-12-31", "1979-02-17"],
    ["Brent Mydland", "keyboards, vocals", "1979-04-22", "1990-07-23"],
    ["Vince Welnick", "keyboards, vocals", "1990-09-07"],
    ["Bruce Hornsby", "piano, accordion, vocals", "1990-09-15", "1992-03-24"],
  ];
  function lineupOn(iso) {
    return GD_LINEUP.filter(([, , from, to]) => (!from || iso >= from) && (!to || iso <= to))
      .map(([name, role]) => ({ name, role }));
  }

  function sourceType(id) {
    const s = id.toLowerCase();
    if (/matrix|mtx/.test(s)) return "MTX";
    if (/sbd|soundboard/.test(s)) return "SBD";
    if (/(^|[._-])(aud|fob)|audience|nak|senn|schoeps|akg|neumann/.test(s)) return "AUD";
    if (/[._-]fm[._-]/.test(s)) return "FM";
    return "TAPE";
  }

  function projectOf(id) {
    const s = id.toLowerCase();
    const hit = PROJECTS.find(([re]) => re.test(s)) || [null, ...DEFAULT_PROJECT];
    return { tag: hit[1], name: hit[2] };
  }

  // "Jerry Garcia live at Keystone, Berkeley, CA on 1975-11-17" -> { venue: "Keystone", location: "Berkeley, CA" }
  function venueFromTitle(title) {
    const m = /live at (.+?) on \d{4}-[\dx]{2}-[\dx]{2}\s*$/i.exec(String(title || ""));
    if (!m || /^unknown/i.test(m[1])) return { venue: "", location: "" };
    const parts = m[1].split(",").map((p) => p.trim());
    return { venue: parts[0], location: parts.slice(1).join(", ") };
  }

  // Many recordings exist for each concert. Collapse them into one "show" per date,
  // keeping every recording so each can be shown as its own tape.
  function groupByShow(docs, artist) {
    const map = new Map();
    for (const d of docs) {
      if (!d.date || !d.identifier) continue;
      const date = String(d.date).slice(0, 10);
      if (!map.has(date)) map.set(date, { date, venue: "", location: "", recordings: [] });
      const show = map.get(date);
      const rec = {
        id: d.identifier,
        type: sourceType(d.identifier),
        downloads: d.downloads || 0,
        rating: d.avg_rating || 0,
      };
      if (artist === "jg") rec.project = projectOf(d.identifier);
      show.recordings.push(rec);

      const fromTitle = venueFromTitle(d.title);
      if (!show.venue) show.venue = String(d.venue || fromTitle.venue || "").trim();
      if (!show.location) show.location = String(d.coverage || fromTitle.location || "").trim();
    }
    const shows = [...map.values()];
    sortRecordings(shows);
    shows.sort((a, b) => a.date.localeCompare(b.date));
    return shows;
  }

  // most-played recording first; rating breaks ties
  function sortRecordings(shows) {
    for (const s of shows) {
      s.recordings.sort((a, b) => b.downloads - a.downloads || (b.rating || 0) - (a.rating || 0));
    }
    return shows;
  }

  // Does this show have its own page (/gd/1977-05-08/)? Tapes with no exact date ("gd1977-00-00", "jg73-xx-xx")
  // are filed by archive.org under a made-up one, so a show made only of those doesn't get a page.
  const undated = (id) => /^[a-z]+\d{2,4}[-.](00|xx|\d\d)[-.](00|xx)/i.test(id);
  const hasPage = (show) => /^\d{4}-\d\d-\d\d$/.test(show.date) && show.recordings.some((r) => !undated(r.id));

  globalThis.JerryShows = { groupByShow, sortRecordings, lineupOn, hasPage };
})();
