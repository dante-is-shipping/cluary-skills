# KeepFlash Agent Skills

Official agent skills for [KeepFlash](https://keepflash.com).

## Install

```bash
npx skills add dante-is-shipping/keepflash-skills --skill keepflash
```

The `keepflash` skill lets supported AI agents search, read, cite, create, and safely update content in a user's private KeepFlash library. Authentication uses browser authorization; users never need to paste an access token into chat.

The installed Skill includes a small bootstrap that checks the canonical GitHub repository on every activation. It switches to a new runtime only when `main` advances to a different commit SHA and keeps the last successful runtime available offline.

## Repository layout

```text
skills/
└── keepflash/
    ├── SKILL.md
    ├── runtime/       # Non-discoverable offline runtime instructions
    ├── scripts/
    ├── tests/
    └── references/
```

## Runtime updates

`skills/keepflash/scripts/bootstrap.mjs` keeps a shallow bare clone in the user's shared KeepFlash cache, fetches the fixed HTTPS `main` ref, installs runtime files into a commit-addressed directory, and atomically updates state. Failed Git checks fall back to the compatible cached runtime. `rollback` restores the previous commit until `main` advances again.

## License

MIT
