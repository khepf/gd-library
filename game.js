/* =========================================================
   Guess the Year: a random song from a random GD or JG show, joined mid-song.
   Pick the year from six choices within 15 seconds. Three misses and the game ends.
   Loaded before app.js; app.js calls JerryGame.show({ api, ARTISTS, cueTape }, roomCode) from its router.
   Scores go to Firestore when firebase-config.js is filled in, and always to localStorage.
   Live multiplayer rooms are in game-live.js, which uses the pieces exported here as JerryGame.kit.
   ========================================================= */
(() => {
  "use strict";

  const ROUND_SECONDS = 15;
  const LIVES = 3;
  const CHOICES = 6;
  const FIRST_YEAR = 1965, LAST_YEAR = 1995;
  const BASE_POINTS = 100, POINTS_PER_SECOND = 10; // a correct answer scores 100 + 10 per second left
  const LOAD_TIMEOUT_MS = 12000; // a tape that won't start in this time is swapped for another, no penalty
  const FIREBASE_VERSION = "12.10.0";
  const LOCAL_KEY = "gdvault:game:scores";
  const NICK_KEY = "gdvault:game:nick";
  // tracks that aren't a song you could date: tuning, crowd noise, banter, interviews...
  const NOT_A_SONG = /tun(e|ing)|crowd|banter|applause|intro\b|set ?break|encore break|silence|interview|announce|soundcheck|dead air|^\s*(drums|space)\s*$/i;

  const $ = (sel) => document.querySelector(sel);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const randInt = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };

  let deps = null; // { api, ARTISTS } from app.js
  const audio = new Audio();
  audio.preload = "auto";
  audio.crossOrigin = "anonymous";

  const game = {
    nickname: "",
    score: 0,
    correct: 0,
    rounds: 0,
    lives: LIVES,
    used: new Set(), // shows already played this game
    round: null,     // { artist, year, show, rec, track, choices }
    next: null,      // the next round, looked up while the answer is showing
    elapsed: 0,
    timer: null,
    token: 0,        // bumped on every new round or exit, so stale async work can tell it's stale
  };

  // ---------------------------------------------------------
  // picking a song
  // ---------------------------------------------------------
  async function pickRound(used = game.used) {
    const { api, ARTISTS } = deps;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        // the Dead have far more shows on archive.org, so they come up a little more often
        const artist = Math.random() < 0.6 ? "gd" : "jg";
        const a = ARTISTS[artist];
        const shows = (await api.searchYear(artist, randInt(a.first, a.last)))
          .filter((s) => !used.has(`${artist}:${s.date}`));
        if (!shows.length) continue;
        const show = pick(shows);
        const rec = show.recordings[0]; // the most-played recording: usually the best sounding
        const { tracks } = await api.recording(rec.id);
        const songs = tracks.filter((t) => t.mp3 && (t.duration === 0 || t.duration >= 90) && !NOT_A_SONG.test(t.title));
        if (!songs.length) continue;
        const year = Number(show.date.slice(0, 4));
        const wrong = [];
        for (let y = FIRST_YEAR; y <= LAST_YEAR; y++) if (y !== year) wrong.push(y);
        const choices = [year, ...shuffle(wrong).slice(0, CHOICES - 1)].sort((x, y) => x - y);
        return { artist, year, show, rec, track: pick(songs), choices };
      } catch { /* try another show */ }
    }
    throw new Error("Couldn't find a tape to play. Check your connection and try again.");
  }

  // Safari only lets audio play from a tap. Playing a moment of silence during the Start tap
  // unlocks the element, so later rounds can start once their tape has loaded.
  function unlockAudio() {
    const rate = 8000, n = 800, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, "data"); v.setUint32(40, n * 2, true);
    audio.src = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
    audio.play().catch(() => { /* the tap-to-play button covers this */ });
  }

  // Load the track, jump to `frac` of the way in (by default somewhere between 20% and 70%), and play.
  // Resolves once sound is coming out; rejects if the tape won't load.
  // isCurrent() says whether the round that asked for this clip is still the one on screen.
  function playClip(track, { frac = 0.2 + Math.random() * 0.5, isCurrent }) {
    return new Promise((resolve, reject) => {
      const off = () => {
        clearTimeout(timeout);
        audio.removeEventListener("loadedmetadata", onMeta);
        audio.removeEventListener("playing", onPlaying);
        audio.removeEventListener("error", onError);
      };
      const onMeta = () => {
        const d = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : track.duration;
        if (d) audio.currentTime = d * frac;
        audio.play().catch((err) => {
          if (err.name !== "NotAllowedError" || !isCurrent()) return;
          // the browser wants a tap first
          clearTimeout(timeout);
          showTapToPlay();
        });
      };
      const onPlaying = () => { off(); resolve(); };
      const onError = () => { off(); reject(new Error("tape error")); };
      const timeout = setTimeout(() => { off(); reject(new Error("tape timeout")); }, LOAD_TIMEOUT_MS);
      audio.addEventListener("loadedmetadata", onMeta);
      audio.addEventListener("playing", onPlaying);
      audio.addEventListener("error", onError);
      audio.src = track.url;
      audio.load();
    });
  }

  function stopAudio() {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }

  // ---------------------------------------------------------
  // screens
  // ---------------------------------------------------------
  const panel = () => $("#gamePanel");
  function screen(...nodes) {
    panel().classList.remove("menu"); // the wide two-card layout is only for the start screen
    panel().replaceChildren(...nodes);
  }

  function hud() {
    const h = el("div", "game-hud");
    h.append(
      el("span", "game-mode-tag", "Solo game"),
      el("span", "game-nick", game.nickname),
      el("span", "game-score", `Score ${game.score}`),
      el("span", "game-lives", "♥".repeat(game.lives) + "♡".repeat(LIVES - game.lives)),
    );
    h.querySelector(".game-lives").setAttribute("aria-label", `${game.lives} of ${LIVES} lives left`);
    return h;
  }

  // the colour theme and labels: solo is yellow, live rooms are blue
  function setMode(mode) {
    panel().classList.toggle("mode-live", mode === "live");
  }

  // The game menu: a nickname at the top, then two cards side by side.
  // Left (yellow): Solo. Right (blue): With friends. Each card has its own rules, buttons and high scores.
  function startScreen(roomCode) {
    game.token++;
    stopTimer();
    stopAudio();
    setMode(null);
    const liveOK = !!(window.JerryLive && firebaseReady());

    // nickname, used by both cards
    const nickRow = el("div", "game-start");
    const input = el("input");
    input.id = "gameNick";
    input.type = "text";
    input.maxLength = 20;
    input.placeholder = "Nickname (optional)";
    input.setAttribute("aria-label", "Nickname (optional)");
    input.autocomplete = "nickname";
    try { input.value = localStorage.getItem(NICK_KEY) || ""; } catch { /* ignore */ }
    nickRow.append(input);
    const nickMsg = el("p", "game-saving", "Leave it blank to play as a guest.");
    // the nickname to play under: what was typed, or a guest name like Guest482913
    const getNick = () => {
      const nick = cleanNick(input.value);
      try { localStorage.setItem(NICK_KEY, nick); } catch { /* ignore */ }
      return nick || `Guest${randInt(100000, 999999)}`;
    };

    const cards = el("div", "game-cards");
    cards.append(card("solo", "Solo", soloMenu(getNick)));
    if (liveOK) {
      const friends = card("live", "With friends", window.JerryLive.menu(getNick, roomCode));
      if (roomCode) friends.classList.add("invited");
      cards.append(friends);
    } else {
      cards.classList.add("single");
    }

    screen(
      el("h3", null, "Guess the Year"),
      el("p", "game-intro", "Hear a song from a live Grateful Dead or Jerry Garcia tape, joined somewhere in the middle. Name the year it was played."),
      nickRow, nickMsg, cards,
    );
    panel().classList.add("menu");
    if (!matchMedia("(pointer: coarse)").matches) (roomCode ? $("#roomCode") || input : input).focus();
  }

  function card(kind, title, nodes) {
    const c = el("section", `game-card ${kind === "live" ? "mode-live" : "solo"}`);
    c.append(el("h4", "game-card-title", title), ...nodes);
    return c;
  }

  function soloMenu(getNick) {
    const rules = el("ul", "game-rules");
    for (const t of ["Just you against the tapes", `${ROUND_SECONDS} seconds per song`, "3 misses and the game's over"]) rules.append(el("li", null, t));
    const go = el("button", "chip chip-go", "Start a solo game");
    go.type = "button";
    go.addEventListener("click", () => { const nick = getNick(); if (nick) startGame(nick); });
    const row = el("div", "game-buttons");
    row.append(go);
    const board = el("div", "game-board");
    fillLeaderboard(board);
    return [rules, row, board];
  }

  function cleanNick(s) {
    return String(s).replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
  }

  function startGame(nickname) {
    unlockAudio();
    setMode("solo");
    Object.assign(game, { nickname, score: 0, correct: 0, rounds: 0, lives: LIVES, next: null });
    game.used.clear();
    nextRound();
  }

  async function nextRound() {
    const token = ++game.token;
    stopTimer();
    screen(hud(), el("div", "game-status", "Finding a tape…"));
    let round;
    try {
      round = await (game.next || pickRound());
    } catch (err) {
      if (token === game.token) errorScreen(err.message);
      return;
    } finally {
      game.next = null;
    }
    if (token !== game.token) return;
    game.round = round;
    game.used.add(`${round.artist}:${round.show.date}`);
    roundScreen();
    $(".game-status").textContent = "Loading the tape…";
    try {
      await playClip(round.track, { isCurrent: () => token === game.token });
    } catch {
      if (token !== game.token) return;
      nextRound(); // that tape wouldn't play; quietly try another
      return;
    }
    if (token !== game.token) return;
    $(".game-status").textContent = "Which year?";
    panel().querySelectorAll(".game-choice").forEach((b) => { b.disabled = false; });
    startTimer(() => answer(null));
  }

  function roundScreen() {
    const status = el("div", "game-status");
    status.setAttribute("role", "status");
    const bar = el("div", "game-timer");
    bar.append(el("div", "game-timer-fill"), el("span", "game-timer-num", String(ROUND_SECONDS)));
    const grid = el("div", "game-choices");
    game.round.choices.forEach((y, i) => {
      const b = el("button", "game-choice", String(y));
      b.dataset.year = y;
      b.disabled = true;
      b.title = `Press ${i + 1}`;
      b.addEventListener("click", () => answer(y));
      grid.append(b);
    });
    const quit = el("button", "game-quit", "Quit game");
    quit.addEventListener("click", () => endGame());
    screen(hud(), status, bar, grid, quit);
  }

  function showTapToPlay() {
    const status = $(".game-status");
    if (!status) return;
    status.textContent = "";
    const b = el("button", "chip chip-go", "▶ Tap to play");
    b.addEventListener("click", () => { audio.play().catch(() => {}); b.remove(); status.textContent = "Loading the tape…"; });
    status.append(b);
  }

  // the clock only runs while sound is actually playing, so a slow connection doesn't eat your time
  function startTimer(onTimeUp) {
    game.elapsed = 0;
    let last = performance.now();
    game.timer = setInterval(() => {
      const now = performance.now();
      if (!audio.paused && audio.readyState >= 3) game.elapsed += (now - last) / 1000;
      last = now;
      const left = Math.max(0, ROUND_SECONDS - game.elapsed);
      const fill = $(".game-timer-fill"), num = $(".game-timer-num");
      if (fill) fill.style.transform = `scaleX(${left / ROUND_SECONDS})`;
      if (num) num.textContent = String(Math.ceil(left));
      if (fill) fill.classList.toggle("hurry", left <= 5);
      if (left <= 0) onTimeUp();
    }, 100);
  }
  function stopTimer() {
    clearInterval(game.timer);
    game.timer = null;
  }

  function answer(year) {
    if (!game.timer) return; // already answered
    stopTimer();
    const r = game.round;
    const left = Math.max(0, Math.ceil(ROUND_SECONDS - game.elapsed));
    const right = year === r.year;
    game.rounds++;
    let gained = 0;
    if (right) {
      gained = BASE_POINTS + POINTS_PER_SECOND * left;
      game.score += gained;
      game.correct++;
    } else {
      game.lives--;
    }

    panel().querySelectorAll(".game-choice").forEach((b) => {
      b.disabled = true;
      const y = Number(b.dataset.year);
      if (y === r.year) b.classList.add("right");
      else if (y === year) b.classList.add("wrong");
    });
    panel().querySelector(".game-hud").replaceWith(hud());
    panel().querySelector(".game-timer").remove();
    panel().querySelector(".game-quit").remove();

    const verdict = right ? `Right! +${gained}` : year == null ? `Time's up. It was ${r.year}.` : `Nope, it was ${r.year}.`;
    const status = $(".game-status");
    status.textContent = verdict;
    status.classList.add(right ? "is-right" : "is-wrong");

    const { ARTISTS } = deps;
    const card = el("div", "game-reveal");
    card.append(
      el("div", "game-reveal-song", r.track.title),
      el("div", "game-reveal-show",
        `${ARTISTS[r.artist].name} · ${fmtLongDate(r.show.date)}`),
      el("div", "game-reveal-venue", [r.show.venue, r.show.location].filter(Boolean).join(", ")),
    );
    const listen = el("a", "game-reveal-link", "Hear the whole show →");
    listen.href = `#/${r.artist}/${r.year}/${r.show.date}/${encodeURIComponent(r.rec.id)}`;
    // ends the game (saving the score) and opens the tape on this song, carrying on from where the clip is
    listen.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return; // a new tab: leave the game running
      e.preventDefault();
      deps.cueTape?.({ id: r.rec.id, url: r.track.url, time: audio.currentTime || 0 });
      endGame();
      location.hash = listen.getAttribute("href");
    });
    card.append(listen);

    const over = game.lives <= 0;
    const btn = el("button", "chip chip-go", over ? "See your score" : "Next song");
    btn.addEventListener("click", () => (over ? endGame() : nextRound()));
    const buttons = el("div", "game-buttons");
    buttons.append(btn);
    if (!over) {
      const quit = el("button", "chip", "End game");
      quit.addEventListener("click", () => endGame());
      buttons.append(quit);
    }
    panel().append(card, buttons);
    btn.focus({ preventScroll: true });

    // the music keeps playing over the answer; look up the next song meanwhile
    if (!over) {
      game.next = pickRound();
      game.next.catch(() => { /* surfaces when Next is pressed */ });
    }
  }

  function fmtLongDate(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    if (!m || !d) return String(y);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  }

  async function endGame() {
    game.token++;
    stopTimer();
    stopAudio();
    const entry = {
      nickname: game.nickname,
      score: game.score,
      correct: game.correct,
      rounds: game.rounds,
      playedAtLocal: new Date().toISOString(),
    };
    saveLocal(entry);
    window.dataLayer?.push({ event: "game_over", game_score: entry.score, game_rounds: entry.rounds });

    const saving = el("p", "game-saving", "");
    const again = el("button", "chip chip-go", "Play again");
    again.addEventListener("click", () => startGame(game.nickname));
    const change = el("button", "chip", "Change nickname");
    change.addEventListener("click", startScreen);
    const buttons = el("div", "game-buttons");
    buttons.append(again, change);
    const board = el("div", "game-board");
    screen(
      el("h3", null, "Solo game over"),
      el("div", "game-final", String(entry.score)),
      el("p", "game-final-sub", `${entry.nickname}: ${entry.correct} right out of ${entry.rounds} songs`),
      saving, buttons, board,
    );

    if (!entry.score) { // nothing scored: not worth a place on the board
      if (entry.rounds) saving.textContent = "No points this time, so this game isn't saved.";
      fillLeaderboard(board);
      return;
    }
    if (!firebaseReady()) {
      saving.textContent = "Saved on this device.";
      fillLeaderboard(board);
      return;
    }
    saving.textContent = "Saving your score…";
    try {
      await saveRemote(entry);
      saving.textContent = "Score saved.";
    } catch (err) {
      saving.textContent = `Saved on this device only. The online scoreboard didn't take it (${err.code || err.message}).`;
    }
    fillLeaderboard(board, entry);
  }

  function errorScreen(msg) {
    stopAudio();
    const retry = el("button", "chip chip-go", "Try again");
    retry.addEventListener("click", nextRound);
    const quit = el("button", "chip", "End game");
    quit.addEventListener("click", endGame);
    const buttons = el("div", "game-buttons");
    buttons.append(retry, quit);
    screen(hud(), el("p", "game-status is-wrong", msg), buttons);
  }

  // ---------------------------------------------------------
  // scores
  // ---------------------------------------------------------
  function loadLocal() {
    try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || "[]"); } catch { return []; }
  }
  function saveLocal(entry) {
    if (!entry.score) return;
    const all = [...loadLocal(), entry].sort((a, b) => b.score - a.score).slice(0, 50);
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(all)); } catch { /* quota */ }
  }

  const firebaseReady = () => !!(window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.projectId);
  let fbPromise = null;
  function firebase() {
    // loaded only when needed, straight from Google's CDN, so the site still has no build step
    fbPromise ??= Promise.all([
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`),
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`),
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js`),
    ]).then(([app, fs, auth]) => {
      const fbApp = app.initializeApp(window.FIREBASE_CONFIG);
      return { fs, db: fs.getFirestore(fbApp), authLib: auth, auth: auth.getAuth(fbApp) };
    });
    fbPromise.catch(() => { fbPromise = null; });
    return fbPromise;
  }

  // Rooms need to know who's who. Anonymous sign-in gives each browser a lasting id with no account,
  // and the rules use it so players can only write their own answers.
  async function signIn() {
    const fb = await firebase();
    await fb.auth.authStateReady();
    if (!fb.auth.currentUser) await fb.authLib.signInAnonymously(fb.auth);
    return fb.auth.currentUser.uid;
  }

  async function saveRemote(entry) {
    const { fs, db } = await firebase();
    await fs.addDoc(fs.collection(db, "scores"), { ...entry, playedAt: fs.serverTimestamp() });
  }

  // solo games go in "scores", multiplayer results in "liveScores"
  const BOARDS = {
    solo: { collection: "scores", online: "Solo high scores", local: "Your best solo scores" },
    live: { collection: "liveScores", online: "Multiplayer high scores" },
  };

  async function topScores(kind) {
    const { fs, db } = await firebase();
    const snap = await fs.getDocs(fs.query(fs.collection(db, BOARDS[kind].collection), fs.where("score", ">", 0), fs.orderBy("score", "desc"), fs.limit(10)));
    return snap.docs.map((d) => {
      const v = d.data();
      return { ...v, when: v.playedAt?.toDate?.() || new Date(v.playedAtLocal) };
    });
  }

  // mine: the entry just saved, to highlight it
  async function fillLeaderboard(box, mine, kind = "solo") {
    const online = firebaseReady();
    box.replaceChildren(el("h4", null, online ? BOARDS[kind].online : BOARDS[kind].local), el("p", "game-board-note", "Loading…"));
    let rows;
    try {
      rows = online ? await topScores(kind) : loadLocal().filter((r) => r.score > 0).slice(0, 10).map((r) => ({ ...r, when: new Date(r.playedAtLocal) }));
    } catch {
      rows = null;
    }
    if (!box.isConnected) return;
    const note = box.querySelector(".game-board-note");
    if (!rows) { note.textContent = "Couldn't load the scoreboard."; return; }
    if (!rows.length) { note.textContent = "No scores yet. Be the first."; return; }
    note.remove();
    const ol = el("ol", "game-scores");
    for (const r of rows) {
      const li = el("li");
      if (mine && r.nickname === mine.nickname && r.score === mine.score && r.playedAtLocal === mine.playedAtLocal) li.classList.add("mine");
      const nick = el("span", "gs-nick", r.nickname);
      if (kind === "live" && r.players) nick.append(el("span", "gs-detail", r.won ? ` · won, ${r.players} players` : ` · ${r.players} players`));
      li.append(
        nick,
        el("span", "gs-score", String(r.score)),
        el("span", "gs-when", isNaN(r.when) ? "" : r.when.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })),
      );
      ol.append(li);
    }
    box.append(ol);
  }

  // number keys 1-6 pick an answer
  document.addEventListener("keydown", (e) => {
    if (!game.timer || window.JerryLive?.code() || e.target.matches("input, select, textarea")) return;
    const n = parseInt(e.key, 10);
    if (n >= 1 && n <= CHOICES && game.round) answer(game.round.choices[n - 1]);
  });

  const live = () => window.JerryLive;
  window.JerryGame = {
    // roomCode comes from a #/game/ABCD link
    show(d, roomCode) {
      deps = d;
      const inRoom = live()?.code();
      if (roomCode) {
        if (inRoom === roomCode) return;
        if (inRoom) live().leave({ quiet: true });
        startScreen(roomCode);
        return;
      }
      if (inRoom) { live().leave({ quiet: true }); startScreen(); return; } // back to plain #/game
      if (!panel().children.length) startScreen();
    },
    // leaving the Game tab ends whatever was going on
    hide() {
      if (live()?.code()) live().leave({ quiet: true });
      if (!panel() || !panel().children.length) return;
      game.token++;
      stopTimer();
      stopAudio();
      game.next = null;
      panel().replaceChildren();
    },
    // shared with game-live.js
    kit: {
      ROUND_SECONDS, BASE_POINTS, POINTS_PER_SECOND, CHOICES, NICK_KEY,
      $, el, panel, screen, pickRound, playClip, stopAudio, unlockAudio, showTapToPlay,
      startTimer, stopTimer, elapsed: () => game.elapsed,
      cleanNick, fmtLongDate, firebase, signIn, setMode, fillLeaderboard,
      startScreen: (code) => { game.token++; startScreen(code); },
      deps: () => deps,
    },
  };
})();
