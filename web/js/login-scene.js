/* The login view's left band (app.html #view-login): the landing page's 3D scene, seen whole.
   Loaded on every app page but does nothing until the login view is shown on a screen 1024px or wider
   with WebGL; only then are js/three.min.js and js/scene.js fetched (once) and the scene mounted.
   Narrow screens, no WebGL or a failed load keep the plain navy band. */
(function () {
  "use strict";
  var view = document.getElementById("view-login"), box = document.getElementById("login-scene");
  if (!view || !box) return;
  var state = "idle";   // idle | loading | done
  var scene = null;     // { kick }: restarts the render loop when the view is shown again

  function webgl() {
    try { var c = document.createElement("canvas"); return !!(c.getContext("webgl") || c.getContext("experimental-webgl")); }
    catch (e) { return false; }
  }
  function load(src, cb) {
    var s = document.createElement("script");
    s.src = src; s.onload = function () { cb(true); }; s.onerror = function () { cb(false); };
    document.head.appendChild(s);
  }
  function visible() {
    return !view.hidden || document.documentElement.classList.contains("boot-login");
  }
  function maybe() {
    if (scene && visible()) scene.kick();
    if (state !== "idle" || !visible() || window.innerWidth < 1024 || !webgl()) return;
    state = "loading";
    var go = function (ok) {
      if (!ok) { state = "done"; return; }
      load("js/scene.js", function (ok2) {
        state = "done";
        if (!ok2 || !window.AMScene || !window.AMScene.supported()) return;
        try {
          scene = window.AMScene.mount({ canvas: document.getElementById("login-gl"), tags: document.getElementById("login-tags"), mode: "login" });
        } catch (e) { /* the plain navy band stays */ }
      });
    };
    if (window.THREE) go(true); else load("js/three.min.js", go);
  }
  new MutationObserver(maybe).observe(view, { attributes: true, attributeFilter: ["hidden"] });
  addEventListener("resize", maybe);
  maybe();
})();
