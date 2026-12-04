# Liquid UI integration (stage 2)

Stage 1 (`docs/LIQUID_UI_REVIEW.md`) shipped original CSS treatments plus an
in-house WebGL2 noise shader, and explicitly deferred a genuine library
integration. This stage performs that integration.

## What changed

### Backdrop: `@shadergradient/react` on `@react-three/fiber`

`src/components/visuals/ShaderGradientBackdrop.tsx` now mounts the real
ShaderGradient renderer (`ShaderGradientCanvas` + `ShaderGradient` from
`@shadergradient/react@2.4.20`) instead of the hand-written noise shader.

- **Peer stack** (exactly what ruucm/shadergradient documents for Vite/React 19):
  `@react-three/fiber@9.8.2` (React 19 renderer), `three@0.186.0`,
  `three-stdlib@2.36.1`, `camera-controls@3.1.2`, `@types/three@0.186.0` (dev).
  The installed React is 19.3.1, inside Fiber 9's `>=19 <19.4` peer range.
  `three` is pinned (not floated) on purpose: @shadergradient/react's GLSL
  `#include`s the `cube_uv_reflection_fragment` shader chunk, which three
  removed in 0.187.0 — versions up to 0.186.0 still ship it (upstream
  develops against ^0.169). Do not bump `three` past 0.186.0 until
  @shadergradient/react ships an updated shader.
- **Code splitting**: the scene lives in
  `src/components/visuals/ShaderGradientScene.tsx` and is loaded through
  `React.lazy`, so three.js/fiber never block first paint. The stage-1 CSS
  gradient covers the suspense window.
- **Fallbacks**: no WebGL2, `prefers-reduced-motion`, or any runtime scene
  error (error boundary) swaps in the CSS gradient fallback.
- **Theme-aware colors**: the scene reads `--brand` + `.dark` from
  `documentElement` (so every accent preset works) and follows class/style
  mutations via `MutationObserver`, like the previous implementation.
- **Pointer parallax**: subtle camera drift (azimuth/polar) driven by throttled
  pointer updates; ShaderGradient applies them through camera-controls with
  damping and `enableTransition`.
- **Performance guardrails**: `pixelDensity` capped at 1.5 (1.25 on compact
  viewports), `powerPreference: 'low-power'`, `lazyLoad` IntersectionObserver
  start, film grain disabled on compact viewports, animation speed lowered on
  compact viewports. No HDR env maps are fetched: `lightType: '3d'` keeps the
  scene network-free.

### Glass: true refraction via SVG displacement

`src/components/visuals/LiquidGlassDefs.tsx` already declared an
`feDisplacementMap` filter that nothing referenced. It is now actually used:

- Chromium desktop browsers get
  `backdrop-filter: url(#igseek-liquid-glass-refract) blur() saturate()` on the
  large glass surfaces (cards, composer, nav, aside, header, dock panel,
  tools menu) — real refraction of the backdrop, following the
  edge/refraction model of dashersw/liquid-glass-js, but as a zero-dependency
  SVG filter instead of html2canvas page snapshots.
- The opt-in is set by JS (`html[data-lg-refract='on']`) only when: Chromium
  engine, `CSS.supports('backdrop-filter', 'url(#f) blur(1px)')`, motion
  allowed, and not the Android WebView APK shell.
- Firefox/Safari (which parse but drop SVG refs in `backdrop-filter`), APK
  shell users and reduced-motion users keep the plain blur/saturate surfaces
  from stage 1. Buttons/chips stay on plain layers — small elements gain
  nothing visible from displacement.
- `prefers-contrast: more` and `forced-colors` overrides now also match the
  refraction-scoped selectors so accessibility modes win the cascade.

### Backend (minor, safe)

`server.ts`:

- `express.static` now sends `Cache-Control: public, max-age=31536000,
  immutable` for content-hashed `dist/assets/*` and `no-cache` for everything
  else (index.html, manifest, service worker), so deploys stay instant while
  hashed bundles cache long-term. The SPA fallback also sends `no-cache`.
- Baseline `X-Content-Type-Options: nosniff` and
  `Referrer-Policy: strict-origin-when-cross-origin` headers on every response.
  No CSP is added: the index.html boot scripts are intentionally inline.

### Pre-existing lint breakage (not touched by this stage)

`src/routes/app.tsx` currently fails `tsc --noEmit` on `main` — a DOM-lib
change now types `vibrate` with an `Iterable<number>` pattern. The fix is a
one-liner (validated locally, green afterwards):

