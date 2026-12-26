# Jerry Tapes

A wall of cardboard boxes, one per year, holding live Grateful Dead (1965–1995) and Jerry Garcia (1970–1995) shows streamed from the [Internet Archive](https://archive.org).

- **Wall**: the **Grateful Dead** and **Jerry Garcia** tabs at the top switch each band on and off. With both on, each year's box holds both bands' shows; with neither, only the Favorites box is shown. Click a year's box to open it.
- **Box**: a top-down view of the open box. There's one cassette per show, showing its most-played recording and labelled with the date, venue and source. A "N versions" note means the show has other recordings to pick from in the player. Garcia tapes also carry a project label: JGB (Jerry Garcia Band), LoM (Legion of Mary), Recon (Reconstruction), G/S (Garcia & Saunders), G/K (Garcia & Kahn), OAITW (Old & In the Way), G/G (Garcia & Grisman), JGAB (Jerry Garcia Acoustic Band), Intv (interview), or JG if the project can't be identified. Type in the filter to search by date, venue, city or project.
- **On this day**: the last tab at the top of the wall is today's date (by your own clock), e.g. "Dec 16". Click it to open a box of every show played on that date in other years, from both bands, oldest first. In that box, the arrows and the month and day menus go to any other date.
- **Deck**: click a tape to load it into the cassette player.
  - EJECT stops the tape and closes the player.
  - *Keep browsing* (or `Esc`, the browser's Back button, or a click outside the deck) shrinks the deck to a bar at the bottom, and the tape keeps playing while you look around. Click the bar to open the deck again. Starting the Game stops the tape.
  - REW goes to the previous song. If you're more than 4 seconds into a song, it restarts that song instead.
  - PLAY, PAUSE and STOP work as on a normal deck.
  - F.FWD skips to the next song.
  - −30s and +30s jump back or ahead 30 seconds within the song. Jumping past the end of a song goes to the next one.
  - Use the TAPE slider to seek and the VOL slider for volume.
  - Click any song on the J-card to jump to it.
  - *Share* copies a link to the show, or to the song that's playing (phones open their own share menu).
  - The *Source* menu switches between the recordings of the same show (SBD, AUD, matrix and so on). Recordings are listed most-played first (rating breaks ties), and the most-played one loads first.

- **Continue**: the last tape you played sits beside the Favorites box. Click it to pick up at the same song and second. The place on the tape and the volume are saved in the browser (`localStorage`); a tape played to the end is cleared.
- **Game** (`#/game`): Guess the Year. Enter a nickname, or play as guest (you get `Guest` plus a random 6-digit number). Each round plays a random song from a random Grateful Dead or Jerry Garcia show, starting somewhere in the middle. Pick the year from six choices (keys `1`–`6` work too). You get 30 seconds, and the clock only runs while sound is playing. A right answer scores 100 points plus 10 for every second left. A wrong answer or running out of time costs a life, and the game ends after three. After each answer you can go on to the next song or end the game. "Hear the whole show" also ends the game and saves your score. It then loads that tape in the player and keeps playing the song from where the clip had reached.

Keyboard: `Space` plays or pauses, `←`/`→` go to the previous or next song, `Shift+←`/`Shift+→` jump back or ahead 30 seconds, and `Esc` shrinks the deck or goes back. Media keys and lock-screen controls also work.

## Run

There's no build step and nothing to install. You can open `index.html` directly, or serve the folder:

```
python -m http.server 8000     # then open http://localhost:8000
```

## How it works

- Year listing: `https://archive.org/advancedsearch.php`
  - Grateful Dead: `collection:GratefulDead AND year:YYYY`.
  - Jerry Garcia: `creator:"Jerry Garcia" AND collection:taperssection AND year:YYYY`. These items have no venue field, so the venue is read from the title. The project label is guessed from the recording's identifier.
  - Recordings are grouped by date into shows, and results are cached in `localStorage` for 24 hours.
  - On this day: one search per band that asks for that month and day in each year it was active (`date:[1977-12-12 TO 1977-12-12] OR …`). February 29 asks only for leap years. Cached the same way, per day.
  - These searches are only a fallback. The app reads a static snapshot of them first (see below).
- Snapshot (`data/`): `scripts/snapshot.mjs` runs the year searches above and saves the results, so the wall, year boxes, On This Day and Random need no archive.org searches.
  - `data/index.json` holds every year's show count, which labels the wall, and a `version` (a hash of the data).
  - `data/<band>/<year>.json` holds a year's search results, and `data/days/<MM-DD>.json` holds each band's results for that day in every year. The app groups them into shows just as it does live results.
  - `index.json` is revalidated on each visit. The other files are fetched with `?v=<version>`, so a browser never mixes old and new data.
  - If the snapshot can't be loaded (when `index.html` is opened from disk, for example), the app asks archive.org as before.
  - The GitHub Action `.github/workflows/snapshot.yml` rebuilds it every Monday and commits any changes, and Netlify deploys that commit. Run it from the Actions tab to refresh it sooner, or run `node scripts/snapshot.mjs` locally (Node 18+).
- Track list: `https://archive.org/metadata/<identifier>`. The app uses the VBR MP3 files, sorted by track number.
- Audio: streamed from `https://archive.org/download/<identifier>/<file>`.
- Gapless playback (`gapless.js`): songs run straight into each other with no pause, so segues like Scarlet > Fire play as on the tape. The whole show is fed into one `<audio>` element through Media Source Extensions: each MP3 is fetched in byte ranges about a minute ahead of the playhead, cut on frame boundaries and appended back to back. The encoder's silent padding at the start and end of each file (from its LAME header) is trimmed off, so songs join sample for sample. On iOS, in browsers without MP3 support in Media Source Extensions, and for recordings that only have Ogg files, the player falls back to playing one file at a time, with a short pause between songs.
- Show pages (`gd/`, `jg/`, `sitemap.xml`): search engines and link previews can't see anything after a `#`, so `scripts/pages.mjs` writes a plain page for every show (`/gd/1977-05-08/`), year (`/gd/1977/`) and band (`/gd/`) from the snapshot in `data/`. Don't edit them by hand: change the script and run `node scripts/pages.mjs`. The weekly GitHub Action rebuilds them after the snapshot.
  - They're styled by `show.css`. `show.js` loads Tag Manager on them, and sends links with `?play=<identifier>&song=<n>` (made by the Share button) straight on to the deck.
  - Tapes without an exact date don't get a page.
  - `shows.js` groups recordings into shows for both the app and the pages.
- URLs are shareable: `#/jg` shows the Garcia wall, `#/gd/1977` opens a box and `#/gd/1977/1977-05-08` loads a tape. `#/gd/1977/1977-05-08/<identifier>/3` winds it to the third song. `#/today` opens the shows on the visitor's date, and `#/today/05-08` opens May 8. Old links like `#/1977` still work.

## Analytics

Google Tag Manager (container `GTM-559GRVHW`) is loaded in `index.html`, and by `show.js` on the show pages. The app is a single page that changes views using the URL after `#`, so on every view change it pushes a `virtual_page_view` event to the `dataLayer`. The event carries `page_path` (e.g. `/gd/1977/1977-05-08`), `page_location`, `page_title`, `artist`, `year` and `show_date`. In GTM, a GA4 Event tag named `page_view` fires on that custom event, and the Google tag has `send_page_view` set to `false` so the first page isn't counted twice.

## Game scoreboard (Firebase)

When a game ends with a score above zero, the score is saved on the player's device (`localStorage`). If `firebase-config.js` is filled in, it is also added to a Firestore collection called `scores`, with these fields: `nickname`, `score`, `correct`, `rounds`, `playedAt` (server time) and `playedAtLocal` (the player's clock, in ISO format). The game screen shows the top 10.

To set it up:

1. In the [Firebase console](https://console.firebase.google.com), create a project (or use an existing one), then add a **Web app** to it.
2. Go to **Build › Firestore Database** and create a database in production mode.
3. Open the database's **Rules** tab, paste in the contents of `firestore.rules`, and publish.
4. Copy the web app's config object into `firebase-config.js`. These values aren't secret, but the file is listed in `.gitignore`, so a fresh clone won't have it: without it the game keeps scores on the device only and the Android tester banner stays hidden. The deployed site needs the file too.
5. If you've restricted the API key, add your site's domain under **Authentication › Settings › Authorized domains**, or in the key's HTTP referrer list in Google Cloud.

The Firebase SDK loads from Google's CDN only when the game needs it, so there is still no build step. The rules allow anyone to read scores and to add one, but not to change or delete a score, and they reject entries that couldn't be real (more than 400 points per right answer, or more than 3 misses). Scores are still sent by the browser, though, so a determined cheater could post a fake score that passes those checks. Delete it from the Firebase console if that happens.
