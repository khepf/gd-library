/* =========================================================
   Guess the Year: a random song from a random GD or JG show, joined mid-song.
   Pick the year from six choices within 15 seconds. Three misses and your game ends.
   Loaded before app.js; app.js calls JerryGame.show({ api, ARTISTS, cueTape }, roomCode) from its router.

   Solo and multiplayer are the same game. Every game is a room with a 4-letter code, and anyone can
   drop in at any time with the code or the #/game/ABCD link. They play from the current song with their
   own score and three lives. The answer shows once everyone still playing has answered, and any player
   can press Next. When firebase-config.js isn't filled in (or Firebase won't sign in), the room lives
   only in this browser, so the game still works but nobody else can join.

   Firestore layout (see firestore.rules):
     rooms/{CODE}                 { host, n, phase: play|reveal, round, used }
     rooms/{CODE}/players/{uid}   { nickname, score, correct, rounds, lives, answered, last: { n, year, points }, left }
   Each player writes only their own player doc. Any player in the room can move the room on;
   those writes are transactions, so two players pressing Next at once can't skip a song.
   When a player's game ends, their score goes to "scores" (Firestore when set up, and always localStorage).
   ========================================================= */
(() => {
  "use strict";

  const ROUND_SECONDS = 15;
  const LIVES = 3;
  const CHOICES = 6;
  const FIRST_YEAR = 1965, LAST_YEAR = 1995;
  const BASE_POINTS = 100, POINTS_PER_SECOND = 10; // a correct answer scores 100 + 10 per second left
  const LOAD_TIMEOUT_MS = 12000; // a tape that won't start in this time is swapped for another, no penalty
  const GRACE_MS = 15000; // the answer shows this long after the clock runs out, even if someone never answered
  const FIREBASE_VERSION = "12.10.0";
  const LOCAL_KEY = "gdvault:game:scores";
  const NICK_KEY = "gdvault:game:nick";
  const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I or O, which look like 1 and 0
  const ROOM_LIFETIME_MS = 24 * 60 * 60 * 1000; // for an optional Firestore TTL policy on expireAt
  const USED_KEEP = 300; // how many played shows a room remembers, so songs don't repeat
  const OPEN_ROOM_MS = 5 * 60 * 1000; // a room that hasn't moved on in this long isn't listed as going on
  const ROOMS_REFRESH_MS = 30000;     // how often the menu's list of games refreshes
  const ROOMS_IDLE_MS = 5 * 60 * 1000; // ...until nobody has touched the page for this long; it picks up again on the next tap or key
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

  let deps = null; // { api, ARTISTS, cueTape } from app.js
  const audio = new Audio();
  audio.preload = "auto";
  audio.crossOrigin = "anonymous";

  const live = {
    store: null,      // where the room is kept: Firestore, or this browser only (see remoteStore / localStore)
    code: null,       // room code; null when not in a game
    uid: null,
    nickname: "",
    note: "",         // why this game is offline, if it is
    room: null,
    players: [],
    unwatch: null,
    session: 0,       // bumped on entering or leaving a room; stale listeners check it
    token: 0,         // bumped on every song; a stale clip checks it
    shownRound: "",   // "n:url" of the song whose question is on screen
    shownReveal: -1,  // song number whose answer is on screen
    shownFirst: false,
    over: false,      // my game-over screen is up
    saved: false,     // this run's score has been saved
    answering: false, // the year buttons are live
    askedReveal: -1,  // song number I've already asked to reveal
    advancing: false, // I'm looking up the next song
    swapping: false,  // I'm replacing a tape that won't play
    next: null,       // the next song, looked up while the answer is showing
    kick: false,      // get the room going once it has loaded (I joined a game nobody was moving on)
    advanceErr: null, // [message, fromN] when looking up the next song failed before its screen was up
    elapsed: 0,
    timer: null,
    grace: null,
  };

  // ---------------------------------------------------------
  // picking a song
  // ---------------------------------------------------------
  async function pickRound(used) {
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
        const track = pick(songs);
        // what goes in the room doc: plain data everyone can play from
        return {
          artist, year, date: show.date,
          venue: show.venue || "", location: show.location || "",
          recId: rec.id, title: track.title, url: track.url, duration: track.duration || 0,
          frac: 0.2 + Math.random() * 0.5, // where in the song the clip starts, the same for everyone
          choices,
        };
      } catch { /* try another show */ }
    }
    throw new Error("Couldn't find a tape to play. Check your connection and try again.");
  }
  const usedSet = () => new Set(live.room?.used || []);
  const showKey = (round) => `${round.artist}:${round.date}`;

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

  // Load the track, jump to `frac` of the way in, and play.
  // Resolves once sound is coming out; rejects if the tape won't load.
  // isCurrent() says whether the round that asked for this clip is still the one on screen.
  function playClip(track, { frac, isCurrent }) {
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
    live.elapsed = 0;
    let last = performance.now();
    live.timer = setInterval(() => {
      const now = performance.now();
      if (!audio.paused && audio.readyState >= 3) live.elapsed += (now - last) / 1000;
      last = now;
      const left = Math.max(0, ROUND_SECONDS - live.elapsed);
      const fill = $(".game-timer-fill"), num = $(".game-timer-num");
      if (fill) fill.style.transform = `scaleX(${left / ROUND_SECONDS})`;
      if (num) num.textContent = String(Math.ceil(left));
      if (fill) fill.classList.toggle("hurry", left <= 5);
      if (left <= 0) onTimeUp();
    }, 100);
  }
  function stopTimer() {
    clearInterval(live.timer);
    live.timer = null;
  }

  // ---------------------------------------------------------
  // where a room is kept
  // ---------------------------------------------------------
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
  // and the rules use it so players can only write their own entry.
  async function signIn() {
    const fb = await firebase();
    await fb.auth.authStateReady();
    if (!fb.auth.currentUser) await fb.authLib.signInAnonymously(fb.auth);
    return fb.auth.currentUser.uid;
  }

  // Both stores have the same shape:
  //   watch(onRoom, onPlayers, onError) -> unwatch
  //   getMe() -> my player doc or null
  //   setMe(doc), updateMe(patch)
  //   changeRoom(fn): fn(room) returns a patch, or null to leave the room alone. Resolves to whether it changed.
  function remoteStore({ fs, db }, code, uid) {
    const expireAt = () => fs.Timestamp.fromMillis(Date.now() + ROOM_LIFETIME_MS);
    const roomRef = fs.doc(db, "rooms", code);
    const meRef = fs.doc(db, "rooms", code, "players", uid);
    return {
      online: true,
      watch(onRoom, onPlayers, onError) {
        const a = fs.onSnapshot(roomRef, (s) => onRoom(s.data() || null), onError);
        const b = fs.onSnapshot(fs.collection(db, "rooms", code, "players"),
          (s) => onPlayers(s.docs.map((d) => ({ id: d.id, ...d.data() }))), onError);
        return () => { a(); b(); };
      },
      getMe: async () => { const s = await fs.getDoc(meRef); return s.exists() ? s.data() : null; },
      setMe: (doc) => fs.setDoc(meRef, { ...doc, joinedAt: fs.serverTimestamp(), expireAt: expireAt() }),
      updateMe: (patch) => fs.updateDoc(meRef, patch),
      changeRoom: (fn) => fs.runTransaction(db, async (t) => {
        const s = await t.get(roomRef);
        const patch = s.exists() ? fn(s.data()) : null;
        if (patch) t.update(roomRef, { ...patch, updatedAt: fs.serverTimestamp(), expireAt: expireAt() });
        return !!patch;
      }),
    };
  }

  // a room only this browser can see: no Firebase, or Firebase wouldn't let us in
  function localStore(room) {
    let me = null, subs = null;
    const emit = () => queueMicrotask(() => {
      if (!subs) return;
      subs.onRoom({ ...room });
      subs.onPlayers(me ? [{ id: "me", ...me }] : []);
    });
    return {
      online: false,
      watch(onRoom, onPlayers) { subs = { onRoom, onPlayers }; emit(); return () => { subs = null; }; },
      getMe: async () => me,
      setMe: async (doc) => { me = { ...doc }; emit(); },
      updateMe: async (patch) => { Object.assign(me, patch); emit(); },
      changeRoom: async (fn) => {
        const patch = fn({ ...room });
        if (patch) { Object.assign(room, patch); emit(); }
        return !!patch;
      },
    };
  }

  const newRoom = (host) => ({ host, n: -1, phase: "reveal", round: null, used: [] });

  // A fresh run: score 0, full lives. `answered` is set so the current song counts for me if it's still being played.
  const freshRun = (room) => ({
    score: 0, correct: 0, rounds: 0, lives: LIVES, last: null, left: false,
    answered: room && room.phase === "play" ? room.n - 1 : room ? room.n : -1,
  });

  function failText(err) {
    if (err.userMessage) return err.userMessage;
    if (err.code === "auth/operation-not-allowed" || err.code === "auth/admin-restricted-operation")
      return "Rooms need Anonymous sign-in turned on in Firebase (Authentication › Sign-in method).";
    if (err.code === "permission-denied") return "Firebase refused that. Check that the latest firestore.rules are published.";
    return `Something went wrong: ${err.code || err.message}`;
  }
  const userError = (msg) => Object.assign(new Error(msg), { userMessage: msg });

  // ---------------------------------------------------------
  // starting, joining and leaving
  // ---------------------------------------------------------
  async function startGame(nickname) {
    unlockAudio();
    screen(el("p", "game-status", "Starting a game…"));
    let store = null, code = null, uid = "me", note = "";
    if (firebaseReady()) {
      try {
        uid = await signIn();
        const fb = await firebase();
        const { fs, db } = fb;
        for (let i = 0; i < 10 && !code; i++) {
          const c = Array.from({ length: 4 }, () => CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)]).join("");
          if (!(await fs.getDoc(fs.doc(db, "rooms", c))).exists()) code = c;
        }
        if (!code) throw userError("Couldn't find a free room code.");
        await fs.setDoc(fs.doc(db, "rooms", code), {
          ...newRoom(uid), createdAt: fs.serverTimestamp(), updatedAt: fs.serverTimestamp(), expireAt: fs.Timestamp.fromMillis(Date.now() + ROOM_LIFETIME_MS),
        });
        store = remoteStore(fb, code, uid);
      } catch (err) {
        note = `Couldn't open an online room (${failText(err)}), so friends can't join this game.`;
        store = null; code = null; uid = "me";
      }
    }
    if (!store) { store = localStore(newRoom("me")); code = "local"; } // lowercase: never matches a real room code
    await store.setMe({ nickname, ...freshRun(null) });
    enter(store, code, uid, nickname, note);
    advance(-1);
  }

  async function joinGame(code, nickname) {
    const uid = await signIn();
    const fb = await firebase();
    const { fs, db } = fb;
    const snap = await fs.getDoc(fs.doc(db, "rooms", code));
    if (!snap.exists()) throw userError(`There's no game ${code}. Check the code with whoever sent it.`);
    const room = snap.data();
    const store = remoteStore(fb, code, uid);
    const mine = await store.getMe();
    if (mine && mine.lives > 0) {
      // back after a reload or a dropped connection: keep the score, and catch up with the current song
      await store.updateMe({ nickname, left: false, answered: freshRun(room).answered });
    } else {
      await store.setMe({ nickname, ...freshRun(room) });
    }
    enter(store, code, uid, nickname, "");
    live.kick = true; // if nobody else is playing, the first render moves the game on

  }

  function enter(store, code, uid, nickname, note) {
    if (live.unwatch) live.unwatch();
    Object.assign(live, {
      store, code, uid, nickname, note, room: null, players: [],
      shownRound: "", shownReveal: -1, shownFirst: false, over: false, saved: false,
      answering: false, askedReveal: -1, advancing: false, swapping: false, next: null, kick: false, advanceErr: null,
    });
    const session = ++live.session;
    if (store.online && location.hash !== `#/game/${code}`) location.hash = `#/game/${code}`; // so a reload rejoins
    screen(el("p", "game-status", "Starting…"));
    const onError = (err) => session === live.session && errorScreen(failText(err));
    live.unwatch = store.watch(
      (room) => { if (session !== live.session) return; live.room = room; render(); },
      (players) => { if (session !== live.session) return; live.players = players.sort(byScore); render(); },
      onError,
    );
  }

  // quiet: the router is already moving somewhere else, so don't touch the screen or the URL
  function leave({ quiet = false } = {}) {
    const { store, code } = live;
    if (!code) return;
    live.session++;
    live.token++;
    if (live.unwatch) live.unwatch();
    live.unwatch = null;
    live.code = null;
    live.answering = false;
    clearTimeout(live.grace);
    stopTimer();
    stopAudio();
    // stay on the room's list (so the scores still show), but nobody waits for my answers
    store.updateMe({ left: true }).catch(() => { /* best effort */ });
    if (!quiet) {
      startScreen();
      if (location.hash !== "#/game") location.hash = "#/game";
    }
  }

  // ---------------------------------------------------------
  // who's who
  // ---------------------------------------------------------
  const byScore = (a, b) => b.score - a.score || a.nickname.localeCompare(b.nickname);
  const me = () => live.players.find((p) => p.id === live.uid);
  const playing = (p) => p && p.lives > 0 && !p.left;
  // a player who also missed the song before this one has probably closed the tab: don't hold the room up for them
  const away = (p, n) => (p.answered ?? -1) < n - 1;
  const waitingOn = (n) => live.players.filter((p) => playing(p) && !away(p, n));
  const others = () => live.players.filter((p) => p.id !== live.uid && !p.left);

  // ---------------------------------------------------------
  // what to show: everything follows the room and player docs
  // ---------------------------------------------------------
  const panel = () => $("#gamePanel");
  function screen(...nodes) {
    panel().classList.remove("menu");
    panel().replaceChildren(...nodes);
  }

  function render() {
    const r = live.room;
    if (!live.code || !me()) return;
    if (!r) return closedScreen();
    if (live.over) return refreshOver();
    if (live.kick) { live.kick = false; maybeAutoAdvance(); }
    if (r.n < 0) return firstScreen();
    if (r.phase === "play") {
      if (live.shownRound !== `${r.n}:${r.round.url}`) startRound();
      else refreshRound();
      maybeReveal();
    } else {
      if (live.shownReveal !== r.n) revealScreen();
      else refreshReveal();
    }
  }

  function hud() {
    const m = me() || { score: 0, lives: LIVES };
    const h = el("div", "game-hud");
    h.append(
      el("span", "game-nick", live.nickname),
      el("span", "game-score", `Score ${m.score}`),
      el("span", "game-lives", "♥".repeat(Math.max(0, m.lives)) + "♡".repeat(LIVES - Math.max(0, m.lives))),
    );
    h.querySelector(".game-lives").setAttribute("aria-label", `${m.lives} of ${LIVES} lives left`);
    return h;
  }

  // the room code and invite button, then everyone else in the game
  function roomBar() {
    const bar = el("div", "game-room");
    if (live.store.online) {
      const info = el("div", "game-room-info");
      info.append(el("span", null, "Room "), el("strong", "game-room-code", live.code));
      const copy = el("button", "chip game-invite", "Invite a friend");
      copy.type = "button";
      copy.addEventListener("click", async () => {
        const url = `${location.origin}${location.pathname}#/game/${live.code}`;
        try {
          if (navigator.share && matchMedia("(pointer: coarse)").matches) await navigator.share({ title: "Guess the Year", url });
          else { await navigator.clipboard.writeText(url); copy.textContent = "Link copied!"; }
        } catch (err) { if (err.name !== "AbortError") copy.textContent = url; }
      });
      info.append(copy);
      bar.append(info);
    } else if (live.note) {
      bar.append(el("p", "game-saving", live.note));
    }
    bar.append(el("ul", "game-players"));
    fillPlayers(bar.querySelector(".game-players"));
    return bar;
  }

  function fillPlayers(ul) {
    if (!ul) return;
    const r = live.room, list = others();
    ul.hidden = !list.length;
    if (!list.length) return;
    const meNow = me();
    ul.replaceChildren(...[meNow, ...list].filter(Boolean).sort(byScore).map((p) => {
      const li = el("li", p.id === live.uid ? "mine" : null);
      let state = "";
      if (!playing(p)) state = "out";
      else if (r && r.n >= 0 && r.phase === "play") state = (p.answered ?? -1) >= r.n ? "✓" : away(p, r.n) ? "away" : "…";
      li.append(
        el("span", "gp-nick", p.id === live.uid ? `${p.nickname} (you)` : p.nickname),
        el("span", "gp-lives", playing(p) ? "♥".repeat(p.lives) : ""),
        el("span", "gp-score", String(p.score)),
        el("span", "gp-state", state),
      );
      return li;
    }));
  }

  function refreshTop() {
    panel().querySelector(".game-hud")?.replaceWith(hud());
    fillPlayers(panel().querySelector(".game-players"));
  }

  function quitButton(text = "End game") {
    const b = el("button", "game-quit", text);
    b.addEventListener("click", quit);
    return b;
  }

  function firstScreen() {
    if (live.shownFirst) { refreshTop(); return; }
    live.shownFirst = true;
    const status = el("div", "game-status", "Finding a tape…");
    status.setAttribute("role", "status");
    screen(hud(), roomBar(), status, el("div", "game-advance"), quitButton());
    showAdvanceErr();
  }

  // ---------------------------------------------------------
  // a song
  // ---------------------------------------------------------
  async function startRound() {
    const r = live.room.round, n = live.room.n;
    live.shownRound = `${n}:${r.url}`;
    live.answering = false;
    const token = ++live.token;
    stopTimer();
    clearTimeout(live.grace);

    const status = el("div", "game-status", "Loading the tape…");
    status.setAttribute("role", "status");
    const bar = el("div", "game-timer");
    bar.append(el("div", "game-timer-fill"), el("span", "game-timer-num", String(ROUND_SECONDS)));
    const grid = el("div", "game-choices");
    r.choices.forEach((y, i) => {
      const b = el("button", "game-choice", String(y));
      b.dataset.year = y;
      b.disabled = true;
      b.title = `Press ${i + 1}`;
      b.addEventListener("click", () => submit(y));
      grid.append(b);
    });
    const waiting = el("p", "live-waiting");
    const outRow = el("div", "game-advance");
    screen(hud(), roomBar(), status, bar, grid, waiting, outRow, quitButton());

    const m = me();
    const mine = playing(m) && (m.answered ?? -1) < n;
    if (!mine) {
      bar.remove();
      if (playing(m)) status.textContent = "Locked in.";
      else outControls(outRow, status);
    }
    updateWaiting();

    try {
      await playClip(r, { frac: r.frac, isCurrent: () => token === live.token });
    } catch {
      if (token !== live.token) return;
      // the tape won't play. If nobody has answered yet, swap it for everyone; otherwise guess blind.
      if (!waitingOn(n).some((p) => (p.answered ?? -1) >= n)) { status.textContent = "That tape won't play. Finding another…"; swapTape(n, r.url); return; }
      status.textContent = "This tape won't play for you. Take a guess anyway!";
    }
    if (token !== live.token) return;
    // move on if someone never answers (they dropped out); counted from when my clip started
    live.grace = setTimeout(() => forceReveal(n), ROUND_SECONDS * 1000 + GRACE_MS);
    if (!mine || live.over) return;
    if (status.textContent === "Loading the tape…") status.textContent = "Which year?";
    grid.querySelectorAll(".game-choice").forEach((b) => { b.disabled = false; });
    live.answering = true;
    startTimer(() => submit(null));
  }

  function refreshRound() {
    refreshTop();
    updateWaiting();
  }

  function updateWaiting() {
    const w = panel().querySelector(".live-waiting");
    if (!w || !live.room || !others().length) { if (w) w.textContent = ""; return; }
    const n = live.room.n;
    const list = waitingOn(n);
    const still = list.filter((p) => (p.answered ?? -1) < n);
    w.textContent = still.length
      ? `${list.length - still.length} of ${list.length} answered. Waiting for ${still.map((p) => p.nickname).join(", ")}…`
      : "Everyone's in!";
  }

  // out of lives while the game carries on: listen along, or start over in the same room
  function outControls(box, status) {
    status.textContent = "You're out. Listening in…";
    const again = el("button", "chip chip-go", "Play again");
    again.addEventListener("click", playAgain);
    const score = el("button", "chip", "See your score");
    score.addEventListener("click", overScreen);
    const b = el("div", "game-buttons");
    b.append(again, score);
    box.replaceChildren(b);
  }

  async function submit(year) {
    if (!live.answering) return;
    live.answering = false;
    stopTimer();
    const r = live.room.round, n = live.room.n, m = me();
    const left = Math.max(0, Math.ceil(ROUND_SECONDS - live.elapsed));
    const right = year === r.year;
    const points = right ? BASE_POINTS + POINTS_PER_SECOND * left : 0;

    panel().querySelectorAll(".game-choice").forEach((b) => {
      b.disabled = true;
      if (Number(b.dataset.year) === year) b.classList.add("picked");
    });
    panel().querySelector(".game-timer")?.remove();
    const status = panel().querySelector(".game-status");
    status.textContent = year == null ? "Time's up." : "Locked in.";

    try {
      await live.store.updateMe({
        score: m.score + points, correct: m.correct + (right ? 1 : 0), rounds: m.rounds + 1,
        lives: right ? m.lives : m.lives - 1, answered: n, last: { n, year, points },
      });
    } catch (err) {
      status.textContent = `Your answer didn't reach the room (${err.code || err.message}).`;
    }
  }

  // ---------------------------------------------------------
  // moving the room on: any player can, and the room only takes the first
  // ---------------------------------------------------------
  function maybeReveal() {
    const r = live.room, n = r.n;
    if (r.phase !== "play" || live.askedReveal >= n) return;
    if (waitingOn(n).every((p) => (p.answered ?? -1) >= n)) forceReveal(n);
  }

  function forceReveal(n) {
    if (live.askedReveal >= n) return;
    live.askedReveal = n;
    live.store.changeRoom((r) => (r.n === n && r.phase === "play" ? { phase: "reveal" } : null))
      .catch(() => { live.askedReveal = n - 1; });
  }

  async function advance(fromN) {
    if (live.advancing) return;
    live.advancing = true;
    const session = live.session;
    advanceMsg("Finding the next tape…", fromN);
    try {
      let round;
      try { round = await (live.next || pickRound(usedSet())); }
      catch { round = await pickRound(usedSet()); } // the prefetch failed; one more go
      finally { live.next = null; }
      if (session !== live.session) return;
      await live.store.changeRoom((r) => (r.n === fromN && r.phase === "reveal"
        ? { n: fromN + 1, phase: "play", round, used: [...(r.used || []), showKey(round)].slice(-USED_KEEP) }
        : null)); // false: someone else moved on first, and their song plays
    } catch (err) {
      if (session === live.session) advanceMsg(failText(err), fromN, true);
    } finally {
      live.advancing = false;
    }
  }

  async function swapTape(n, url) {
    if (live.swapping) return;
    live.swapping = true;
    const session = live.session;
    try {
      const round = await pickRound(usedSet());
      if (session !== live.session) return;
      await live.store.changeRoom((r) => (r.n === n && r.phase === "play" && r.round.url === url
        ? { round, used: [...(r.used || []), showKey(round)].slice(-USED_KEEP) }
        : null));
    } catch (err) {
      if (session !== live.session) return;
      const status = panel().querySelector(".game-status");
      if (status) status.textContent = failText(err);
      forceReveal(n); // give up on this song without costing anyone a life
    } finally {
      live.swapping = false;
    }
  }

  // shown in the .game-advance box: progress, or an error with a retry button
  function advanceMsg(text, fromN, failed = false) {
    const box = panel().querySelector(".game-advance");
    live.advanceErr = failed && !box ? [text, fromN] : null;
    if (!box) return;
    const p = el("p", failed ? "game-saving is-wrong" : "game-saving", text);
    if (!failed) {
      box.querySelector(".game-buttons button.chip-go")?.setAttribute("disabled", "");
      box.querySelector(".game-saving")?.remove();
      box.append(p);
      return;
    }
    const retry = el("button", "chip chip-go", "Try again");
    retry.addEventListener("click", () => advance(fromN));
    const b = el("div", "game-buttons");
    b.append(retry);
    box.replaceChildren(p, b);
  }

  function showAdvanceErr() {
    if (live.advanceErr) advanceMsg(...live.advanceErr, true);
  }

  // when I join or restart and nobody else is playing, don't make me press Next
  function maybeAutoAdvance() {
    const r = live.room;
    if (!r || r.phase !== "reveal" || live.over) return;
    if (r.n < 0 || !others().some(playing)) advance(r.n);
  }

  // ---------------------------------------------------------
  // the answer
  // ---------------------------------------------------------
  function revealScreen() {
    const r = live.room.round, n = live.room.n;
    live.shownReveal = n;
    live.answering = false;
    live.token++; // a clip still loading for this song shouldn't start the clock
    stopTimer();
    clearTimeout(live.grace);
    const m = me();
    const mine = m.last && m.last.n === n ? m.last : null;

    const status = el("div", "game-status");
    if (mine) {
      status.textContent = mine.points ? `Right! +${mine.points}` : mine.year == null ? `Time's up. It was ${r.year}.` : `Nope, it was ${r.year}.`;
      status.classList.add(mine.points ? "is-right" : "is-wrong");
    } else {
      status.textContent = `It was ${r.year}.`;
    }

    const grid = el("div", "game-choices");
    for (const y of r.choices) {
      const b = el("button", "game-choice", String(y));
      b.disabled = true;
      if (y === r.year) b.classList.add("right");
      else if (mine && y === mine.year) b.classList.add("wrong");
      grid.append(b);
    }

    const { ARTISTS } = deps;
    const card = el("div", "game-reveal");
    card.append(
      el("div", "game-reveal-song", r.title),
      el("div", "game-reveal-show", `${ARTISTS[r.artist].name} · ${fmtLongDate(r.date)}`),
      el("div", "game-reveal-venue", [r.venue, r.location].filter(Boolean).join(", ")),
    );
    const listen = el("a", "game-reveal-link", "Hear the whole show →");
    listen.href = `#/${r.artist}/${r.year}/${r.date}/${encodeURIComponent(r.recId)}`;
    listen.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return; // a new tab: leave the game running
      e.preventDefault();
      if (others().some(playing)) { window.open(listen.href, "_blank", "noopener"); return; } // friends are still playing
      // on your own: end the game (saving the score) and open the tape on this song, carrying on from where the clip is
      deps.cueTape?.({ id: r.recId, url: r.url, time: audio.currentTime || 0 });
      quit();
      location.hash = listen.getAttribute("href");
    });
    card.append(listen);

    screen(hud(), roomBar(), status, grid, card, el("div", "game-advance"));
    refreshReveal();
    showAdvanceErr();
    panel().querySelector(".game-advance .chip-go")?.focus({ preventScroll: true });

    // the music keeps playing over the answer; look up the next song meanwhile
    if (playing(m) && n >= 0) {
      live.next = pickRound(usedSet());
      live.next.catch(() => { /* surfaces when Next is pressed */ });
    }
  }

  function refreshReveal() {
    refreshTop();
    const box = panel().querySelector(".game-advance");
    if (!box || live.advancing) return;
    const m = me(), n = live.room.n;
    const b = el("div", "game-buttons");
    if (playing(m)) {
      const next = el("button", "chip chip-go", "Next song");
      next.addEventListener("click", () => advance(n));
      const end = el("button", "chip", "End game");
      end.addEventListener("click", quit);
      b.append(next, end);
    } else {
      const score = el("button", "chip chip-go", "See your score");
      score.addEventListener("click", overScreen);
      b.append(score);
      if (others().some(playing)) {
        const again = el("button", "chip", "Play again");
        again.addEventListener("click", playAgain);
        b.append(again);
      }
    }
    box.replaceChildren(b);
  }

  // ---------------------------------------------------------
  // the end of my game
  // ---------------------------------------------------------
  // End game / Quit: my run ends here, and my score is saved
  function quit() {
    if (playing(me())) live.store.updateMe({ lives: 0 }).catch(() => { /* best effort */ });
    overScreen();
  }

  async function playAgain() {
    live.over = false;
    live.saved = false;
    live.shownRound = "";
    live.shownReveal = -1;
    unlockAudio();
    try { await live.store.updateMe(freshRun(live.room)); }
    catch (err) { errorScreen(failText(err)); return; }
    render();
    maybeAutoAdvance();
  }

  function overScreen() {
    live.over = true;
    live.answering = false;
    live.token++;
    stopTimer();
    clearTimeout(live.grace);
    stopAudio();
    const m = me();
    const entry = { nickname: m.nickname, score: m.score, correct: m.correct, rounds: m.rounds, playedAtLocal: new Date().toISOString() };

    const saving = el("p", "game-saving", "");
    const again = el("button", "chip chip-go", "Play again");
    again.addEventListener("click", playAgain);
    const menu = el("button", "chip", "Back to the menu");
    menu.addEventListener("click", () => leave());
    const buttons = el("div", "game-buttons");
    buttons.append(again, menu);
    const board = el("div", "game-board");
    screen(
      el("h3", null, "Game over"),
      el("div", "game-final", String(entry.score)),
      el("p", "game-final-sub", `${entry.nickname}: ${entry.correct} right out of ${entry.rounds} songs`),
      saving, el("p", "live-waiting game-still"), buttons, roomBar(), board,
    );
    refreshOver();
    if (live.saved) { fillLeaderboard(board); return; }
    live.saved = true;
    saveScore(entry, saving, board);
  }

  function refreshOver() {
    fillPlayers(panel().querySelector(".game-players"));
    const still = panel().querySelector(".game-still");
    if (!still) return;
    const list = others().filter(playing);
    still.textContent = list.length ? `Still playing: ${list.map((p) => p.nickname).join(", ")}. Press Play again to jump back in.` : "";
  }

  async function saveScore(entry, saving, board) {
    saveLocal(entry);
    window.dataLayer?.push({ event: "game_over", game_score: entry.score, game_rounds: entry.rounds, game_players: live.players.length });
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

  function closedScreen() {
    stopTimer();
    stopAudio();
    const back = el("button", "chip chip-go", "Back to the menu");
    back.addEventListener("click", () => leave());
    const b = el("div", "game-buttons");
    b.append(back);
    screen(el("h3", null, "Game ended"), el("p", "game-intro", "This game isn't around any more."), b);
  }

  function errorScreen(msg) {
    stopTimer();
    stopAudio();
    const back = el("button", "chip chip-go", "Back to the menu");
    back.addEventListener("click", () => leave());
    const b = el("div", "game-buttons");
    b.append(back);
    screen(el("p", "game-status is-wrong", msg), b);
  }

  function fmtLongDate(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    if (!m || !d) return String(y);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  }

  // ---------------------------------------------------------
  // the menu
  // ---------------------------------------------------------
  function cleanNick(s) {
    return String(s).replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 20);
  }

  // A nickname, a Start button, and (when rooms can work) the games going on now, each with a Join button.
  // roomCode: from a #/game/ABCD invite link; that game goes at the top of the list.
  function startScreen(roomCode) {
    live.token++;
    stopTimer();
    stopAudio();
    const online = firebaseReady();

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
    // the nickname to play under: what was typed, or a guest name like Guest482913
    const getNick = () => {
      const nick = cleanNick(input.value);
      try { localStorage.setItem(NICK_KEY, nick); } catch { /* ignore */ }
      return nick || `Guest${randInt(100000, 999999)}`;
    };

    const rules = el("ul", "game-rules");
    for (const t of [`${ROUND_SECONDS} seconds per song`, "3 misses and your game's over",
      ...(online ? ["Anyone can join a game that's going on"] : [])]) rules.append(el("li", null, t));

    const msg = el("p", "game-saving", "Leave the nickname blank to play as a guest.");
    const go = el("button", roomCode ? "chip" : "chip chip-go", "Start a game");
    go.type = "button";
    const row = el("div", "game-buttons");
    row.append(go);

    // while starting or joining, every button on the menu is off (the games list redraws, so it checks this too)
    const state = { busy: false };
    const busy = (on) => {
      state.busy = on;
      panel().querySelectorAll("button.chip").forEach((b) => { b.disabled = on; });
    };
    go.addEventListener("click", () => { busy(true); startGame(getNick()); });
    const join = async (code) => {
      const nick = getNick();
      unlockAudio();
      busy(true);
      msg.textContent = `Joining game ${code}…`;
      try { await joinGame(code, nick); }
      catch (err) { msg.textContent = failText(err); busy(false); }
    };

    const rooms = online ? el("div", "game-rooms") : null;
    const board = el("div", "game-board");
    fillLeaderboard(board);

    screen(
      el("h3", null, "Guess the Year"),
      el("p", "game-intro", "Hear a song from a live Grateful Dead or Jerry Garcia tape, joined somewhere in the middle. Name the year it was played."),
      nickRow, rules, row, msg, ...(rooms ? [rooms] : []), board,
    );
    if (rooms) {
      rooms.append(el("h4", null, "Games going on now"), el("p", "game-board-note", "Looking for games…"));
      watchRooms(rooms, roomCode, join, state);
    }
    if (!matchMedia("(pointer: coarse)").matches) input.focus();
  }

  // the games that have moved on in the last few minutes and still have someone playing
  async function openRooms() {
    await signIn(); // rooms can only be read signed in
    const { fs, db } = await firebase();
    const since = fs.Timestamp.fromMillis(Date.now() - OPEN_ROOM_MS);
    const snap = await fs.getDocs(fs.query(fs.collection(db, "rooms"),
      fs.where("updatedAt", ">", since), fs.orderBy("updatedAt", "desc"), fs.limit(20)));
    const rooms = await Promise.all(snap.docs.map(async (d) => {
      const room = d.data();
      const ps = await fs.getDocs(fs.collection(db, "rooms", d.id, "players"));
      const players = ps.docs.map((p) => ({ id: p.id, ...p.data() }))
        .filter((p) => playing(p) && !away(p, room.n)).sort(byScore);
      return { code: d.id, ...room, players };
    }));
    return rooms.filter((r) => r.players.length);
  }

  // Keeps the games list fresh, but only while someone's looking: it pauses while the tab is hidden
  // (or the phone is locked), and after ROOMS_IDLE_MS with no taps, clicks or keys. It catches up as soon as they're back.
  function watchRooms(box, invited, join, state) {
    const WAKE = ["pointerdown", "keydown", "visibilitychange"];
    Object.assign(state, { active: Date.now(), timer: null, loading: false, paused: false });
    const looking = () => document.visibilityState === "visible" && Date.now() - state.active < ROOMS_IDLE_MS;
    const stop = () => { clearTimeout(state.timer); WAKE.forEach((t) => document.removeEventListener(t, wake)); };
    const refresh = async () => {
      clearTimeout(state.timer);
      if (state.loading) return;
      state.loading = true;
      state.paused = false;
      await fillRooms(box, invited, join, state);
      state.loading = false;
      if (!box.isConnected) { stop(); return; }
      state.timer = setTimeout(tick, ROOMS_REFRESH_MS);
    };
    const tick = () => {
      if (!box.isConnected) { stop(); return; }
      if (looking()) { refresh(); return; }
      state.paused = true;
      if (!box.querySelector(".game-rooms-paused")) box.append(el("p", "game-board-note game-rooms-paused", "Paused while you're away. Tap anywhere to update."));
    };
    function wake() {
      if (!box.isConnected) { stop(); return; }
      if (document.visibilityState !== "visible") return;
      state.active = Date.now();
      if (state.paused) refresh();
    }
    WAKE.forEach((t) => document.addEventListener(t, wake));
    refresh();
  }

  // Draws the list of games into box.
  // invited: a room code from an invite link, listed first even if it looks quiet.
  async function fillRooms(box, invited, join, state) {
    let rooms = null, err = null;
    try { rooms = await openRooms(); } catch (e) { err = e; }
    if (!box.isConnected) return;
    if (state.busy) return; // don't redraw the buttons out from under a join that's under way

    const parts = [el("h4", null, "Games going on now")];
    if (err) {
      parts.push(el("p", "game-board-note", `Couldn't look for games (${failText(err)}).`));
      box.replaceChildren(...parts);
      return;
    }
    if (invited && !rooms.some((r) => r.code === invited)) rooms.unshift({ code: invited, players: [], n: -1, invite: true });
    else if (invited) rooms.sort((a, b) => (b.code === invited) - (a.code === invited));
    if (!rooms.length) {
      parts.push(el("p", "game-board-note", "Nobody's playing right now. Start a game and it'll show up here for others to join."));
      box.replaceChildren(...parts);
      return;
    }
    const ul = el("ul", "game-room-list");
    for (const r of rooms) {
      const li = el("li", r.code === invited ? "invited" : null);
      const info = el("div", "grl-info");
      if (r.invite) {
        info.append(el("div", "grl-who", "The game from your invite link"),
          el("div", "grl-detail", `Room ${r.code}: it hasn't moved on lately, but you can try joining.`));
      } else {
        const song = r.n < 0 ? "Just starting" : r.phase === "play" ? `On song ${r.n + 1}` : `Song ${r.n + 1} just finished`;
        const who = r.players.slice(0, 4).map((p) => `${p.nickname} (${p.score})`).join(", ")
          + (r.players.length > 4 ? ` and ${r.players.length - 4} more` : "");
        info.append(
          el("div", "grl-who", who),
          el("div", "grl-detail", `${song} · ${r.players.length} playing${r.code === invited ? " · you're invited" : ""}`),
        );
      }
      const btn = el("button", r.code === invited ? "chip chip-go" : "chip", "Join");
      btn.type = "button";
      btn.addEventListener("click", () => join(r.code));
      li.append(info, btn);
      ul.append(li);
    }
    parts.push(ul);
    box.replaceChildren(...parts);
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

  // mine: the entry just saved, to highlight it
  async function fillLeaderboard(box, mine) {
    const online = firebaseReady();
    box.replaceChildren(el("h4", null, online ? "High scores" : "Your best scores"), el("p", "game-board-note", "Loading…"));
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
    if (!live.answering || e.target.matches("input, select, textarea")) return;
    const k = parseInt(e.key, 10);
    const choices = live.room?.round?.choices;
    if (choices && k >= 1 && k <= choices.length) submit(choices[k - 1]);
  });

  window.JerryGame = {
    // roomCode comes from a #/game/ABCD link
    show(d, roomCode) {
      deps = d;
      if (roomCode) {
        if (live.code === roomCode) return;
        if (live.code) leave({ quiet: true });
        startScreen(roomCode);
        return;
      }
      if (live.code && live.store.online) { leave({ quiet: true }); startScreen(); return; } // back to plain #/game
      if (!panel().children.length) startScreen();
    },
    // leaving the Game tab ends whatever was going on
    hide() {
      if (live.code) leave({ quiet: true });
      live.token++;
      stopTimer();
      stopAudio();
      live.next = null;
      panel()?.replaceChildren();
    },
  };
})();
