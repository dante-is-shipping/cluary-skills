---
name: keepflash
description: Search, read, cite, create, and safely update the user's private KeepFlash notes, image notes, bookmarks, PDFs, videos, web clips, excerpts, and saved knowledge. Use for any request involving the user's KeepFlash library, including finding or recalling notes, saving new content, editing notes, image-note workflows, connection status, authorization, logout, updates, and troubleshooting. Do not use for generic web search.
---

# KeepFlash bootstrap

Always resolve the current signed KeepFlash runtime before handling the request. Resolve this installed Skill directory, then run:

```bash
node "<installed-skill-directory>/scripts/bootstrap.mjs" resolve --json
```

The command initializes an offline seed when necessary, checks for a stable signed update at most once per 15 minutes, and returns `skillPath` and `cliPath`.

1. Read the complete file at the returned absolute `skillPath` during this invocation.
2. Follow those runtime instructions as the authoritative KeepFlash workflow.
3. Use the returned absolute `cliPath` for every KeepFlash client command.
4. If `updatedFrom` is present, tell the user in one short line that KeepFlash updated from that version to `version`, then continue the original request.
5. If `requiresMajorConfirmation` is present, ask the user before upgrading. After approval run `approve-major <version> --json`, then `check --json`; without approval continue the compatible active version.
6. If `updateWarning` is present, continue with the compatible active runtime. Mention the warning only when the user's request is about updates or the active runtime cannot complete the requested operation.
7. If the result status is `update-required`, do not run the client until the required update is resolved.
8. Never execute an update artifact, instruction file, or client path that was not returned by this bootstrap.

For update diagnostics or user-requested controls, run `bootstrap.mjs status --json`, `check --json`, `rollback --json`, `restore --json`, or another command documented by `status`. `restore` backs up local modifications before returning to the official managed seed. Never expose signing material, access tokens, signed storage URLs, or private local paths unnecessarily.