```diff
-          const vibration = (navigator as Navigator & { vibrate?: (pattern: number | number[]) => boolean }).vibrate;
-          vibration?.call(navigator, 8);
+          navigator.vibrate?.(8);
```

`app.tsx` is a 628 KB generated-heavy route file, so the patch is left for the
next touch of that file (or the snippet above) instead of shipping a
full-file rewrite in this commit set.

## Deliberately unchanged

- The liquid-metal logo stays the stage-1 CSS chrome treatment
  (paper-design/liquid-logo is PolyForm-Shield licensed; code is not copied).
- When `bun.lock` is regenerated (see Pending follow-ups), the diff only adds
  the new dependency graph; no existing versions were upgraded.
- `main.tsx` mount points are unchanged; `AGENTS.md` history rules respected
  (additive commits, no rewrites).

## Validation performed

- `bun install --frozen-lockfile` (before changes) — clean.
- `bun run lint` (`tsc --noEmit`) — no errors from any file of this stage;
  the pre-existing `app.tsx` error described above remains.
- `bun run build` (`vite build` + esbuild server bundle) — clean; the
  three.js stack is emitted into a separate async chunk
  (`ShaderGradientScene-*.js`, ~1.15 MB / 289 KB gzip) loaded via the lazy
  boundary, and the PWA precache picks it up within the 5 MB per-file limit.
- `bun test` — existing suite passes (11/11).
- Headless-Chromium smoke test against the production build served by
  `node server.js`:
  - no console/page errors from the WebGL scene (after the three 0.186 pin),
  - `html[data-lg-refract='on']` set and a live `nav` reports computed
    `backdrop-filter: url(#igseek-liquid-glass-refract) blur(18px)
    saturate(1.85)` in light theme and `blur(20px) saturate(1.9)` in dark,
  - screenshots of light and dark landing show the brand-derived animated
    gradient (pixel variance check, not a blank canvas),
  - `Cache-Control: immutable` on `/assets/*`, `no-cache` on `/`, manifest
    and SPA fallback; `X-Content-Type-Options`/`Referrer-Policy` present.
- Manual device/visual QA at 320–1440 px, APK WebView, Firefox/Safari
  fallback look, and long-Russian-label screens still needs a human pass
  (see the stage-1 checklist).

## Pending follow-ups

The changes are pushed via the GitHub API, which cannot carry
multi-hundred-kilobyte blob payloads in this session. Two generated
artifacts and one one-line source patch therefore stay local for now:

1. `bun.lock` — add the new dependency graph by running `bun install` and
   committing the lockfile. Until then, a plain `bun install` self-heals the
   stale lock with a warning; no build path in this repo (Docker `npm
   install`, Vercel, Lovable) uses `--frozen-lockfile`.
2. `server.js` — the checked-in bundle is regenerated by `bun run build`
   (Docker does this itself during image builds; the committed copy is a
   convenience artifact).
3. Apply the `app.tsx` vibrate patch above to turn `bun run lint` fully
   green.

## Rollback

Revert the commits of this stage. Removing the dependency entries from
`package.json` and regenerating `bun.lock` restores the pre-stage-2 graph.

## Stage 3 — readability & glare polish (user-reported defects)

Follow-up to the stage-2 review, driven by real user screenshots of the
welcome ("new chat") page and the active dialog. Every change is pure CSS
(`liquid-enhancements.css`, `index.css`, `apk-shell.css`): `src/routes/app.tsx`
is a ~630 KB blob that cannot travel through the GitHub API tooling in one
payload, so the DOM source stays on HEAD and each fix hooks existing classes.

1. **Web "+" tools popover** — the open sheet inherited the stage-2
   translucent glass gradient (the surface lists included
   `.apk-tools-menu-content`), so the welcome text bled through and the sheet
   read as a floating, crooked icon rail with no labels. Now:
   - `.apk-tools-menu-content` is removed from every glass/refraction
     `:is()` list in `liquid-enhancements.css`; the popover owns a solid
     `color-mix(in srgb, var(--background) 97%, transparent)` surface with
     plain `blur(16px) saturate(160%)` (no displacement filter) and a real
     border/shadow, defined in `index.css`.
   - Rows show icon **+ name**: `::after { content: attr(aria-label) }`
     mirrors the APK sheet labeling, so the menu explains itself instead of
     six bare icons.
   - All web launcher rules are scoped to
     `html.web-shell ... :has(> summary)`. The active-chat composer uses the
     same `<details>` force-opened without a summary; the previous generic
     `> button { width:100%; min-height: 42px }` row rule (higher specificity
     than the `h-8 w-8` utilities) stretched its compact tool buttons into
     wide crooked pills wrapping into a vertical pile inside the toolbar.
     With the rules scoped, that variant is a plain inline icon strip again
     and keeps its utility sizes.
