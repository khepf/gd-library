/* Runs on the show, year and band pages made by scripts/pages.mjs. */
(() => {
  // A link from the app's Share button (/gd/1977-05-08/?play=<identifier>&song=3): go straight to the deck.
  // Link previews don't run scripts, so they still see this page's title and description.
  const q = new URLSearchParams(location.search);
  const m = /^\/(gd|jg)\/((\d{4})-\d\d-\d\d)(?:\/|$)/.exec(location.pathname);
  if (m && q.get("play")) {
    const song = /^[1-9]\d{0,2}$/.test(q.get("song") || "") ? `/${q.get("song")}` : "";
    location.replace(`/#/${m[1]}/${m[3]}/${m[2]}/${encodeURIComponent(q.get("play"))}${song}`);
    return;
  }

  // Google Tag Manager, with the same page-view event the app sends (see README)
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
  window.dataLayer.push({
    event: "virtual_page_view",
    page_path: location.pathname,
    page_location: location.origin + location.pathname,
    page_title: document.title,
  });
  const s = document.createElement("script");
  s.async = true;
  s.src = "https://www.googletagmanager.com/gtm.js?id=GTM-559GRVHW";
  document.head.append(s);
})();
