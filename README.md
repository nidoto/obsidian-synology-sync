# Synology QuickSync (TOTP + Cloud Snapshot fork)

An [Obsidian](https://obsidian.md) plugin that syncs your vault with a **Synology NAS** through QuickConnect / the File Station API.

> **This is a community fork of [fangjing2021/obsidian-synology-sync](https://github.com/fangjing2021/obsidian-synology-sync), maintained by [nidoto](https://github.com/nidoto).**
> It keeps the original bidirectional sync engine and adds TOTP two-factor login support, a cloud tree-snapshot fast path, and manual snapshot management.

## What's different in this fork (v1.4.0)

- **TOTP / 2FA login** — accounts with two-factor authentication enabled can log in by entering the current 6-digit code. After a successful login the device token is remembered, so later logins can reuse it without a fresh code ("Trusted device", resettable in settings).
- **Cloud tree snapshot** — the remote directory tree is cached at `<remote>/_synology-sync/.syno-tree-snapshot.json`. Sync reads the snapshot instead of walking thousands of folders with the slow List API, with automatic fallback to a full scan and safety guards against stale/suspicious snapshots.
- **Local snapshot management** — settings buttons to generate a snapshot from the local vault (`_synology-sync/.syno-tree-snapshot.json`, `mtime` in seconds) and to upload it to the NAS, with step-by-step verification.
- **Snapshot/remote mismatch protection** — if the cached tree disagrees with the actual NAS state, local files are preserved as `(conflict-syno-<timestamp>)` copies instead of being deleted, and the remote state is re-verified.
- **Live sync progress window** — dark, monospace, mobile-friendly log console (ribbon icon / command / auto-open), plus a rotating diagnostics log (`syno-sync.log`).
- **20-second network timeouts** on every request so a dead NAS can never freeze the UI indefinitely.
- Existing upstream features are retained: one-click safe recovery, conflict deduplication, rename detection with optimistic locking, ignore patterns, periodic sync, LAN + QuickConnect routing.

## Installation

### Via BRAT (recommended)

1. Install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin.
2. In BRAT, choose **Add Beta plugin** and enter this repository's URL (`https://github.com/nidoto/obsidian-synology-sync`).
3. BRAT installs the latest **Release** of this repo.

### Manual

Copy `main.js` and `manifest.json` from a Release into:

```
<your-vault>/.obsidian/plugins/synology-quicksync/
```

then enable **Synology QuickSync** in *Settings → Community plugins*.

## Configuration

Open *Settings → Synology QuickSync* and fill in:

- **QuickConnect ID** (WAN) and optional **LAN address** (e.g. `http://192.168.1.100:5000`) for fast local sync.
- **DSM account / password** and, if 2FA is enabled, the current **TOTP code**.
- **Remote vault path**, e.g. `/homes/<user>/Obsidian/<vault>`.

Use **Test connection** to verify reachability and authentication.

## Building from source

```bash
npm install
npm run build      # produces main.js in the repo root
npm test           # vitest suite
```

Requires Node.js 20+.

## Security notes

- The DSM password is stored **in plain text** in the plugin's local `data.json` (as in the upstream plugin). It never leaves your machine, and `data.json` is ignored by Git in this repository.
- Do not commit `data.json` or `syno-sync.log`. Both are listed in `.gitignore`.

## Credits & license

Based on [obsidian-synology-sync](https://github.com/fangjing2021/obsidian-synology-sync) by **fang** (MIT License). Fork modifications by **nidoto**. See [LICENSE](LICENSE).
