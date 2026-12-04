/* AgentMeter's 3D story of a run (the landing page and the login screen).
   Network flows -> IDS gate -> alerts -> LLMs -> quantization -> agents -> triage gate -> efficiency and cost.
   An illustration of how AgentMeter works, not data: two generic LLMs, each at two quantization levels.
   Landing (opts.stage set): the story is driven by scroll; each step reveals the next stage.
   Login: the whole picture, seen from an angle.
   Needs three.js (js/three.min.js). AMScene.supported() is false without WebGL; callers show a static fallback.
   Reduced motion: nothing moves on its own; scrolling still moves the camera. */
(function () {
  "use strict";
  function supported() {
    if (!window.THREE) return false;
    try { var c = document.createElement("canvas"); return !!(c.getContext("webgl") || c.getContext("experimental-webgl")); } catch (e) { return false; }
  }
  function mount(opts) {
  var reduce = !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
  var canvas = opts.canvas, stage = opts.stage || null, tagLayer = opts.tags;
  var inLogin = opts.mode === "login";

  var renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.setClearColor(0x070F22, 1);
  var scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x070F22, 30, 95);
  var cam = new THREE.PerspectiveCamera(36, 1, 0.1, 200);
  scene.add(new THREE.AmbientLight(0x8fa6d8, 0.65));
  var key = new THREE.DirectionalLight(0xffffff, 0.9); key.position.set(-6, 12, 10); scene.add(key);

  /* one hue per part of the story */
  var HUE = { flow: 0x5EE6FF, ids: 0xA78BFA, alert: 0xFFB547, llm: [0x6C8CFF, 0xFF6FB5], gate: 0xC8F25A, fail: 0xFF5A5F };
  function rgb(h) { return [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255]; }
  var X = { flows: -33, ids: -27.5, alerts: -22, llm: -16, quant: -10.5, setup: -7.5, gate: 6, cmp: 12.5 };
  /* two LLMs, each at two quantization levels, each as an agent pipeline. Illustration only. */
  var LLM_Y = [2.4, -2.4];
  var LANES = [
    { llm: 0, y: 3.6, q: 1, agents: 3, pass: true, bar: 1.7 },
    { llm: 0, y: 1.2, q: 0, agents: 4, pass: false },
    { llm: 1, y: -1.2, q: 1, agents: 2, pass: true, bar: 2.6, best: true },
    { llm: 1, y: -3.6, q: 0, agents: 3, pass: true, bar: 1.2 }
  ];
  var BAR_X = { 0: -1.6, 2: 0, 3: 1.6 };

  var STEPS = [
    { f: X.ids - 1.5, p: [-39, 3, 17], t: [-31.5, 0, 0] },    /* hero: network flows */
    { f: X.alerts - 1.5, p: [-34, 3, 17], t: [-27, 0, 0] },   /* IDS gate */
    { f: X.quant - 2, p: [-25, 4, 22], t: [-18.5, 0, 0] },    /* alerts to LLMs */
    { f: X.setup - 0.5, p: [-17, 3, 17], t: [-11, 0, 0] },    /* quantization */
    { f: X.gate - 0.5, p: [-6, 4, 21], t: [0, 0, 0] },        /* agents */
    { f: X.cmp - 3, p: [0, 3, 19], t: [6, 0, 0] },            /* triage gate */
    { f: X.cmp + 4, p: [6.5, 3, 17], t: [12.5, -1.5, 0] },    /* efficiency and cost */
    { f: X.cmp + 4, p: [-12, 6, 54], t: [-10.5, 1.2, 0] }      /* the whole picture */
  ];
  var frontier = STEPS[0].f;
  function ease(u) { u = Math.max(0, Math.min(1, u)); return u * u * (3 - 2 * u); }
  function shown(x) { return ease((frontier - x + 0.5) / 2.5); }

  var reveal = [];
  function add(o, rx) { scene.add(o); if (rx !== undefined) track(o, rx); return o; }
  function track(o, rx) { o.traverse(function (n) { if (n.material) { n.material.transparent = true; reveal.push({ m: n.material, base: n.material.opacity, x: rx }); } }); }
  function glass(c, o) { return new THREE.MeshStandardMaterial({ color: c, transparent: true, opacity: o, roughness: 0.4, metalness: 0.1 }); }
  function glowM(c, o) { return new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: o, blending: THREE.AdditiveBlending, depthWrite: false }); }
  function line(pts, c, o, rx) { return add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: c, transparent: true, opacity: o })), rx); }
  function frame3(x, h, d, color, op, rx) {
    var y0 = -h / 2, y1 = h / 2, z0 = -d / 2, z1 = d / 2;
    var p = [x, y0, z0, x, y1, z0, x, y1, z0, x, y1, z1, x, y1, z1, x, y0, z1, x, y0, z1, x, y0, z0];
    var g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(p, 3));
    add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: color, transparent: true, opacity: op })), rx);
    var pl = add(new THREE.Mesh(new THREE.PlaneGeometry(d, h), glowM(color, 0.06)), rx); pl.position.set(x, 0, 0); pl.rotation.y = Math.PI / 2; pl.material.side = THREE.DoubleSide;
  }
  function haloTex() {
    if (haloTex.t) return haloTex.t;
    var c = document.createElement("canvas"); c.width = c.height = 128; var x = c.getContext("2d");
    var g = x.createRadialGradient(64, 64, 0, 64, 64, 64); g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.25, "rgba(255,255,255,.35)"); g.addColorStop(1, "rgba(255,255,255,0)");
    x.fillStyle = g; x.fillRect(0, 0, 128, 128); return (haloTex.t = new THREE.CanvasTexture(c));
  }
  function halo(x, y, z, c, s, op, rx) {
    var h = add(new THREE.Sprite(new THREE.SpriteMaterial({ map: haloTex(), color: c, transparent: true, opacity: op, blending: THREE.AdditiveBlending, depthWrite: false })), rx);
    h.position.set(x, y, z); h.scale.set(s, s, 1); return h;
  }

  /* IDS gate */
  frame3(X.ids, 6.4, 4.4, HUE.ids, 0.9, X.ids);
  halo(X.ids, 0, 0, HUE.ids, 7, 0.18, X.ids);
  /* alerts: a stack of cards */
  var cards = [];
  for (var i = 0; i < 7; i++) {
    var c = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.07, 1.6), glass(0x3A2A12, 0.9));
    c.position.set(X.alerts, -1.1 + i * 0.32, 0); c.rotation.y = 0.35;
    c.add(new THREE.LineSegments(new THREE.EdgesGeometry(c.geometry), new THREE.LineBasicMaterial({ color: HUE.alert, transparent: true, opacity: 0.7 })));
    add(c, X.alerts - 1); cards.push(c);
  }
  /* LLMs: large crystals, one colour each */
  var crystals = [];
  LLM_Y.forEach(function (y, k) {
    var m = add(new THREE.Mesh(new THREE.IcosahedronGeometry(0.9, 1), new THREE.MeshStandardMaterial({ color: HUE.llm[k], emissive: HUE.llm[k], emissiveIntensity: 0.35, roughness: 0.3, flatShading: true, opacity: 1 })), X.llm);
    m.position.set(X.llm, y, 0); crystals.push(m);
    halo(X.llm, y, 0, HUE.llm[k], 4.5, 0.7, X.llm);
  });
  var feed = LLM_Y.map(function (y) { return new THREE.CubicBezierCurve3(new THREE.Vector3(X.alerts + 1.3, 0, 0), new THREE.Vector3(X.alerts + 3.5, 0, 0), new THREE.Vector3(X.llm - 2.5, y, 0), new THREE.Vector3(X.llm - 0.9, y, 0)); });
  feed.forEach(function (cv) { line(cv.getPoints(30), HUE.alert, 0.3, X.alerts + 1); });
  /* quantization: each LLM is compressed into smaller crystals inside a prism */
  (function () {
    var prism = add(new THREE.Mesh(new THREE.CylinderGeometry(5.6, 5.6, 2.2, 6, 1, true), glowM(0xFFFFFF, 0.035)), X.quant - 1.2);
    prism.rotation.z = Math.PI / 2; prism.position.set(X.quant, 0, 0); prism.material.side = THREE.DoubleSide;
    var edges = add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.CylinderGeometry(5.6, 5.6, 2.2, 6)), new THREE.LineBasicMaterial({ color: 0xE6ECFF, transparent: true, opacity: 0.35 })), X.quant - 1.2);
    edges.rotation.z = Math.PI / 2; edges.position.set(X.quant, 0, 0);
  })();
  LANES.forEach(function (L, li) {
    var hy = LLM_Y[L.llm], hue = HUE.llm[L.llm];
    L.hue = hue;
    L.branch = new THREE.CubicBezierCurve3(new THREE.Vector3(X.llm, hy, 0), new THREE.Vector3(X.llm + 2, hy, 0), new THREE.Vector3(X.quant - 2, L.y, 0), new THREE.Vector3(X.quant, L.y, 0));
    line(L.branch.getPoints(30), hue, 0.3, X.llm + 1);
    /* the compressed model: smaller and lower in detail at the stronger level */
    var q = add(new THREE.Mesh(new THREE.IcosahedronGeometry(L.q ? 0.5 : 0.36, L.q ? 1 : 0), new THREE.MeshStandardMaterial({ color: hue, emissive: hue, emissiveIntensity: 0.4, roughness: 0.3, flatShading: true, opacity: 1 })), X.quant - 0.5);
    q.position.set(X.quant, L.y, 0); crystals.push(q);
    halo(X.quant, L.y, 0, hue, 2.4, 0.6, X.quant - 0.5);
  });
  /* agents: glowing nodes in a row, linked, one pipeline per compressed model */
  var agents = [];
  LANES.forEach(function (L, li) {
    L.rail = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(X.quant, L.y, 0), new THREE.Vector3(X.gate, L.y, 0)]), new THREE.LineBasicMaterial({ color: L.hue, transparent: true, opacity: 0.3 }));
    scene.add(L.rail);
    var span = X.gate - X.setup - 1.2;
    for (var k = 0; k < L.agents; k++) {
      var ax = X.setup + 0.6 + (k + 0.5) * span / L.agents;
      var node = new THREE.Mesh(new THREE.OctahedronGeometry(0.42, 0), new THREE.MeshStandardMaterial({ color: L.hue, emissive: L.hue, emissiveIntensity: 0.5, roughness: 0.25, flatShading: true, transparent: true }));
      node.position.set(ax, L.y, 0); scene.add(node);
      var ring = new THREE.Mesh(new THREE.TorusGeometry(0.75, 0.03, 10, 48), glowM(L.hue, 0.5)); ring.position.set(ax, L.y, 0); ring.rotation.y = Math.PI / 2; scene.add(ring);
      var hl = new THREE.Sprite(new THREE.SpriteMaterial({ map: haloTex(), color: L.hue, transparent: true, opacity: 0.5, blending: THREE.AdditiveBlending, depthWrite: false })); hl.position.set(ax, L.y, 0); hl.scale.set(2.2, 2.2, 1); scene.add(hl);
      agents.push({ lane: li, x: ax, node: node, ring: ring, halo: hl, pulse: 0, spin: Math.random() * 6 });
    }
  });
  /* triage gate, with a result light per pipeline */
  frame3(X.gate, 9.6, 3.6, HUE.gate, 0.8, X.gate);
  LANES.forEach(function (L) { L.light = new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 16), glowM(0x8C97AE, 0.5)); L.light.position.set(X.gate + 0.05, L.y, 1.8); scene.add(L.light); });
  /* efficiency and cost: bars for the setups that passed, in their model's colour */
  LANES.forEach(function (L, li) {
    if (!L.pass) return;
    var b = new THREE.Mesh(new THREE.BoxGeometry(1.1, 1, 1.1), new THREE.MeshStandardMaterial({ color: L.best ? 0x3D5A12 : L.hue, emissive: L.best ? HUE.gate : L.hue, emissiveIntensity: L.best ? 0.25 : 0.15, transparent: true, opacity: 0.9, roughness: 0.4 }));
    b.add(new THREE.LineSegments(new THREE.EdgesGeometry(b.geometry), new THREE.LineBasicMaterial({ color: L.best ? HUE.gate : L.hue, transparent: true, opacity: 0.9 })));
    b.position.set(X.cmp + BAR_X[li], -3.6, 0); add(b, X.cmp - 2); L.barMesh = b;
  });
  line([new THREE.Vector3(X.cmp - 2.6, -3.6, 0), new THREE.Vector3(X.cmp + 2.6, -3.6, 0)], 0xE6ECFF, 0.3, X.cmp - 2.6);

  /* dots: network flows, then alerts */
  var FLOWS = 54, FT = 6, FLOW_T = 3.8, NF = FLOWS * FT;
  var PER = 5, TRAIL = 10, NA = LANES.length * PER * TRAIL, DUST = 1300, N = NF + NA, total = N + DUST;
  var pos = new Float32Array(total * 3), col = new Float32Array(total * 3), size = new Float32Array(total), alpha = new Float32Array(total);
  var geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3)); geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
  geo.setAttribute("size", new THREE.BufferAttribute(size, 1)); geo.setAttribute("alpha", new THREE.BufferAttribute(alpha, 1));
  scene.add(new THREE.Points(geo, new THREE.ShaderMaterial({
    uniforms: { pr: { value: renderer.getPixelRatio() } },
    vertexShader: "attribute float size; attribute float alpha; attribute vec3 color; varying vec3 vC; varying float vA; uniform float pr;" +
      "void main(){ vC=color; vA=alpha; vec4 mv=modelViewMatrix*vec4(position,1.0); gl_PointSize=size*pr*(260.0/-mv.z); gl_Position=projectionMatrix*mv; }",
    fragmentShader: "varying vec3 vC; varying float vA; void main(){ float d=length(gl_PointCoord-0.5); float a=smoothstep(0.5,0.0,d); a=a*a; gl_FragColor=vec4(vC, a*vA); }",
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending
  })));
  /* background dust picks up the colours of the story */
  var DUST_C = [rgb(0x6F86C2), rgb(HUE.flow), rgb(HUE.ids), rgb(HUE.llm[1]), rgb(0x6F86C2)];
  var dust = [];
  for (var d = 0; d < DUST; d++) {
    var j = N + d, dc = DUST_C[d % DUST_C.length];
    dust.push([(Math.random() - 0.5) * 110 - 10, (Math.random() - 0.5) * 46, -Math.random() * 30 - 5, Math.random() * 6.28]);
    col[j * 3] = dc[0]; col[j * 3 + 1] = dc[1]; col[j * 3 + 2] = dc[2]; size[j] = 0.5 + Math.random() * 0.9; alpha[j] = 0.08 + Math.random() * 0.2;
  }
  var flows = [];
  for (i = 0; i < FLOWS; i++) flows.push({ y: (Math.random() - 0.5) * 5.4, z: (Math.random() - 0.5) * 3.4, off: Math.random() * FLOW_T, flag: i % 4 === 0, dy: (Math.random() - 0.5) * 2 });

  var v = new THREE.Vector3();
  function flowAt(f, s) {
    if (s < 0.55) return v.set(X.flows - 3 + (X.ids - X.flows + 3) * s / 0.55, f.y, f.z);
    var w = (s - 0.55) / 0.45;
    if (!f.flag) return v.set(X.ids + w * 1.6, f.y - w * w * 3 + f.dy * w * 0.3, f.z);
    var e = ease(w);
    return v.set(X.ids + (X.alerts - X.ids) * e, f.y + (1.2 - f.y) * e, f.z * (1 - e));
  }
  function alertAt(L, li, s) {
    if (s < 0.14) return feed[L.llm].getPoint(s / 0.14);
    if (s < 0.26) return L.branch.getPoint((s - 0.14) / 0.12);
    if (s < 0.78) return v.set(X.quant + (X.gate - X.quant) * (s - 0.26) / 0.52, L.y, 0);
    var w = (s - 0.78) / 0.22;
    if (!L.pass) return v.set(X.gate + w * 2.5, L.y - w * w * 5, w * 1.2);
    var tx = X.cmp + BAR_X[li], ty = -3.6 + L.bar * Math.max(0.05, L.g || 0), e = ease(w);
    return v.set(X.gate + (tx - X.gate) * e, L.y + (ty - L.y) * e + Math.sin(e * Math.PI) * 1.2, 0);
  }
  var C_FLOW = rgb(HUE.flow), C_FLAG = rgb(HUE.alert), C_CLEAR = [0.42, 0.46, 0.6], C_P = rgb(HUE.gate), C_F = rgb(HUE.fail);

  /* labels */
  function tag(cls, html) { var t = document.createElement("div"); t.className = cls; t.innerHTML = html; tagLayer.appendChild(t); return t; }
  function st(name, sub, color) { return "<b><i style=\"background:" + color + "\"></i>" + name + "</b><span>" + sub + "</span>"; }
  var STAGE_TAGS = [
    { x: X.flows, el: tag("stage-tag", st("Network flows", "all your traffic", "#5EE6FF")) },
    { x: X.ids, el: tag("stage-tag", st("IDS gate", "flags suspicious flows", "#A78BFA")) },
    { x: X.alerts, el: tag("stage-tag", st("Alerts", "the same for every model", "#FFB547")) },
    { x: X.llm, el: tag("stage-tag", st("LLMs", "the models you pick", "#6C8CFF")) },
    { x: X.quant, el: tag("stage-tag", st("Quantization", "smaller, cheaper models", "#E6ECFF")) },
    { x: (X.setup + X.gate) / 2, el: tag("stage-tag", st("Agents", "a team per model", "#FF6FB5")) },
    { x: X.gate, el: tag("stage-tag", st("Triage gate", "safe enough to use?", "#C8F25A")) },
    { x: X.cmp, el: tag("stage-tag", st("Efficiency and cost", "for setups that pass", "#C8F25A")) }
  ];
  var LLM_TAGS = LLM_Y.map(function (y, k) { return { y: y + 1.45, el: tag("mini-tag", "LLM " + (k + 1)) }; });
  LANES.forEach(function (L) { L.res = tag("res-tag " + (L.pass ? "ok" : "no"), L.pass ? "Passes" : "Fails"); });
  var bestTag = tag("event-tag win", "Best pick");

  var scrollP = 0, mx = 0, my = 0, smx = 0, smy = 0, sp = 0;
  addEventListener("pointermove", function (e) { mx = e.clientX / innerWidth - 0.5; my = e.clientY / innerHeight - 0.5; }, { passive: true });
  function camAt(k) {
    k = Math.min(STEPS.length - 1.0001, Math.max(0, k)); var i = Math.floor(k), f = ease(k - i), a = STEPS[i], b = STEPS[i + 1];
    frontier = a.f + (b.f - a.f) * ease((k - i) * 1.4);
    cam.position.set(a.p[0] + (b.p[0] - a.p[0]) * f + smx * 1.2, a.p[1] + (b.p[1] - a.p[1]) * f - smy * 0.8, a.p[2] + (b.p[2] - a.p[2]) * f);
    cam.lookAt(a.t[0] + (b.t[0] - a.t[0]) * f, a.t[1] + (b.t[1] - a.t[1]) * f, a.t[2] + (b.t[2] - a.t[2]) * f);
  }
  var LOGIN_FILL = 0.86;                       // login view: the share of the panel width the pipeline may fill
  var sizedW = 0, sizedH = 0;                  // the canvas size the renderer was last set to
  function resize() { var w = canvas.clientWidth, h = canvas.clientHeight; sizedW = w; sizedH = h; renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); }
  addEventListener("resize", resize);

  var pr = new THREE.Vector3();
  function place(el, x, y, z, show, dx, dy) {
    var w = canvas.clientWidth, h = canvas.clientHeight;
    pr.set(x, y, z).project(cam);
    var off = inLogin ? 0 : Math.max(0, Math.min(stage.offsetHeight - h, -stage.getBoundingClientRect().top));
    var sx = (pr.x * 0.5 + 0.5) * w + (dx || 0), sy = (-pr.y * 0.5 + 0.5) * h + off + (dy || 0);
    var inView = pr.z < 1 && sx > 40 && sx < w - 40;
    el.style.transform = "translate(" + sx.toFixed(1) + "px," + sy.toFixed(1) + "px) translate(-50%, -50%)";
    el.style.opacity = show && inView ? 1 : 0;
  }

  var t0 = null;
  function frame(now) {
    if (t0 === null) t0 = now;
    var t = reduce ? 60 : (now - t0) / 1000;
    smx += (mx - smx) * 0.04; smy += (my - smy) * 0.04;
    sp += (scrollP - sp) * (reduce ? 1 : 0.08);
    var W = canvas.clientWidth, H = canvas.clientHeight;
    if (W !== sizedW || H !== sizedH) resize();          // the panel changed size without a window resize
    if (inLogin) {
      frontier = 99; cam.clearViewOffset(); cam.aspect = W / H;
      var z0 = Math.max(1, Math.min(1.8, 1.18 / (W / H)));
      // the zoom that fits the pipeline (IDS gate to the bars), measured without the pointer sway so it is the
      // same every frame: step back until the pipeline fills at most LOGIN_FILL of the panel width
      var fitAt = function (zf, sx, sy) {
        cam.position.set(-16 + sx * 1.5, 10 * zf - sy, 56 * zf); cam.lookAt(-4.5, -0.5, 0);
        cam.updateMatrixWorld(); cam.updateProjectionMatrix();
        pr.set(X.ids - 1.5, -0.5, 0).project(cam); var l = pr.x;
        pr.set(X.cmp + 3, -0.5, 0).project(cam); var r = pr.x;
        pr.set((X.ids + X.cmp) / 2, -0.5, 0).project(cam);
        return { l: l, r: r, y: pr.y };
      };
      var e0 = fitAt(z0, 0, 0), fit = Math.max(1, Math.min(2.5, (e0.r - e0.l) / 2 / LOGIN_FILL));
      var e = fitAt(z0 * fit, smx, smy);
      cam.setViewOffset(W, H, (e.l + e.r) / 2 * W / 2, -e.y * H / 2, W, H);   // centred in the panel, both ways
    }
    else { camAt(sp); var ko = 1 - ease(sp - (STEPS.length - 2)); tagLayer.classList.toggle("whole", ko < 0.5); if (W < 1024) cam.clearViewOffset(); else cam.setViewOffset(W, H, -W * 0.2 * ko, 0, W, H); }
    cam.updateProjectionMatrix();

    reveal.forEach(function (r) { r.m.opacity = r.base * shown(r.x); });
    var gateOn = shown(X.gate) > 0.7, cmpOn = shown(X.cmp - 1);
    crystals.forEach(function (m, k) { m.rotation.y = t * 0.35 + k; m.rotation.x = t * 0.2; });

    for (var f = 0; f < FLOWS; f++) {
      var F = flows[f];
      for (var kk = 0; kk < FT; kk++) {
        var id = f * FT + kk, b3 = id * 3, fs = (((t + F.off - kk * 0.04) % FLOW_T) + FLOW_T) % FLOW_T / FLOW_T, q = flowAt(F, fs);
        pos[b3] = q.x; pos[b3 + 1] = q.y; pos[b3 + 2] = q.z;
        var fc = fs < 0.55 ? C_FLOW : (F.flag ? C_FLAG : C_CLEAR);
        col[b3] = fc[0]; col[b3 + 1] = fc[1]; col[b3 + 2] = fc[2];
        var fa = fs < 0.05 ? fs / 0.05 : 1;
        if (!F.flag && fs > 0.55) fa *= 1 - (fs - 0.55) / 0.45;
        if (F.flag && fs > 0.92) fa *= (1 - fs) / 0.08;
        fa *= shown(q.x);
        size[id] = kk === 0 ? (F.flag && fs > 0.55 ? 2.3 : 1.8) : 1.3 * (1 - kk / FT);
        alpha[id] = (kk === 0 ? 0.95 : 0.45 * (1 - kk / FT)) * fa;
      }
    }
    LANES.forEach(function (L, li) {
      var travel = 4.6 + L.agents * 0.5, gap = travel / PER, lc = rgb(L.hue);
      L.g = L.pass ? cmpOn : 0;
      var dim = gateOn && !L.pass ? 0.4 : 1;
      L.rail.material.opacity = 0.3 * dim * shown(X.quant);
      L.light.material.color.setHex(gateOn ? (L.pass ? HUE.gate : HUE.fail) : 0x8C97AE);
      L.light.material.opacity = (gateOn ? 0.95 : 0.4) * shown(X.gate);
      if (L.barMesh) { var hh = Math.max(0.02, L.bar * L.g); L.barMesh.scale.y = hh; L.barMesh.position.y = -3.6 + hh / 2; }
      for (var a = 0; a < PER; a++) {
        for (var k = 0; k < TRAIL; k++) {
          var idx = NF + (li * PER + a) * TRAIL + k, i3 = idx * 3;
          var s = ((((t - a * gap - li * 0.15 - k * 0.035) % travel) + travel) % travel) / travel;
          if (s > 0.78 && !gateOn) { alpha[idx] = 0; continue; }
          var p = alertAt(L, li, s);
          pos[i3] = p.x; pos[i3 + 1] = p.y; pos[i3 + 2] = p.z;
          var cc = s < 0.14 ? C_FLAG : (s < 0.78 ? lc : (L.pass ? C_P : C_F));
          col[i3] = cc[0]; col[i3 + 1] = cc[1]; col[i3 + 2] = cc[2];
          var fade = s < 0.03 ? s / 0.03 : (s > 0.9 ? (1 - s) / 0.1 : 1);
          if (!L.pass && s > 0.78) fade *= 1 - (s - 0.78) / 0.22;
          if (L.pass && s > 0.78) fade *= Math.max(0.15, cmpOn);
          size[idx] = k === 0 ? 2.5 : 2 * (1 - k / TRAIL);
          alpha[idx] = (k === 0 ? 1 : 0.55 * (1 - k / TRAIL)) * fade * shown(p.x);
          if (k === 0 && s > 0.26 && s < 0.78) agents.forEach(function (g) { if (g.lane === li && Math.abs(p.x - g.x) < 0.3) g.pulse = 1; });
        }
      }
    });
    agents.forEach(function (g) {
      var L = LANES[g.lane], vis = shown(g.x) * (gateOn && !L.pass ? 0.4 : 1);
      g.pulse *= 0.93;
      g.node.material.opacity = vis; g.node.material.emissiveIntensity = 0.45 + 0.9 * g.pulse;
      g.node.rotation.y = t * 0.8 + g.spin; g.node.scale.setScalar(1 + 0.25 * g.pulse);
      g.ring.material.opacity = (0.3 + 0.6 * g.pulse) * vis; g.ring.scale.setScalar(1 + 0.3 * g.pulse);
      g.halo.material.opacity = (0.35 + 0.5 * g.pulse) * vis;
    });
    cards.forEach(function (c, k) { c.position.y = -1.1 + k * 0.32 + (reduce ? 0 : Math.sin(t * 1.2 + k * 0.6) * 0.03); });
    for (var dd = 0; dd < DUST; dd++) { var q2 = dust[dd], jj = (N + dd) * 3; pos[jj] = q2[0] + Math.sin(t * 0.05 + q2[3]) * 0.6; pos[jj + 1] = q2[1] + Math.cos(t * 0.04 + q2[3]) * 0.4; pos[jj + 2] = q2[2]; }
    geo.attributes.position.needsUpdate = true; geo.attributes.color.needsUpdate = true; geo.attributes.size.needsUpdate = true; geo.attributes.alpha.needsUpdate = true;
    renderer.render(scene, cam);

    STAGE_TAGS.forEach(function (s) { place(s.el, s.x, -5.4, 0, shown(s.x) > 0.6); });
    LLM_TAGS.forEach(function (s) { place(s.el, X.llm, s.y, 0, shown(X.llm) > 0.6); });
    LANES.forEach(function (L) { place(L.res, X.gate, L.y, 1.8, gateOn, 0, -26); });
    var B = LANES[2]; place(bestTag, X.cmp + BAR_X[2], -3.6 + B.bar * B.g, 0, B.g > 0.9, 0, -22);
  }

  /* render only while the canvas is on screen and the tab is visible */
  var running = false;
  function onScreen() {
    if (document.hidden || !canvas.offsetParent) return false;
    var r = (stage || canvas).getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight;
  }
  function loop(now) {
    if (!onScreen()) { running = false; setTimeout(kick, 400); return; }
    frame(now); requestAnimationFrame(loop);
  }
  function kick() { if (!running && onScreen()) { running = true; resize(); requestAnimationFrame(loop); } }
  document.addEventListener("visibilitychange", kick);
  function onScroll() {
    if (stage) scrollP = Math.max(0, Math.min(STEPS.length - 1, -stage.getBoundingClientRect().top / innerHeight));
    kick();
  }
  addEventListener("scroll", onScroll, { passive: true });
  resize(); onScroll();
  return { kick: kick };
  }
  window.AMScene = { supported: supported, mount: mount };
})();
