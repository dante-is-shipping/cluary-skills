# Cluary Agent Skills

Official agent skills for [Cluary](https://cluary.com).

## Install

```bash
npx skills add dante-is-shipping/cluary-skills --skill cluary
```

The `cluary` skill lets supported AI agents search, read, cite, create, and safely update content in a user's private Cluary library. Authentication uses browser authorization; users never need to paste an access token into chat.

The installed Skill includes a small bootstrap that checks the canonical GitHub repository every six hours while in use. Run `check --json` to force a check. It switches to a new runtime only when `main` advances to a different commit SHA and keeps the last successful runtime available offline.

Use `status --verify` to check the actual MCP connection without opening a browser. `status` alone checks local configuration. The default credential is shared by agents running as the same OS user. Set `CLUARY_PROFILE` to a distinct lowercase name for each independent connection. `CLUARY_ACCESS_TOKEN` takes precedence over profiles.

## Upgrading from the previous name

Install the new Skill with the command above. The older updater looks for a different directory and can only use its cached runtime after the move. The new installation starts with a separate cache. Run `auth login` for a fresh browser connection, or reuse an existing production credential after you confirm the site move.

To reuse a credential, run the following command locally with your previous absolute credential file path and its exact HTTPS origin without a trailing slash.

```bash
node "<installed-skill-directory>/scripts/cluary.mjs" auth migrate "<absolute-credential-file>" "https://previous.example"
```

This command copies the credential locally for future requests to `https://cluary.com`. It checks the saved origin, leaves the source intact, and refuses to overwrite a Cluary credential. It makes no network requests. The two copies share one authorization, so logging out of either revokes access for both. Never paste a token in chat. For managed credentials, update the environment variable names to `CLUARY_ACCESS_TOKEN` and `CLUARY_BASE_URL` in the host configuration instead.

## Repository layout

```text
skills/
└── cluary/
    ├── SKILL.md
    ├── runtime/       # Non-discoverable offline runtime instructions
    ├── scripts/
    ├── tests/
    └── references/
```

## Runtime updates

`skills/cluary/scripts/bootstrap.mjs` keeps a shallow bare clone in the user's shared Cluary cache, fetches the fixed HTTPS `main` ref, installs runtime files into a commit-addressed directory, and atomically updates state. Failed Git checks fall back to the compatible cached runtime. `rollback` restores the previous commit until `main` advances again.

## License

MIT
