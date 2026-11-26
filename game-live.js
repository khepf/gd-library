/* =========================================================
   Guess the Year, live: play with friends in a room.
   The host creates a room and gets a 4-letter code; friends join with it (or the #/game/ABCD link).
   Everyone hears the same clip, from the same point, and has 15 seconds to answer.
   10 songs, most points wins. A wrong answer or no answer scores 0 for that song.

   Firestore layout (see firestore.rules):
     rooms/{CODE}                 { host, status: lobby|playing|done|closed, songs, n, phase: play|reveal, round }
     rooms/{CODE}/players/{uid}   { nickname, score, correct, answered (last song number answered), last: { n, year, points } }
     liveScores/{CODE_uid}        each player's final result, for the multiplayer high-score table
   Only the host writes the room; each player writes only their own player doc.
   The host's browser runs the game: it picks the songs, and moves on once everyone has answered.
   ========================================================= */
(() => {
  "use strict";

  const K = window.JerryGame.kit;
  const { el, panel, screen } = K;

  const SONGS = 10;
  const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I or O, which look like 1 and 0
  const ROUND_LIMIT_MS = 40000; // the host moves on after this even if someone never answered (they dropped out)
  const ROOM_LIFETIME_MS = 24 * 60 * 60 * 1000; // for an optional Firestore TTL policy on expireAt
  const MIN_PLAYERS_FOR_BOARD = 2; // a room played alone doesn't go on the multiplayer high scores

  const live = {
    code: null,
    uid: null,
    host: false,
    nickname: "",
    room: null,
    players: [],
    unsubs: [],
    shownRound: -1,   // song number whose question is on screen
    shownReveal: -1,  // song number whose answer is on screen
    shownFinal: false,
    answering: false, // the year buttons are live
    revealing: -1,    // host: song number already being revealed
    used: new Set(),  // host: shows played in this room
    next: null,       // host: the next song, looked up during the answer screen
    limitTimer: null, // host: ROUND_LIMIT_MS timer
    starting: false,  // host: Start was pressed and the first song is being looked up
    session: 0,       // bumped on entering or leaving a room; stale listeners check it
    token: 0,         // bumped on every song; a stale clip checks it
  };

  const fb = () => K.firebase();
  const me = () => live.players.find((p) => p.id === live.uid);
  const roomUrl = () => `${location.origin}${location.pathname}#/game/${live.code}`;
  const byScore = (a, b) => b.score - a.score || a.nickname.localeCompare(b.nickname);

  // ---------------------------------------------------------
  // the "Play with friends" part of the start screen
  // ---------------------------------------------------------
  // getNick() gives the nickname from the shared box on the start screen, or a guest name
  function menu(getNick, roomCode) {
    const note = el("ul", "game-rules");
    for (const t of ["Play friends on their own phones or computers", `Everyone hears the same ${SONGS} songs at once`, "Most points wins"]) note.append(el("li", null, t));
    const invite = roomCode && el("p", "live-invite", `You're invited to room ${roomCode}. Type a nickname above (or leave it blank to play as a guest), then press Join.`);

    const create = el("button", "chip chip-go", "Create a room");
    create.type = "button";
    const createRow = el("div", "game-buttons");
    createRow.append(create);

    const joinRow = el("div", "game-start live-join");
    const codeIn = el("input");
    codeIn.id = "roomCode";
    codeIn.maxLength = 4;
    codeIn.placeholder = "CODE";
    codeIn.setAttribute("aria-label", "Room code");
    codeIn.autocomplete = "off";
    codeIn.value = roomCode || "";
    codeIn.addEventListener("input", () => { codeIn.value = codeIn.value.toUpperCase().replace(/[^A-Z]/g, ""); });
    const join = el("button", roomCode ? "chip chip-go" : "chip", "Join");
    join.type = "button";
    joinRow.append(el("span", "live-or", "or join a room:"), codeIn, join);
    const msg = el("p", "game-saving");

    const busy = (on) => { create.disabled = join.disabled = on; };
    create.addEventListener("click", async () => {
      const nick = getNick();
      K.unlockAudio();
      busy(true);
      msg.textContent = "Making a room…";
      try { await createRoom(nick); }
      catch (err) { msg.textContent = failText(err); busy(false); }
    });
    const doJoin = async () => {
      const code = codeIn.value.trim().toUpperCase();
      if (!/^[A-Z]{4}$/.test(code)) { msg.textContent = "Room codes are 4 letters."; codeIn.focus(); return; }
      const nick = getNick();
      K.unlockAudio();
      busy(true);
      msg.textContent = "Joining…";
      try { await joinRoom(code, nick); }
      catch (err) { msg.textContent = failText(err); busy(false); }
    };
    join.addEventListener("click", doJoin);
    codeIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doJoin(); } });

    const board = el("div", "game-board");
    K.fillLeaderboard(board, null, "live");
    return roomCode ? [invite, joinRow, msg, note, createRow, board] : [note, createRow, joinRow, msg, board];
  }

  function failText(err) {
    if (err.userMessage) return err.userMessage;
    if (err.code === "auth/operation-not-allowed" || err.code === "auth/admin-restricted-operation")
      return "Rooms need Anonymous sign-in turned on in Firebase (Authentication › Sign-in method).";
    if (err.code === "permission-denied") return "Firebase refused that. Check that the latest firestore.rules are published.";
    return `Something went wrong: ${err.code || err.message}`;
  }
  const userError = (msg) => Object.assign(new Error(msg), { userMessage: msg });

  // ---------------------------------------------------------
  // making, joining and leaving rooms
  // ---------------------------------------------------------
  const expireAt = (fs) => fs.Timestamp.fromMillis(Date.now() + ROOM_LIFETIME_MS);

  async function createRoom(nickname) {
    const uid = await K.signIn();
    const { fs, db } = await fb();
    let code;
    for (let i = 0; i < 10 && !code; i++) {
      const c = Array.from({ length: 4 }, () => CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)]).join("");
      if (!(await fs.getDoc(fs.doc(db, "rooms", c))).exists()) code = c;
    }
    if (!code) throw userError("Couldn't find a free room code. Try again.");
    await fs.setDoc(fs.doc(db, "rooms", code), {
      host: uid, status: "lobby", songs: SONGS, n: -1, phase: "play", round: null,
      createdAt: fs.serverTimestamp(), expireAt: expireAt(fs),
    });
    await fs.setDoc(fs.doc(db, "rooms", code, "players", uid), newPlayer(fs, nickname));
    enter(code, uid, nickname);
  }

  function newPlayer(fs, nickname) {
    return { nickname, score: 0, correct: 0, answered: -1, last: null, joinedAt: fs.serverTimestamp(), expireAt: expireAt(fs) };
  }

  async function joinRoom(code, nickname) {
    const uid = await K.signIn();
    const { fs, db } = await fb();
    const room = await fs.getDoc(fs.doc(db, "rooms", code));
    if (!room.exists()) throw userError(`There's no room ${code}. Check the code with whoever made it.`);
    const r = room.data();
    if (r.status === "closed") throw userError(`Room ${code} has been closed.`);
    const ref = fs.doc(db, "rooms", code, "players", uid);
    const mine = await fs.getDoc(ref);
    if (mine.exists()) {
      // back after a reload or a dropped connection: keep the score
      await fs.updateDoc(ref, { nickname });
    } else {
      if (r.status !== "lobby") throw userError(`The game in room ${code} has already started.`);
      await fs.setDoc(ref, newPlayer(fs, nickname));
    }
    enter(code, uid, nickname);
  }

  async function enter(code, uid, nickname) {
    Object.assign(live, {
      code, uid, nickname, host: false, room: null, players: [],
      shownRound: -1, shownReveal: -1, shownFinal: false, answering: false, revealing: -1, next: null, starting: false,
    });
    live.used.clear();
    const session = ++live.session;
    K.setMode("live");
    if (location.hash !== `#/game/${code}`) location.hash = `#/game/${code}`; // so a reload rejoins
    screen(el("p", "game-status", `Opening room ${code}…`));

    const { fs, db } = await fb();
    if (session !== live.session) return;
    live.unsubs.push(
      fs.onSnapshot(fs.doc(db, "rooms", code), (snap) => {
        if (session !== live.session) return;
        live.room = snap.data() || { status: "closed" };
        live.host = live.room.host === uid;
        render();
      }, (err) => session === live.session && errorScreen(failText(err))),
      fs.onSnapshot(fs.collection(db, "rooms", code, "players"), (snap) => {
        if (session !== live.session) return;
        live.players = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort(byScore);
        render();
      }, (err) => session === live.session && errorScreen(failText(err))),
    );
  }

  // quiet: the router is already moving somewhere else, so don't touch the screen or the URL
  async function leave({ quiet = false } = {}) {
    const { code, uid, host, room } = live;
    if (!code) return;
    live.session++;
    live.token++;
    live.unsubs.forEach((u) => u());
    live.unsubs = [];
    live.code = null;
    clearTimeout(live.limitTimer);
    K.stopTimer();
    K.stopAudio();
    try {
      const { fs, db } = await fb();
      if (host && room && room.status !== "done") await fs.updateDoc(fs.doc(db, "rooms", code), { status: "closed" });
      // drop out of the room, so the host doesn't wait for your answers (finished games keep everyone on the board)
      else if (room && room.status !== "done") await fs.deleteDoc(fs.doc(db, "rooms", code, "players", uid));
    } catch { /* best effort */ }
    if (!quiet) {
      K.startScreen();
      if (location.hash !== "#/game") location.hash = "#/game";
    }
  }

  // ---------------------------------------------------------
  // what to show: everything follows the room and player docs
  // ---------------------------------------------------------
  function render() {
    const r = live.room;
    if (!r || !live.code) return;
    if (r.status === "closed") return closedScreen();
    if (r.status === "lobby") return lobbyScreen();
    if (r.status === "done") return finalScreen();
    if (r.phase === "play") {
      if (live.shownRound !== r.n) startRound(r.round, r.n);
      else updateWaiting();
      if (live.host) maybeReveal();
    } else if (r.phase === "reveal") {
      if (live.shownReveal !== r.n) revealScreen();
      else fillStandings(panel().querySelector(".live-standings"));
    }
  }

  function leaveButton(text = "Leave room") {
    const b = el("button", "game-quit", text);
    b.addEventListener("click", () => leave());
    return b;
  }

  function hud() {
    const h = el("div", "game-hud");
    const n = live.room && live.room.n >= 0 ? `Song ${live.room.n + 1}/${live.room.songs}` : `Room ${live.code}`;
    h.append(el("span", "game-mode-tag", `With friends · Room ${live.code}`), el("span", "game-nick", live.nickname), el("span", "game-score", `Score ${me()?.score ?? 0}`), el("span", "live-song", n));
    return h;
  }

  function lobbyScreen() {
    const code = el("div", "live-code", live.code);
    const link = el("div", "game-buttons");
    const copy = el("button", "chip", "Copy invite link");
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(roomUrl()); copy.textContent = "Copied!"; }
      catch { copy.textContent = roomUrl(); }
    });
    link.append(copy);

    const list = el("ul", "live-players");
    for (const p of live.players) {
      const li = el("li", p.id === live.uid ? "mine" : null, p.nickname);
      if (p.id === live.room.host) li.append(el("span", "live-tag", "host"));
      list.append(li);
    }

    const parts = [el("h3", null, "Room"), code, el("p", "game-intro", "Friends can join with this code, or with the link."), link,
      el("h4", null, `Players (${live.players.length})`), list];
    if (live.host) {
      const start = el("button", "chip chip-go", `Start: ${live.room.songs} songs`);
      const msg = el("p", "game-saving", live.starting ? "Finding the first tape…" : "");
      start.disabled = live.starting; // the lobby redraws whenever someone joins
      start.addEventListener("click", async () => {
        K.unlockAudio();
        live.starting = start.disabled = true;
        msg.textContent = "Finding the first tape…";
        try { await hostNextSong(); }
        catch (err) {
          live.starting = false;
          const now = panel().querySelector(".game-saving");
          if (now) now.textContent = failText(err);
          panel().querySelector(".chip-go")?.removeAttribute("disabled");
        }
      });
      const b = el("div", "game-buttons");
      b.append(start);
      parts.push(b, msg);
    } else {
      const host = live.players.find((p) => p.id === live.room.host);
      parts.push(el("p", "game-status", `Waiting for ${host ? host.nickname : "the host"} to start…`));
    }
    parts.push(leaveButton());
    screen(...parts);
  }

  // ---------------------------------------------------------
  // a song
  // ---------------------------------------------------------
  async function startRound(r, n) {
    live.shownRound = n;
    live.answering = false;
    const token = ++live.token;
    K.stopTimer();

    const status = el("div", "game-status", "Loading the tape…");
    status.setAttribute("role", "status");
    const bar = el("div", "game-timer");
    bar.append(el("div", "game-timer-fill"), el("span", "game-timer-num", String(K.ROUND_SECONDS)));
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
    screen(hud(), status, bar, grid, waiting, leaveButton());

    if ((me()?.answered ?? -1) >= n) { // already answered this one, before a reload
      bar.remove();
      status.textContent = "Locked in.";
      updateWaiting();
      return;
    }
    if (live.host) {
      clearTimeout(live.limitTimer);
      live.limitTimer = setTimeout(() => reveal(n), ROUND_LIMIT_MS);
    }

    try {
      await K.playClip({ url: r.url, duration: r.duration }, { frac: r.frac, isCurrent: () => token === live.token });
      if (token !== live.token) return;
      status.textContent = "Which year?";
    } catch {
      if (token !== live.token) return;
      status.textContent = "This tape won't play for you. Take a guess anyway!";
    }
    grid.querySelectorAll(".game-choice").forEach((b) => { b.disabled = false; });
    live.answering = true;
    K.startTimer(() => submit(null));
    updateWaiting();
  }

  async function submit(year) {
    if (!live.answering) return;
    live.answering = false;
    K.stopTimer();
    const r = live.room.round, n = live.room.n;
    const left = Math.max(0, Math.ceil(K.ROUND_SECONDS - K.elapsed()));
    const points = year === r.year ? K.BASE_POINTS + K.POINTS_PER_SECOND * left : 0;

    panel().querySelectorAll(".game-choice").forEach((b) => {
      b.disabled = true;
      if (Number(b.dataset.year) === year) b.classList.add("picked");
    });
    panel().querySelector(".game-timer")?.remove();
    const status = panel().querySelector(".game-status");
    status.textContent = year == null ? "Time's up." : "Locked in.";

    try {
      const { fs, db } = await fb();
      await fs.updateDoc(fs.doc(db, "rooms", live.code, "players", live.uid), {
        score: fs.increment(points), correct: fs.increment(points ? 1 : 0), answered: n, last: { n, year, points },
      });
    } catch (err) {
      status.textContent = `Your answer didn't reach the room (${err.code || err.message}).`;
    }
  }

  function updateWaiting() {
    const w = panel().querySelector(".live-waiting");
    if (!w || !live.room) return;
    const n = live.room.n;
    const waitingFor = live.players.filter((p) => (p.answered ?? -1) < n);
    w.textContent = waitingFor.length
      ? `${live.players.length - waitingFor.length} of ${live.players.length} answered. Waiting for ${waitingFor.map((p) => p.nickname).join(", ")}…`
      : "Everyone's in!";
  }

  // ---------------------------------------------------------
  // host: running the game
  // ---------------------------------------------------------
  function maybeReveal() {
    const n = live.room.n;
    if (live.players.length && live.players.every((p) => (p.answered ?? -1) >= n)) reveal(n);
  }

  async function reveal(n) {
    if (!live.host || live.revealing >= n || live.room.n !== n || live.room.phase !== "play") return;
    live.revealing = n;
    clearTimeout(live.limitTimer);
    // look up the next song while everyone reads the answer
    if (n + 1 < live.room.songs) {
      live.next = K.pickRound(live.used);
      live.next.catch(() => {});
    }
    const { fs, db } = await fb();
    await fs.updateDoc(fs.doc(db, "rooms", live.code), { phase: "reveal" }).catch(() => { live.revealing = n - 1; });
  }

  async function hostNextSong() {
    const n = live.room.n + 1;
    const { fs, db } = await fb();
    if (n >= live.room.songs) {
      await fs.updateDoc(fs.doc(db, "rooms", live.code), { status: "done" });
      return;
    }
    let pick;
    try { pick = await (live.next || K.pickRound(live.used)); }
    catch { pick = await K.pickRound(live.used); } // the prefetch failed; one more go
    finally { live.next = null; }
    live.used.add(`${pick.artist}:${pick.show.date}`);
    const round = {
      artist: pick.artist,
      year: pick.year,
      date: pick.show.date,
      venue: pick.show.venue || "",
      location: pick.show.location || "",
      recId: pick.rec.id,
      title: pick.track.title,
      url: pick.track.url,
      duration: pick.track.duration || 0,
      frac: 0.2 + Math.random() * 0.5, // everyone joins the song at the same point
      choices: pick.choices,
    };
    await fs.updateDoc(fs.doc(db, "rooms", live.code), { status: "playing", n, phase: "play", round });
  }

  // ---------------------------------------------------------
  // the answer, standings and the end
  // ---------------------------------------------------------
  function revealScreen() {
    const r = live.room.round, n = live.room.n;
    live.shownReveal = n;
    live.answering = false;
    K.stopTimer();
    const mine = me()?.last && me().last.n === n ? me().last : { year: null, points: 0 };

    const status = el("div", "game-status");
    status.textContent = mine.points ? `Right! +${mine.points}` : mine.year == null ? `Time's up. It was ${r.year}.` : `Nope, it was ${r.year}.`;
    status.classList.add(mine.points ? "is-right" : "is-wrong");

    const grid = el("div", "game-choices");
    for (const y of r.choices) {
      const b = el("button", "game-choice", String(y));
      b.disabled = true;
      if (y === r.year) b.classList.add("right");
      else if (y === mine.year) b.classList.add("wrong");
      grid.append(b);
    }

    const { ARTISTS } = K.deps();
    const card = el("div", "game-reveal");
    const link = el("a", "game-reveal-link", "Hear the whole show (new tab) →");
    link.href = `#/${r.artist}/${r.year}/${r.date}/${encodeURIComponent(r.recId)}`;
    link.target = "_blank";
    link.rel = "noopener";
    card.append(
      el("div", "game-reveal-song", r.title),
      el("div", "game-reveal-show", `${ARTISTS[r.artist].name} · ${K.fmtLongDate(r.date)}`),
      el("div", "game-reveal-venue", [r.venue, r.location].filter(Boolean).join(", ")),
      link,
    );

    const standings = el("ol", "game-scores live-standings");
    const parts = [hud(), status, grid, card, el("h4", null, "Standings"), standings];
    const last = n + 1 >= live.room.songs;
    if (live.host) {
      const next = el("button", "chip chip-go", last ? "Final results" : "Next song");
      const msg = el("p", "game-saving");
      next.addEventListener("click", async () => {
        next.disabled = true;
        msg.textContent = last ? "" : "Loading the next tape…";
        try { await hostNextSong(); }
        catch (err) { msg.textContent = failText(err); next.disabled = false; }
      });
      const b = el("div", "game-buttons");
      b.append(next);
      parts.push(b, msg);
    } else {
      parts.push(el("p", "live-waiting", last ? "Waiting for the host to show the final results…" : "Waiting for the host to play the next song…"));
    }
    parts.push(leaveButton());
    screen(...parts);
    fillStandings(standings);
    panel().querySelector(".chip-go")?.focus({ preventScroll: true });
  }

  function fillStandings(ol, final = false) {
    if (!ol) return;
    const n = live.room.n;
    ol.replaceChildren(...live.players.map((p) => {
      const li = el("li", p.id === live.uid ? "mine" : null);
      const got = p.last && p.last.n === n ? p.last.points : 0;
      li.append(
        el("span", "gs-nick", p.nickname),
        el("span", "gs-score", String(p.score)),
        el("span", "gs-when", final ? "" : got ? `+${got}` : "—"),
      );
      return li;
    }));
  }

  function finalScreen() {
    if (live.shownFinal) { fillStandings(panel().querySelector(".live-standings"), true); return; }
    live.shownFinal = true;
    live.answering = false;
    K.stopTimer();
    K.stopAudio();
    const top = live.players[0];
    const tied = live.players.filter((p) => top && p.score === top.score);
    const headline = !top ? "Game over" : tied.length > 1 ? `It's a tie: ${tied.map((p) => p.nickname).join(" & ")}` : `${top.nickname} wins!`;
    const standings = el("ol", "game-scores live-standings");
    const back = el("button", "chip chip-go", "Back to the game menu");
    back.addEventListener("click", () => leave());
    const b = el("div", "game-buttons");
    b.append(back);
    const saving = el("p", "game-saving");
    const board = el("div", "game-board");
    screen(el("div", "game-mode-tag game-mode-banner", `With friends · Room ${live.code}`), el("h3", null, headline),
      el("div", "game-final", String(me()?.score ?? 0)), el("p", "game-final-sub", "your score"), saving,
      el("h4", null, "Final standings"), standings, b, board);
    fillStandings(standings, true);
    saveResult(saving, board);
    window.dataLayer?.push({ event: "live_game_over", game_score: me()?.score ?? 0, game_players: live.players.length });
  }

  // each player saves their own result to the multiplayer high scores, once per room
  async function saveResult(saving, board) {
    const p = me();
    const players = live.players.length;
    const entry = p && {
      nickname: p.nickname,
      score: p.score,
      correct: p.correct || 0,
      songs: live.room.songs,
      players,
      won: p.score > 0 && p.score === live.players[0].score,
      room: live.code,
      uid: live.uid,
      playedAtLocal: new Date().toISOString(),
    };
    if (!entry || !entry.score) {
      saving.textContent = "No points this time, so this game isn't on the high scores.";
    } else if (players < MIN_PLAYERS_FOR_BOARD) {
      saving.textContent = "Only games with two or more players go on the multiplayer high scores.";
    } else {
      saving.textContent = "Saving your score…";
      try {
        const { fs, db } = await fb();
        const ref = fs.doc(db, "liveScores", `${live.code}_${live.uid}`);
        if (!(await fs.getDoc(ref)).exists()) await fs.setDoc(ref, { ...entry, playedAt: fs.serverTimestamp() });
        saving.textContent = "Score saved to the multiplayer high scores.";
      } catch (err) {
        saving.textContent = `Your score couldn't be saved (${err.code || err.message}).`;
      }
    }
    K.fillLeaderboard(board, entry, "live");
  }

  function closedScreen() {
    K.stopTimer();
    K.stopAudio();
    const back = el("button", "chip chip-go", "Back to the game menu");
    back.addEventListener("click", () => leave());
    const b = el("div", "game-buttons");
    b.append(back);
    screen(el("h3", null, "Room closed"), el("p", "game-intro", "The host left, so this room has closed."), b);
  }

  function errorScreen(msg) {
    const back = el("button", "chip chip-go", "Back to the game menu");
    back.addEventListener("click", () => leave());
    const b = el("div", "game-buttons");
    b.append(back);
    screen(el("p", "game-status is-wrong", msg), b);
  }

  // number keys 1-6 pick an answer
  document.addEventListener("keydown", (e) => {
    if (!live.answering || e.target.matches("input, select, textarea")) return;
    const k = parseInt(e.key, 10);
    const choices = live.room?.round?.choices;
    if (choices && k >= 1 && k <= choices.length) submit(choices[k - 1]);
  });

  window.JerryLive = { menu, leave, code: () => live.code };
})();
