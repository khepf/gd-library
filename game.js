/* =========================================================
   Guess the Year: a random song from a random GD or JG show, joined mid-song.
   Pick the year from six choices within 15 seconds. Three misses and the game ends.
   Loaded before app.js; app.js calls JerryGame.show({ api, ARTISTS }) from its router.
   Scores go to Firestore when firebase-config.js is filled in, and always to localStorage.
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
  async function pickRound() {
    const { api, ARTISTS } = deps;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        // the Dead have far more shows on archive.org, so they come up a little more often
        const artist = Math.random() < 0.6 ? "gd" : "jg";
        const a = ARTISTS[artist];
        const shows = (await api.searchYear(artist, randInt(a.first, a.last)))
          .filter((s) => !game.used.has(`${artist}:${s.date}`));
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

  // Load the track, jump to somewhere between 20% and 70% of the way in, and play.
  // Resolves once sound is coming out; rejects if the tape won't load.
  function playClip(track, token) {
    return new Promise((resolve, reject) => {
      const off = () => {
        clearTimeout(timeout);
        audio.removeEventListener("loadedmetadata", onMeta);
        audio.removeEventListener("playing", onPlaying);
        audio.removeEventListener("error", onError);
      };
      const onMeta = () => {
        const d = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : game.round.track.duration;
        if (d) audio.currentTime = d * (0.2 + Math.random() * 0.5);
        audio.play().catch((err) => {
          if (err.name !== "NotAllowedError" || token !== game.token) return;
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
    panel().replaceChildren(...nodes);
  }

  function hud() {
    const h = el("div", "game-hud");
    h.append(
      el("span", "game-nick", game.nickname),
      el("span", "game-score", `Score ${game.score}`),
      el("span", "game-lives", "♥".repeat(game.lives) + "♡".repeat(LIVES - game.lives)),
    );
    h.querySelector(".game-lives").setAttribute("aria-label", `${game.lives} of ${LIVES} lives left`);
    return h;
  }

  function startScreen() {
    game.token++;
    stopTimer();
    stopAudio();
    const intro = el("p", "game-intro",
      `You'll hear a song from a random Grateful Dead or Jerry Garcia show, joined somewhere in the middle. ` +
      `Pick the year it was played. You have ${ROUND_SECONDS} seconds per song, and three misses end the game.`);

    const form = el("form", "game-start");
    const input = el("input");
    input.id = "gameNick";
    input.type = "text";
    input.maxLength = 20;
    input.placeholder = "Your nickname";
    input.setAttribute("aria-label", "Nickname");
    input.autocomplete = "nickname";
    try { input.value = localStorage.getItem(NICK_KEY) || ""; } catch { /* ignore */ }
    const go = el("button", "chip chip-go", "Start");
    go.type = "submit";
    const guest = el("button", "chip", "Play as guest");
    guest.type = "button";
    form.append(input, go, guest);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const nick = cleanNick(input.value);
      if (!nick) { input.focus(); input.placeholder = "Type a nickname, or play as guest"; return; }
      try { localStorage.setItem(NICK_KEY, nick); } catch { /* ignore */ }
      startGame(nick);
    });
    guest.addEventListener("click", () => startGame(`Guest${randInt(100000, 999999)}`));

    const board = el("div", "game-board");
    screen(el("h3", null, "Guess the Year"), intro, form, board);
    fillLeaderboard(board);
    if (!matchMedia("(pointer: coarse)").matches) input.focus();
  }

  function cleanNick(s) {
    return String(s).replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
  }

  function startGame(nickname) {
    unlockAudio();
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
      await playClip(round.track, token);
    } catch {
      if (token !== game.token) return;
      nextRound(); // that tape wouldn't play; quietly try another
      return;
    }
    if (token !== game.token) return;
    $(".game-status").textContent = "Which year?";
    panel().querySelectorAll(".game-choice").forEach((b) => { b.disabled = false; });
    startTimer();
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
  function startTimer() {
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
      if (left <= 0) answer(null);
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
      el("h3", null, "Game over"),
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
    ]).then(([app, fs]) => ({ fs, db: fs.getFirestore(app.initializeApp(window.FIREBASE_CONFIG)) }));
    fbPromise.catch(() => { fbPromise = null; });
    return fbPromise;
  }

  async function saveRemote(entry) {
    const { fs, db } = await firebase();
    await fs.addDoc(fs.collection(db, "scores"), { ...entry, playedAt: fs.serverTimestamp() });
  }

  async function topScores() {
    const { fs, db } = await firebase();
    const snap = await fs.getDocs(fs.query(fs.collection(db, "scores"), fs.where("score", ">", 0), fs.orderBy("score", "desc"), fs.limit(10)));
    return snap.docs.map((d) => {
      const v = d.data();
      return { ...v, when: v.playedAt?.toDate?.() || new Date(v.playedAtLocal) };
    });
  }

  async function fillLeaderboard(box, mine) {
    const online = firebaseReady();
    box.replaceChildren(el("h4", null, online ? "Top scores" : "Your best scores"), el("p", "game-board-note", "Loading…"));
    let rows;
    try {
      rows = online ? await topScores() : loadLocal().filter((r) => r.score > 0).slice(0, 10).map((r) => ({ ...r, when: new Date(r.playedAtLocal) }));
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
      li.append(
        el("span", "gs-nick", r.nickname),
        el("span", "gs-score", String(r.score)),
        el("span", "gs-when", isNaN(r.when) ? "" : r.when.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })),
      );
      ol.append(li);
    }
    box.append(ol);
  }

  // number keys 1-6 pick an answer
  document.addEventListener("keydown", (e) => {
    if (!game.timer || e.target.matches("input, select, textarea")) return;
    const n = parseInt(e.key, 10);
    if (n >= 1 && n <= CHOICES && game.round) answer(game.round.choices[n - 1]);
  });

  window.JerryGame = {
    show(d) {
      deps = d;
      if (!panel().children.length) startScreen();
    },
    // leaving the Game tab ends whatever was going on
    hide() {
      if (!panel() || !panel().children.length) return;
      game.token++;
      stopTimer();
      stopAudio();
      game.next = null;
      panel().replaceChildren();
    },
  };
})();
