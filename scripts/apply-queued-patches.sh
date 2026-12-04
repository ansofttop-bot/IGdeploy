#!/usr/bin/env bash
# Apply queued patches (patches/*.patch) to the working tree before the Vercel
# build. src/routes/app.tsx is a ~628 KB blob that the assistant's GitHub API
# tooling cannot push in one payload, so targeted changes travel as small
# unified diffs in patches/ and are applied HERE, at build time, in lexical
# order (001, 002, ...). The repo's app.tsx blob stays untouched; the DEPLOYED
# bundle always contains the queued changes.
#
# Safety: every patch is checked first (git apply --check); one that no longer
# applies (already squashed into the blob by a maintainer, or conflicting with
# a newer direct edit) is skipped with a build-log warning and never fails the
# deploy. The script always exits 0.

set -uo pipefail

shopt -s nullglob
patches=(patches/*.patch)

if [ ${#patches[@]} -eq 0 ]; then
  echo "[apply-queued-patches] no queued patches — nothing to do"
  exit 0
fi

for p in "${patches[@]}"; do
  if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    if git apply --check "$p" 2>/dev/null; then
      if git apply "$p"; then
        echo "[apply-queued-patches] applied $p"
        continue
      fi
      echo "[apply-queued-patches] WARNING: git apply failed for $p — skipping"
    else
      echo "[apply-queued-patches] WARNING: $p does not apply (already applied or conflict) — skipping"
    fi
  fi
  # Fallback for build environments without git metadata.
  if command -v patch >/dev/null 2>&1; then
    if patch -p1 --dry-run --silent < "$p" >/dev/null 2>&1; then
      if patch -p1 < "$p" >/dev/null; then
        echo "[apply-queued-patches] applied $p (patch(1) fallback)"
        continue
      fi
    fi
    echo "[apply-queued-patches] WARNING: $p not applicable via patch(1) either — skipping"
  fi
done

exit 0
