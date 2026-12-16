/* Android tester sign-up: a banner on the wall opens a small form.
   Answers go to the Firestore "testers" collection, which firestore.rules makes
   write-only: the site can add a sign-up but nobody can read them back.
   Read them in the Firebase console (Firestore Database > Data > testers). */
(() => {
  const FIREBASE_VERSION = "12.10.0";
  const DONE_KEY = "jt-tester-signed-up";
  const HIDE_KEY = "jt-tester-banner-hidden";

  const banner = document.getElementById("testerBanner");
  const dialog = document.getElementById("testerDialog");
  const form = document.getElementById("testerForm");
  const status = document.getElementById("testerStatus");
  if (!banner || !dialog || !form) return;
  if (!(window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.projectId)) return;

  const stored = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const store = (k) => { try { localStorage.setItem(k, "1"); } catch { /* private mode */ } };

  if (stored(DONE_KEY) || stored(HIDE_KEY)) return;
  banner.classList.remove("hidden");

  banner.querySelector(".tester-open").addEventListener("click", () => {
    status.textContent = "";
    dialog.showModal();
  });
  banner.querySelector(".tester-close").addEventListener("click", () => {
    banner.classList.add("hidden");
    store(HIDE_KEY);
  });
  dialog.querySelector(".tester-cancel").addEventListener("click", () => dialog.close());
  // tap outside the card to close
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });

  let db = null;
  async function firestore() {
    const [app, fs] = await Promise.all([
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`),
      import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`),
    ]);
    // its own named app, so it never clashes with the game's default app
    db ??= fs.getFirestore(app.initializeApp(window.FIREBASE_CONFIG, "testers"));
    return { fs, db };
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    if (data.get("website")) return; // hidden field only bots fill in
    const email = String(data.get("email") || "").trim().toLowerCase();
    const ownsAndroid = data.get("android") === "yes";
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    status.textContent = "Sending…";
    try {
      const { fs, db } = await firestore();
      await fs.addDoc(fs.collection(db, "testers"), {
        email,
        ownsAndroid,
        signedUpAt: fs.serverTimestamp(),
      });
      store(DONE_KEY);
      form.reset();
      banner.classList.add("hidden");
      status.textContent = "Thanks! You'll get an email when you're added as a tester.";
      setTimeout(() => dialog.close(), 2500);
    } catch {
      status.textContent = "That didn't go through. Check your connection and try again.";
    } finally {
      button.disabled = false;
    }
  });
})();
