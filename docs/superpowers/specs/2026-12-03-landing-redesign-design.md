# Landing page and login redesign: a scroll-driven 3D story

Date: 2026-12-03. For after the 4 December presentation. Status: approved by the owner and built
(mockup v7, then `web/index.html`, `web/js/scene.js`, the login view in `web/app.html`).

## Why

The old landing page (`web/index.html`) told an old story: "pick two models", "every model loads as
4-bit NF4", a fixed four-agent pipeline. It also felt static next to the reference sites (Bricx, Lusion).
The owner wanted the site to feel alive while staying credible, and to explain the system at a glance.

## Audience

- **Examiners**: judge rigour and fairness.
- **SOC teams and IT admins**: deciding which open LLM to deploy for triage.

Nobody can sign up. Accounts are created by an admin.

## Goals

1. A visitor understands the whole flow from one scroll: network flows, IDS gate, alerts, split to
   several LLMs, quantization, an agent pipeline per model, triage gate, efficiency and cost.
2. The landing page is an overview. It shows no numbers, run results or setup details of the system.
3. One memorable 3D moment, with the rest of the page quiet and readable. Colour emphasises the agents
   and quantization.
4. Login form on the right.

## Non-goals

- A mobile-designed experience. AgentMeter is proposed as a desktop web system. Narrow windows get a
  readable static version.
- Self sign-up, pricing, a CMS, a public sample report (reports stay behind the login).

## Anti-goals

- Motion that hides the copy, or a scene that needs explaining.
- Real-run numbers or setup details on the public page.

## Approaches considered

- **A. Live verdict page**: a 2D gate funnel from real data. Clear, less striking.
- **B. Product showcase**: real screenshots in a pinned scroll. Goes stale as the app changes.
- **C. 3D WebGL**: alerts as particles through the pipeline.

**Chosen: A combined with C** (owner's call), then reshaped by the owner's feedback: drop the run data,
add the IDS gate, start from network flows and move with the scroll, more colour on agents and quantization.

## Design (as built)

### Page

1. **Stage** (`.stage`, 800vh): a sticky WebGL canvas with eight scroll screens over it.
   - Hero: "Which open LLM can triage your alerts, and what does it cost?", one line of support,
     "Log in to AgentMeter" and "How it works". The scene starts at the network flows.
   - Seven steps, one panel each: the IDS checks every flow first, the same alerts go to every LLM,
     quantization makes each model smaller, agents work through every alert as a team, the triage gate
     decides what is safe to use (three checks named, no limits shown), only setups that pass are
     compared on cost (speed, memory, tokens, cost), you get one clear answer.
   - The scene reveals stage by stage as the visitor scrolls (a moving "frontier"), and the camera
     follows keyframes. On the last step the camera pulls back to the whole picture and the label
     subtitles hide.
2. **Questions**: six short answers, no numbers.
3. **Close**: one line and "Log in to AgentMeter". Footer with the API docs link.

### Scene (`web/js/scene.js`)

- Generic, not a real run: two LLMs, two quantization levels each, agent pipelines of different lengths,
  one setup failing the gate, one "Best pick".
- Colours: flows cyan, IDS violet, alerts amber, LLMs blue and pink, gate lime, fail red.
- Agents are spinning glowing nodes that pulse when an alert passes. Quantization is a prism with
  smaller crystals inside.
- Labels are HTML projected from 3D, so they stay sharp and selectable.
- API: `AMScene.supported()`, `AMScene.mount({ canvas, stage, tags, mode })` returns `{ kick }`.
  `mode: "login"` shows the settled scene from a fixed camera, framed to the panel's shape.

### Login view (`web/app.html`)

- The left band shows the scene (LLMs to cost) behind the logo and one line,
  "From network traffic to the model you can trust and afford." The form stays on the right.
- `web/js/login-scene.js` loads `js/three.min.js` and `js/scene.js` only when the login view is shown on
  a screen 1024 px or wider with WebGL. Otherwise the band stays plain navy.

### Motion and fallbacks

- Rendering pauses when the canvas is off screen or the tab is hidden. Pixel ratio capped.
- `prefers-reduced-motion`: the scene follows the scroll without easing or drift.
- `<html class="no-3d">` by default. `landing.js` removes it before first paint on screens 1024 px or
  wider with WebGL, and puts it back if the scene cannot mount. With `no-3d` the steps read as plain
  panels on navy. The page reads fully with JavaScript off.

### Tech

- Three.js r128, MIT, served from this site (`web/js/three.min.js`), no runtime CDN.
- No inline scripts on `index.html`, so the CSP in `web/_headers` is unchanged.
- Type: Inter Tight for headings, Inter for text. Palette: navy stage, lime actions.

## Owner decisions

- No public sample report.
- No numbers or setup details on the landing page.
- The hero carries no "invite only" note. The account question is answered in Questions and under the
  login form.
