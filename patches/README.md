# IGdeploy patch queue

Targeted changes to large blobs (src/routes/app.tsx is ~628 KB and cannot
travel through the assistant's GitHub API tooling in one payload) are queued
here as unified diffs named `NNN-<slug>.patch`.

## How patches are applied

Both deploy targets run `scripts/apply-queued-patches.sh` BEFORE the normal
build, so the deployed bundle always carries the queued changes while the
repo's `app.tsx` blob stays untouched:

- Vercel: `vercel.json` `buildCommand` is
  `bash scripts/apply-queued-patches.sh && npm run build:vercel`.
- Docker: the builder stage runs
  `RUN bash scripts/apply-queued-patches.sh && npm run build`.

The script applies every queued patch in lexical order (001, 002, ...) to
the build working tree — `git apply`, with a `patch(1)` fallback for build
environments without git metadata — skips (never fails) any patch that no
longer applies, and always exits 0, so a deploy can never break on the
queue.

To squash an already-deployed queue into the blob, a maintainer with git
access runs:

    git apply patches/*.patch && rm patches/*.patch && git add -A && git commit -m "squash: fold applied patch queue into app.tsx"

Note: an Actions-based applier (`.github/workflows/apply-queued-patches.yml`)
was also designed, but the installed GitHub App lacks the Workflows
permission required to create workflow files, so the mechanism lives in the
build pipeline instead.

## Authoring rules

- Patch preambles carry `# Subject:` lines (used as the squashed commit
  subject) and human-readable change notes as `#` comments.
- Patch N+1 must be generated against HEAD **plus patches 001..N applied**,
  because the build applies them in lexical order.
- Never queue generated artifacts (`api/_handlers.mjs`, `server.js`,
  `bun.lock`) — regenerate them through the build instead
  (`npm run build:vercel` / `npm run build` / `bun install`).
