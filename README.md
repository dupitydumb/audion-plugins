# Audion Plugin Registry

Automated marketplace index for [Audion](https://github.com/dupitydumb/Audion) plugins.

> Looking to build a plugin? See the plugin development documentation in the [main Audion repository](https://github.com/dupitydumb/Audion) or on the Audion website. This README covers how plugins are discovered, validated, audited, and indexed.

## Published Registry

The generated catalog is served from:

```text
https://raw.githubusercontent.com/dupitydumb/audion-plugins/main/registry/main/registry.json
```

`registry/main/registry.json` is generated automatically. Do not edit it by hand.

## How Indexing Works

`.github/workflows/main.yml` runs every six hours (and on `repository_dispatch` with event type `plugin-released`, or manual `workflow_dispatch`):

1. **Discover** GitHub repositories carrying the `audion-plugins` topic.
2. **Pin** each repository's `default_branch` to an exact `commit_sha` so the manifest and entry file are fetched from the same snapshot.
3. **Validate** `plugin.json`:
   - Required fields: `name`, `version`, `author`, `type` (`js` or `wasm`), `entry`, `permissions`.
   - `entry` and `icon` must be safe relative paths inside the repository (no traversal, absolute paths, or URL schemes).
4. **Filter** against `blocked.json` (by repo URL, immutable GitHub `repo_id`, `owner_id`, author, or display name).
5. **Fetch & Hash** the entry file declared by `manifest.entry`:
   - Skips repositories whose entry file is missing or larger than `5 MB`.
   - Computes and stores the entry file's `sha256` alongside `commit_sha`.
6. **Audit & Quarantine** using `scripts/lib/audit.js`:
   - **High-risk checks (quarantined by default):** direct Tauri globals (`__TAURI__`, `__TAURI_INTERNALS__`), `child_process`, `document.cookie`, long encoded literals (obfuscation heuristic), empty entries, invalid WASM `\0asm` header, and newly added permissions compared to the previous build.
   - **Advisory checks (warned, still indexed):** `eval()`, `new Function()`, dynamic `import()`, and commit/hash changes on `verified: true` plugins.
   - Findings are written to the GitHub Actions job summary.
7. **Merge Overlays** from `curated.json` (`curated`, `verified`, `featured`, `hidden`, `allow_flagged`, `note`, and field overrides).
8. **Safety Guard** aborts publishing if zero plugins are produced or more than 20% of previously listed plugins disappear unexpectedly (blocked, hidden, and quarantined plugins do not count against this limit).
9. **Sort & Write** plugins deterministically (featured first, then by repo URL). No commit is made if nothing meaningful changed.

## Submitting a Plugin

1. Host your plugin in a public GitHub repository with `plugin.json` and its `entry` file at the paths declared in the manifest.
2. Add the **`audion-plugins`** topic to your repository settings.
3. Wait up to six hours for the next scheduled run, or trigger an immediate rebuild after a release:

```bash
gh api repos/dupitydumb/audion-plugins/dispatches \
  -f event_type=plugin-released
```

For `plugin.json` schema, permissions, and plugin APIs, refer to the [main Audion repository](https://github.com/dupitydumb/Audion) or the Audion website.

## Registry Maintenance

Two files at the repository root persist maintainer decisions across rebuilds:

### `blocked.json`

Prevents specific repositories, owners, authors, or display names from appearing in the registry. Prefer `repo_ids` and `owner_ids` (immutable GitHub IDs) so blocks survive repository renames or transfers.

```json
{
  "repos": ["github.com/someone/bad-plugin"],
  "repo_ids": [],
  "owner_ids": [],
  "authors": [],
  "names": ["Test Plugin. DO NOT INSTALL"]
}
```

### `curated.json`

Applies flags, overrides, and manual quarantine approvals matched by normalized repo URL (case-insensitive, ignoring `.git` and trailing slashes).

```json
{
  "plugins": {
    "https://github.com/someone/great-plugin": {
      "curated": true,
      "verified": true,
      "featured": true,
      "category": "audio",
      "description": "Overrides the plugin's own description"
    }
  }
}
```

Supported keys:

- `curated` — marks the entry as curated
- `verified` — marks the entry as manually reviewed
- `featured` — pins the entry to the top of the catalog
- `hidden` — removes the entry without adding it to `blocked.json`
- `allow_flagged` — allows an entry that would otherwise be quarantined by static audit or permission-escalation checks
- `note` — maintainer note published on the entry
- `name`, `description`, `category`, `tags`, `homepage`, `icon` — overrides values from the plugin's `plugin.json`

## Workflows

- **`.github/workflows/main.yml`** — builds and commits `registry/main/registry.json` on schedule, `plugin-released` dispatch, or manual dispatch (supports `force` input to bypass the safety guard for intentional removals).
- **`.github/workflows/pr-check.yml`** — runs `npm run validate` and `npm test` on pull requests to `main` with read-only permissions.
- **`.github/dependabot.yml`** — checks GitHub Actions updates monthly.

## Local Development

Requires Node.js 20+.

```bash
npm run validate    # validate curated.json, blocked.json, and existing registry.json
npm test            # run offline unit and integration tests
npm run check       # validate + test
npm run build:dry   # run discovery/build without writing files
npm run build       # full rebuild (uses GITHUB_TOKEN if set)
```

Pass `--force` to bypass the 20% loss safety guard when removals are intentional.
