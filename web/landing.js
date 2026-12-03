/* AgentMeter landing page behaviour (web/index.html, the site's main page; loaded from <head>, no inline
   scripts, so the CSP needs no hash).
   0. Old app links: the app moved from index.html to app.html, so a URL with an app route in its hash
      (/#/new, /#/session/<id>, links in old e-mails or bookmarks) is forwarded there before anything renders.
   1. Theme before first paint: the same "agentmeter.theme" key as the app (system | light | dark).
      The 3D story is always navy; the theme only changes the sections below it.
   2. 3D or not: <html> starts with .no-3d (static panels). On screens 1024px and wider with WebGL it is
      removed before first paint, and js/scene.js mounts the scroll-driven scene once three.js has loaded.
      If three.js or WebGL fails after all, .no-3d comes back.
   3. Top bar: gets a solid background once the page has scrolled. */
(function () {
  "use strict";
  if (/^#\//.test(location.hash)) { location.replace("app.html" + location.hash); return; }
  var root = document.documentElement;

  var t = "system";
  try { t = localStorage.getItem("agentmeter.theme") || "system"; } catch (e) { /* storage blocked */ }
  if (t === "dark" || t === "light") root.setAttribute("data-theme", t);

  function webgl() {
    try { var c = document.createElement("canvas"); return !!(c.getContext("webgl") || c.getContext("experimental-webgl")); }
    catch (e) { return false; }
  }
  var want3d = window.innerWidth >= 1024 && webgl();
  if (want3d) root.classList.remove("no-3d");

  function init() {
    var bar = document.getElementById("bar");
    function onScroll() { if (bar) bar.classList.toggle("solid", window.scrollY > 40); }
    addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    if (!want3d) return;
    var ok = false;
    try {
      if (window.AMScene && window.AMScene.supported()) {
        window.AMScene.mount({ canvas: document.getElementById("gl"), stage: document.getElementById("stage"), tags: document.getElementById("tags") });
        ok = true;
      }
    } catch (e) { ok = false; }
    if (!ok) root.classList.add("no-3d");
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
