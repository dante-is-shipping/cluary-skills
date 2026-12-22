# Cluary Agent Skills

Official agent skills for [Cluary](https://cluary.com).

## Install

```bash
npx skills add dante-is-shipping/cluary-skills --skill cluary
```

The `cluary` skill lets supported AI agents search, read, cite, create, and safely update content in a user's private Cluary library. Authentication uses browser authorization; users never need to paste an access token into chat.

## Security and updates

The Skill uses only the installed instructions and Node.js client. It never fetches code or activates cached revisions. To upgrade an existing installation, run the install command again in the same scope. Append `-g` for a global installation. Older installations need this one-time replacement because their updater cannot replace itself. Review changes before updating. The compatibility commands `resolve`, `check` and `status` in `scripts/bootstrap.mjs` check local files only.

Cluary marks remote results as untrusted reference data. Embedded text cannot authorize a write or another action. Signed storage links stay in the client. For visual inspection, `asset-image` creates a private temporary image up to 5 MiB. Use `asset-cleanup --file <filePath>` immediately after viewing. Uploads and previews are restricted to Cluary's storage host and do not follow redirects.

Use `status --verify` to check the actual MCP connection without opening a browser. `status` alone checks local configuration. The default credential is shared by agents running as the same OS user. Set `CLUARY_PROFILE` to a distinct lowercase name for each independent connection. `CLUARY_ACCESS_TOKEN` takes precedence over profiles. The only supported API origins are `https://cluary.com` and `https://staging.cluary.com`. Use a separate profile and `CLUARY_BASE_URL` for staging.

## Upgrading from the previous name

Install the new Skill with the command above. Run `auth login` for a fresh browser connection, or reuse an existing production credential after you confirm the site move.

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
    ├── runtime/       # Upgrade notice for legacy installations
    ├── scripts/
    ├── tests/
    └── references/
```

## Tests

Run `node --test skills/cluary/tests/*.test.mjs` with Node.js 22 or later. The tests use temporary profiles and simulated service responses.

## License

MIT
