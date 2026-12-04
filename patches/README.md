# IGdeploy patch queue

Targeted changes to large blobs (src/routes/app.tsx is ~628 KB and cannot
travel through the assistant's GitHub API tooling in one payload) are queued
here as unified diffs named `NNN-<slug>.patch`. The
`apply-queued-patches.yml` workflow applies them in lexical order, removes
the applied files and pushes the result to main.

Patch preambles carry `# Subject:` lines used as commit subjects.
