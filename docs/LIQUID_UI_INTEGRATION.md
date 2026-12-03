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