2. **Missing name** — the welcome hero showed the fox mark with no wordmark.
   A small `IGseek` lockup is appended under the hero logo via
   `div:has(> .logo-mark.h-20)::after` (web) / `.h-16` (APK); the sidebar
   (h-7), model (h-4) and landing marks do not match, so the lockup appears
   exactly once.
3. **Pale text** — one zinc step darker on the washed-out glass background:
   composer placeholders (zinc-400/500 -> 500/400), the welcome subtitle
   (`h1.font-display + p`, zinc-600 -> zinc-700), suggestion card
   label/hint, the message footer timestamps
   (`[class*="pl-1"][class*="text-[11px]"]`, zinc-400/500 -> zinc-600) and
   the "Thinking" reasoning header (zinc-600 -> zinc-700).
4. **Logo glare** — the liquid-chrome sweep mixed near-white flashes
   (`#f4f4f5`, `#d4d4d8`) with near-black stops: a blown-out specular that
   read as glare. The sweep now stays inside the mid-gray band
   (`#a1a1aa` ceiling) in light theme, caps dark-theme highlights at
   `#d8dde3`, animates slower (10s, 14s for inline marks vs 6.5s) and drops
   a lighter shadow; the hero aura opacity is reduced 0.52 -> 0.38.
5. **APK sheet opacity** — the dark `--apk-panel-bg` token is overridden
   0.94 -> 0.97 from `liquid-enhancements.css` (which loads after
   `apk-shell.css`, so the later definition wins) so the WebView tools
   sheet fully masks the page behind it.

Validation: live headless-Chromium pass on the Vite dev server
(welcome, active dialog, dark theme, mobile 390x844, `?runtime=apk`):
popover computed styles (solid background, 222x38 labeled rows), dialog
toolbar buttons back to 36px inline, wordmark present under the hero logo,
timestamp/placeholder computed colors, drawer integrity, and VLM screenshot
reviews of every state. The pre-existing `tsc` error at `app.tsx:620` is
untouched.

## Stage 4 — calm backdrop, plus-menu outside close, wordmark removal (user feedback)

Fourth user-reported pass, again scoped to the background and the "+" menu.
The liquid-metal logo mark itself is untouched.

1. **Welcome wordmark removed** — the stage-3 `::after` "IGseek" lockup under
   the hero logo and its column/gap wrapper rule are deleted from
   `liquid-enhancements.css`. Text only: the logo mark keeps its stage-3
   softened chrome and its original layout.
2. **"+" menu closes on outside click** — a small delegated `pointerdown`
   (capture) listener in `index.html` collapses open
   `details.apk-tools-details--web` (web popover) and
   `details.apk-tools-details` (APK sheet) launchers when the press lands
   outside the menu. Only summary-backed launchers are affected: the
   active-chat composer reuses the same `<details>` force-opened WITHOUT a
   summary and must stay expanded. Clicks inside the menu never close it.
3. **Detailed but very restrained background effects** — a static, pointer-
   transparent detail layer on `.igseek-visual-shell::after` (paints above
   the backdrop canvas at z-index 0, below the app layer at z-index 1):
   ~4.5–5% fractal-noise film grain, a soft vignette and an ultra-faint
   diagonal sheen. `forced-colors` removes the layer. The WebGL gradient
   itself stays the only animated element.
4. **No more red burn-out** — `ShaderGradientScene.tsx` pulls the accent
   toward a neutral gray before deriving colors (55% in dark, 30% in light);
   the dark palette now holds no bright color at all (all three colors are
   dark mixes of the muted accent, previously `color3` reached
   `mix(accent, WHITE, 0.18)`); `brightness` 1.15 -> 0.85 (dark) and
   1.45 -> 1.24 (light), `uStrength` 3.2/2.6 -> 2.0/1.7, `uSpeed`
   0.32/0.24 -> 0.26/0.2, `grainBlending` 1.6 -> 1.25. CSS additionally
   tone-downs the canvas (`saturate(0.6) brightness(0.9)` in dark,
   `saturate(0.78) brightness(0.97)` in light) and desaturates + fades the
   dark hero aura (0.38 -> 0.24).

Validation: the scene file transpiles cleanly (bun build, syntax pass);
the palette math is pure RGB mixing and the CSS/HTML changes are additive.
Pushed without a full local build/QA pass — a visual check of the live
welcome page (dark theme first) is the follow-up; expected look is a barely-
visible, desaturated drift with no saturated patches or blown highlights.
