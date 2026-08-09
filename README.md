# KeepFlash Agent Skills

Official agent skills for [KeepFlash](https://keepflash.com).

## Install

```bash
npx skills add dante-is-shipping/keepflash-skills --skill keepflash
```

The `keepflash` skill lets supported AI agents search, read, cite, create, and safely update content in a user's private KeepFlash library. Authentication uses browser authorization; users never need to paste an access token into chat.

The installed Skill includes a stable bootstrap that checks KeepFlash's public signed release manifest, verifies the Ed25519 trust chain and bundle hashes, and loads the current runtime during the same invocation. Stable checks are cached for 15 minutes; compatible cached versions continue working offline.

## Repository layout

```text
skills/
└── keepflash/
    ├── SKILL.md
    ├── runtime/
    ├── trust/
    ├── scripts/
    ├── tests/
    └── references/
```

## Signed releases

`.github/workflows/publish-keepflash-skill.yml` builds the runtime-only JSON bundle, runs all Skill tests, signs the manifest, and publishes immutable objects to R2. Beta releases publish after CI; stable releases use the protected `skill-stable` environment and require the publisher to attest that the matching server capability is already deployed.

Configure these GitHub Environment values before the first release:

- Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `KEEPFLASH_SKILL_RELEASE_PRIVATE_KEY`
- Variables: `SKILL_RELEASE_R2_BUCKET`, `SKILL_RELEASE_PUBLIC_HOST` (hostname only), `SKILL_RELEASE_KEY_ID`

The initial public trust files are in `skills/keepflash/trust/`. Keep the root private key offline. The protected release private key must match the active root-signed keyring and should rotate within 90 days.

## License

MIT
