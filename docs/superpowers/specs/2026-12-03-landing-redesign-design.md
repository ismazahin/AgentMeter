# Landing page and login redesign: live verdict with a 3D hero

Date: 2026-12-03. For after the 4 December presentation.

## Why

The landing page (`web/index.html`) tells an old story: "pick two models", "every model loads as 4-bit NF4",
a fixed four-agent pipeline, and results that crown the cheapest model. The app now leads with the triage
gate, supports 4-bit and 8-bit, and runs 1 to 10 agents. The page also feels static next to the reference
sites (Bricx, Lusion): one gantt animates, everything else fades in on scroll.

The owner wants the site to feel alive, with live motion, while staying credible for the people who read it.

## Audience

- **Examiners**: judge rigour. They need the method, the limits and their source, and a fair comparison.
- **SOC teams and IT admins**: deciding which open LLM to deploy for triage. They need the verdict and what it costs.

Nobody can sign up. Accounts are created by an admin.

## Goals

1. The first screen shows the product's actual output: setups going through the triage gate and a verdict.
2. Every moving thing is a real number from a real run. No invented data.
3. One memorable 3D moment (the hero), with the rest of the page quiet and readable.
4. The copy matches the current system: gate first, then resource efficiency, 4/8-bit, 1 to 10 agents.
5. One type system shared with the app. Fix the login card padding.

## Non-goals

- A mobile-designed experience. AgentMeter is proposed as a desktop web system. Phones and narrow
  windows get a readable static version, not a tuned one.
- Self sign-up, pricing, a CMS, or changes to the app beyond the login view.

## Anti-goals (a failure even if it works)

- Motion that hides or delays the numbers someone came to read.
- Anything that looks like a game or a showreel to an examiner.
- A hero that takes longer than about 2.5 s to show its verdict on a normal desktop connection.

## Approaches considered

- **A. Live verdict page**: a 2D gate funnel from real data, pinned scroll through gate, efficiency and cost.
  Clear and honest, but less striking.
- **B. Product showcase**: real screenshots in a pinned scroll. Fast to build, goes stale as the app changes.
- **C. 3D WebGL**: alerts as particles through the agents into the gate. Striking, heavy on phones.

**Chosen: A combined with C** (owner's call). Desktop-only scope removes C's main cost (phones), so the
hero becomes a 3D version of A's gate funnel, and the rest of the page is A.

## Design

### Page story (top to bottom)

1. **Hero, 3D gate funnel** (full viewport, desktop).
   - Left: headline and one line of support, "Log in" button, "Accounts are created by your admin."
   - Right and behind: a WebGL scene. Alerts stream in as particles, pass through rings that stand for
     the agents, then split into four lanes, one per setup of the real Size & agents run
     (4-bit 2 agents, 4-bit 4 agents, 8-bit 2 agents, 8-bit 4 agents).
   - Particle colour is the outcome: caught attack, missed attack (leaves the lane), escalated benign alert.
   - After about 2 s each lane settles: lanes that fail the gate dim, and an HTML label (not canvas text,
     so it stays selectable and readable) gives the reason, for example "6 of 8 attacks missed".
     The closest or winning lane stays lit with the verdict line.
   - A small caption names the run: GPU, alert count, date.
2. **Pinned scroll, three steps**: the camera of the same scene moves as the visitor scrolls.
   - Gate: the three checks and their limits (missed attacks at most 15%, escalated benign alerts
     at most 30%, usable answers at least 95%).
   - Resource efficiency: SAW score per setup, numbers counting up once.
   - Cost: seconds and dollars per 1,000 flows.
3. **Method** (for examiners): same alerts, same pipeline, same GPU for every setup. Limits and their
   source (SIR-Bench). SAW and the Kruskal-Wallis and Dunn tests. Small-sample warning below 20 alerts.
4. **Sample report**: page one of a real PDF as an image, with a link to the full PDF.
5. **FAQ**: short answers to examiners' and admins' likely questions (why these limits, why open models,
   what "usable answer" means, what the GPU costs).
6. **Close**: "Log in", "Accounts are created by your admin."

### Login view (`web/app.html`)

- Form on the left with the padding bug fixed. On the right, the same 3D scene running slower and quieter.
- The scene code is shared with the landing page.

### Motion rules

- One orchestrated sequence: the hero's first 2 to 3 s. Scroll-linked camera moves after that.
- No fade-in on every section. Content is visible without scrolling into view (fixes the empty bands in captures).
- `prefers-reduced-motion`: the scene renders its settled final state, no streaming.
- Rendering pauses when the hero is off screen or the tab is hidden. Pixel ratio capped at 2.

### Fallbacks

- No WebGL, or a window narrower than 1024 px: a static SVG of the settled funnel with the same labels.
- The page must read fully with JavaScript off (headline, verdict text, method, links).

### Type and colour

- Keep the navy, blue and lime palette.
- Inter Tight for display and headings, Inter for body, as in the app. Drop the Georgia serif `h2`.
  Load only the weights used.

### Data

- A static snapshot, `web/assets/landing-run.json`, built from the real 10-alert Size & agents run
  (experiment `exp_c2191fea079d424b`): per setup the missed attacks, escalated benign alerts,
  usable rate, SAW efficiency, seconds and cost per 1,000 flows, plus the gate limits.
- The verdict wording comes from `web/insights.js` (`gateVerdict`, `groupGateLine`), so the landing page
  says exactly what the app and the PDF say.
- With that run no setup passes: the hero says "No setup meets the triage gate. Closest: 4-bit, 2 agents,
  one alert away." If a newer run is chosen later, only the JSON changes.

### Tech

- Three.js, one pinned version, served from `web/vendor/` (no runtime CDN dependency on presentation day).
- New files: `web/js/scene.js` (the shared 3D scene), `web/assets/landing-run.json`, the sample report image and PDF.
- Changed: `web/index.html` (rewritten), `web/landing.js`, `web/app.html` (login view only).
- Tests: an e2e check that the landing page shows the verdict text and the four setups, works with
  WebGL disabled, and that the login form still signs in.

## Left to the builder

- Exact particle counts, ring geometry, camera path, easing, and colours within the palette.
- FAQ wording, within the copy rules (no em dashes, no semicolons, no "experiment" wording, no role labels).

## Owner decisions needed

- The public sample report: OK to publish the PDF of the Size & agents run on the public page?
  It needs a rebuilt layout-4 copy from the GPU machine.
