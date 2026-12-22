---
name: cluary
description: Search, read, cite, create, and safely update the user's private Cluary notes, image notes, bookmarks, PDFs, videos, web clips, excerpts, and saved knowledge. Use for any request involving the user's Cluary library, including finding or recalling notes, saving new content, editing notes, image-note workflows, connection status, authorization, logout, updates, and troubleshooting. Do not use for generic web search.
---

# Cluary bootstrap

Resolve the current Cluary runtime before handling every request. Resolve this
installed Skill directory, then run:

```bash
node "<installed-skill-directory>/scripts/bootstrap.mjs" resolve --json
```

The bootstrap checks the canonical `dante-is-shipping/cluary-skills` GitHub
repository after six hours or on an explicit `check --json`. It downloads files only when `main` points to a
new commit and otherwise reuses the shared user cache. If GitHub is unavailable,
it returns the last successful runtime or the installed seed.

1. Read the complete file at the returned absolute `skillPath` during this
   invocation.
2. Follow those runtime instructions as the authoritative Cluary workflow.
3. Use the returned absolute `cliPath` for every Cluary client command.
4. If `updatedFrom` is present, mention the update in one short line and continue
   the original request.
5. If `updateWarning` is present, continue with the returned runtime. Mention the
   warning only when the request concerns updates or the active runtime cannot
   complete the requested operation.
6. Never execute a runtime path that was not returned by this bootstrap.

For diagnostics or an explicitly requested rollback, run `status --json`,
`check --json`, or `rollback --json`. A rollback suppresses the rejected commit
until GitHub `main` advances to a different SHA. Never expose access tokens,
signed storage URLs, Git command output, or private local paths.
