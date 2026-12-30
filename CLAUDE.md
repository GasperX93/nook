# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Nook is an Electron-based desktop application that manages a Bee node on the Swarm decentralized storage network. It downloads and runs the Bee binary, exposes a Koa REST API, and serves a custom React dashboard (`ui/`).

## Verify Before You Assert or Change

Do not reason from assumptions, memory, or diff text alone. Every claim about how code behaves must be checked against the actual source before you act on it.

**Before changing code:**
- Read the function/module you are modifying AND its call sites — not just the lines in the diff. Understand what actually happens, not what the names suggest.
- If the change depends on the behavior of a dependency (Bee API, a library, another repo), open that source or its docs and confirm. Never assume an API's shape, defaults, or error behavior from its name.
- If you cannot access the source of truth, say so explicitly and mark the assumption — do not silently build on it.

**Before flagging or "fixing" something as wrong/stale:**
- Read the full surrounding context (whole section/function, adjacent code, related config), not just the line that looks wrong. The answer is often right next to it.
- Try to refute your own finding first: "what would make this correct as-is?" Only proceed if it survives.
- Distinguish confirmed facts from suspicions. Unverified concerns are phrased as questions ("is X intended?"), never as assertions ("X is broken").

**General rule:** a smaller number of verified changes/findings beats broad plausible ones. If verification would take one file read or one command, that read is mandatory — plausible-but-wrong costs far more than the check.

## Commands

```bash
# Install (root .npmrc blocks dependency install scripts)
npm ci && npm run install:scripts   # install:scripts runs the 5 allowed ones (list in devkit.mjs)
cd ui && npm ci                      # ui/.npmrc blocks install scripts too; none are needed there

# Development
npm start              # Run Electron app + UI concurrently (dev mode)

# Build
npm run build          # Full build: tsc + build UI + copy UI assets
npm run build:desktop  # TypeScript compilation only (tsc)
npm run build:ui       # Build Bee Dashboard (ui/)
npm run copy:ui        # Copy UI dist into output

# Code quality
npm run lint           # ESLint fix + UI lint
npm run lint:check     # ESLint check only (no fix)
npm run check:types    # TypeScript type check

# Tests
npm run test:unit      # Run Jest unit tests (verbose)
cd ui && npm test      # Run Vitest tests for UI utility functions

# Packaging
npm run package        # Package Electron app (no installer)
npm run make           # Create platform installers (DMG, EXE, DEB, RPM, ZIP)
npm run publish        # Publish to GitHub releases

# Cleanup
npm run clean          # Remove dist/ and out/
npm run purge:data     # Clear app data folder
npm run purge:logs     # Clear app logs folder
```

## Architecture

The app has two main layers:

### Backend (`src/`) — Electron main process (TypeScript → CommonJS)

| File | Role |
|------|------|
| `index.ts` | Entry point: orchestrates startup sequence |
| `electron.ts` | Electron app lifecycle, tray icon, window management |
| `server.ts` | Koa HTTP server — REST API + serves React dashboard at `/dashboard` |
| `launcher.ts` | Spawns the Bee binary as a child process, streams logs |
| `log-rotator.ts` | Rotation-safe bee log writer (`bee.0.log` active, shift-on-rotate, buffered during rotation) |
| `lifecycle.ts` | `BeeManager`: start/stop/restart Bee; keep-alive loop |
| `funding-monitor.ts` | Detects ultra-light/light mode, polls wallet balance via RPC, auto-switches to light mode when funded; exposes its last check (`/status.funding`) and `checkFundingNow()` for onboarding |
| `rpc.ts` / `rpc-endpoints.ts` | Gnosis RPC relay with automatic fallback (`POST /rpc`, local non-browser callers only): rpc.gnosischain.com → gnosis-rpc.publicnode.com on 429/5xx/unreachable/range caps, 5-min cooldown, never re-sends a transaction of unknown fate. Bee's `blockchain-rpc-endpoint` and Nook's own providers point at it unless the user set a custom RPC in Settings (then used as-is) |
| `foreign-bee.ts` | Before every Bee launch: is 1633/1634 free, Nook's own leftover node (address = swarm.key), or a foreign node (don't launch, `/status.foreignBee` → blocking screen)? `isOwnBee()` guards every automatic spend (reserve buy, chequebook deposit, auto-renew) |
| `chequebook-monitor.ts` | Auto-funds the chequebook for bandwidth (deposits when balance drops below threshold; Bee answers a deposit when it is SENT, so no second one for 10 min; no refill for 5 min after a manual withdraw — `pauseChequebookRefill()` — because Bee's refill and Nook's withdraw sign from the same wallet; the "Bandwidth deposit" notice is written only once the deposit's receipt is on the chain) |
| `extend-monitor.ts` | Auto-extend: one pass over the drives that have it on (`runExtendPass` → `ok` / `failures` / `skipped`); a pass that could check nothing (Bee not ready) is repeated after 5 min, a failure after 1 h, otherwise every 6 h |
| `wallet-activity.ts` / `chain-transfers.ts` | Wallet activity (`/wallet-activity`): block explorer first; when it does not answer, xBZZ transfers read from the chain's logs (about 30 days, at most 12 log requests, kept 5 min — no plain xDAI transfers); then Nook's own records only. `source` says which |
| `manual-extend.ts` | "Extend drive" by hand (`POST /extend-drive`): pays for the time first, records the payment, then changes the size; refuses a size change on a deletable drive; an answer of unknown fate carries `pending: true` |
| `input-checks.ts` / `withdraw-request.ts` | Pure checks on what a route is sent (batch id, reference, amount, depth, collection path, withdraw request) — used before anything is written, sent or signed |
| `identity-cache.ts` | Server-side cache for the wallet-derived identity (survives page reloads) |
| `reclaimable.ts` | Deletable-drive engine (#99): uploads via etherchunk (client-side stamping + slot ledger), delete-frees-space, folders, upload jobs, on-chain expiry checks (#106) |
| `feed-update.ts` | Writes a feed update through bee-js and returns the feed's permanent address, checked to be 64 hex (`/feed-update`) |
| `pending-purchase.ts` | Drive purchases whose answer never came (Bee's 504 since 2.8.4, or a request cut off by a stop/crash/sleep): every purchase is noted on disk BEFORE it is sent (`trackPurchase`) and crossed out when Bee answers; a leftover one is matched to the batch Bee later lists under its `recovered` label and gets its name, Activity entry and (deletable drives) its registration. The reserve does the same for itself in `system-stamp.ts` |
| `reclaimable-registry.ts` | Registry of ledger-managed batches + poison guards (refuses Bee-stamped writes to them) |
| `browser.ts` / `nook-deep-link.ts` | Opens the dashboard in the default browser; `nook://` protocol deep links (contact links) |
| `status.ts` | `/status` endpoint — exposes `mode` (ultra-light/light), `assetsReady` |
| `config.ts` | Reads/writes Bee YAML config |
| `downloader.ts` | Downloads the correct Bee binary version |
| `blockchain.ts` | Wallet management, BZZ/DAI transactions |
| `api-key.ts` | Generates/validates the API key injected into the dashboard URL |
| `migration.ts` | Startup config migrations: each is an idempotent check on `config.yaml` (runs every launch); one-time moves use a marker file (e.g. the RPC-relay move) |
| `path.ts` | Platform-specific data/log paths |
| `port.ts` | Pins the Koa server to port **3054** (fails with a clear error if taken — the RPC relay URL written into Bee's config depends on it) |

**Startup sequence** (`index.ts`): migrations → splash → download Bee if needed → API key → claim port 3054 → start Koa server → init Bee config → launch Bee → start funding monitor → start chequebook monitor → setup tray → keep-alive loop.

**Bundled Bee version**: `EXPECTED_BEE_VERSION` in `src/downloader.ts` (currently **2.8.5**). On launch the downloader compares the installed binary's version and force-redownloads on mismatch — existing installs auto-upgrade. The download must match the SHA-256 pinned in `BEE_SHA256` (same file) or it is thrown away — **on every Bee bump replace all checksums** (from the release's `bee_<version>_checksums.txt`, cross-checked with the GitHub asset digests).

**Ultra-light / light mode**: New installs start in ultra-light mode (`swap-enable: false`, no `blockchain-rpc-endpoint`). Bee API is available immediately without funds. The funding monitor polls wallet balance every 15s. When xDAI is detected: stop Bee → write `blockchain-rpc-endpoint` and `swap-enable: true` → restart in light mode. Postage sync takes ~2–3 minutes thanks to clean snapshot loading.

**Server** (`server.ts`): Koa REST API. Serves the dashboard at `/dashboard` (unpacked from asar) and proxies `/bee-api/*` → `http://127.0.0.1:1633/*` (mirrors the Vite dev proxy so renderer code works in dev and prod). Routes: `/info`, `/status`, `/config`, `/logs/*`, `/restart`, `/redeem`, `/buy-stamp`, `/extend-drive` (manual Extend — the dashboard never tops up or dilutes through Bee directly), `/feed-update`, `/feed-read`, `/withdraw`, `/chequebook-withdraw`, `/peers`, `/grantee` (+ `GET|PATCH /grantee/:ref`), `/act/upload-metadata`, `/act/download/:hash`, `/upload-bytes` (direct/non-deferred — see #86), `/identity-cache`, `POST /funding/check` (onboarding "check now"), `/bee-readiness` (always 200 — quiet readiness polling), the unauthenticated `POST /rpc` relay (see `rpc.ts`), and the deletable-drive family: `GET|POST /reclaimable`, `DELETE /reclaimable/:batch` (expired only, 409 otherwise), `POST /reclaimable/:batch/upload?name=` (raw octet-stream body), `/reclaimable/:batch/stage` + `/reclaimable/stage/:id/file` + `/reclaimable/stage/:id/commit` (folder uploads), `GET /reclaimable/upload/:id` (job polling), `/reclaimable/:batch/folders`, `/reclaimable/:batch/files/:root` (DELETE + folder PATCH).

**Deletable (reclaimable) drives** (#99, Beta since 0.6.0): batches stamped CLIENT-SIDE by `etherchunk` (exact-pinned dep — never auto-bump; see `/check-deps` rules) against a per-drive slot ledger (SQLite + `.free` bitmap in the data dir). Deleting a file frees its exact `(bucket, slot)` pairs for reuse. Uploads are direct (receipt-per-chunk). The registry poison-guards these batches from every Bee-stamping path — a Bee-stamped write would corrupt the ledger and lose data. Expired drives are detected via Bee `GET /batches/:id` (404 trusted only when chain-synced), refused for upload (410), shown as tombstones in a collapsed UI section, and removable; empty expired drives auto-clean. v1 has NO sharing.

### Frontend (`ui/`) — Custom React app

Built with Vite + React 19 + Tailwind (shadcn primitives) + TanStack Query + Zustand. Pages (`ui/src/pages/`): Overview, Drive, AccessOnSwarm, Contacts, Account, Wallet, Identity, Settings, Logs, Dev. Apps (`ui/src/apps/`): Messages, WebsitePublisher. It's built separately, copied into `dist/ui/`, and served by the Koa server. The API key arrives as `?v=` in the address; `ui/src/lib/api-key.ts` takes it out of the address at once and keeps it for the tab in sessionStorage (`nook.apiKey.v1`); a tab without a key shows `OpenFromNook`.

Key files:
- `ui/src/api/bee.ts` — direct Bee node API calls (port 1633). Links to Swarm content use `swarmContentUrl()` (always Bee's own origin), API calls use `getBeeUrl()`. Includes ACT upload/download functions. **Note:** the `immutable` flag for stamp creation is sent as an HTTP **header**, not a query param (e.g. `headers: { immutable: 'false' }`). Default stamp type is **immutable** throughout the UI.
- `ui/src/api/server.ts` — calls to the Nook Koa backend (ACT metadata, grantees, feeds, stamps); a failed `serverPost` throws an Error with `status` and `pending` (payment of unknown fate)
- `ui/src/lib/amount.ts` / `ui/src/lib/withdraw-plan.ts` — typed amounts as exact bigints (never floating point) and what a withdraw will do; xDAI "Max" is worked out on the server (`sendNativeMax`)
- `ui/src/crypto/signer.ts` — Nook identity key: NookSigner interface, HMAC-SHA256 sub-keys from a master seed (Swarm ID app secret; pre-Swarm-ID wallet-signature secrets still load)
- `ui/src/store/identity.ts` — Zustand store for the identity signer; the secret is cached in Electron safeStorage (via `/identity-cache`) with a **sessionStorage** fallback under `nook.derivedKey.v1`. Never written to localStorage.
- `ui/src/hooks/useDriveMetadata.ts` — per-drive ACT metadata in localStorage (encrypted flag, history refs, grantee refs)
- `ui/src/hooks/useSharedDrives.ts` — shared drives localStorage store, share link parsing (feed-based and legacy snapshot)
- `ui/src/hooks/useDerivedKey.ts` — Swarm ID sign-in → identity signer; a wallet is payment-only and never changes the identity
- `ui/src/components/ShareModal.tsx` — grantee management (grant/revoke), share link generation, contact autocomplete
- `ui/src/components/AddSharedDriveModal.tsx` — import shared drives from share links, feed-based and snapshot
- `ui/src/apps/WebsitePublisher.tsx` — publish wizard (select → options → publishing → done); "Permanent address" (feed) defaults ON; remembers a bought-but-unused stamp and reuses it on retry (never double-buys); sidebar click resets wizard via `location.key`
- `ui/src/pages/Drive.tsx` — drive list (one line per drive, sorted by its column names; rename via hover pencil or the three-dot menu; Extend storage), the same menu, days left and used space in the header inside a drive, upload history with recursive folder tree, encrypted drives + ACT uploads, "My Drives" / "Shared with me" tabs (the shared list has the same one-line rows and column names: Name / Size / Items / From / Added, files under an opened drive by Name / Size), feed-based shared-drive sync, re-publish after revoke, collapsed "Expired" section for dead deletable drives; the file list inside a drive is sorted by Name / Size / Uploaded (time left is the drive's, shown in the header, not per file)
- `ui/src/components/DriveRow.tsx` / `DriveActionsMenu.tsx` / `ui/src/lib/list-sort.ts` — the one drive row both drive types share (each fills a `DriveRowView` through its own adapter), the shared three-dot menu, column headers, and the pure sort functions (choice kept in localStorage)
- `ui/src/components/ReclaimableDrive.tsx` — deletable-drive list adapter + detail view + expired tombstone row; usage bar amber past advertised size (overbuy reserve), red keyed on real bucket fullness (`mostUtilizedCount/slotsPerBucket`); downloads with stall guard/retry/re-attach (#105)
- `ui/src/theme.ts` — `WIDGET_THEME` for the multichain widget, mapped onto Nook's CSS-variable tokens (`rgb(var(--…))` resolves in-DOM, follows light/dark)
- `ui/src/lib/republish.ts` — re-encrypt & re-upload a drive's files under its current ACT key (post-revoke recovery)
- `ui/src/pages/Wallet.tsx` — balances (xDAI/xBZZ), collapsible multichain top-up widget, redeem gift code, swap
- `ui/src/pages/Account.tsx` — two tabs: Wallet + Identity (Nook address / identity publishing). Drive management lives on the Drive page.
- `ui/src/pages/Settings.tsx` — two-tab page: General (RPC URL, about) + Network (peer stats, developer mode toggle). Supports `?tab=network` query param.
- `ui/src/pages/Dev.tsx` — node config editor + live Bee logs + wallet key derivation test + "Exit Developer Mode" button (shown in dev mode only)
- `ui/src/components/Layout.tsx` — sidebar nav + Bee status banner; dot states: checking (gray), syncing/0 peers (orange), live (green), off (red); funding warning banner when mode is ultra-light
- `ui/src/hooks/useUploadHistory.ts` — localStorage records + folders with `parentFolderId` for subfolder support; includes `isEncrypted`, `actPublisher`, `actHistoryRef` fields
- `ui/src/index.css` — global styles (Nook design tokens on `:root.light`/`:root.dark`) + CSS overrides for `@upcoming/multichain-widget` internals (hiding the info banner and required-field asterisks, min-height, tooltip/info-icon contrast on light theme)
- `assets/splash.html` — startup splash screen (dark theme, iA Writer font, no external dependencies)

### Messaging (`ui/src/notify/` + `@swarm-notify/sdk`)

End-to-end encrypted messaging over Swarm feeds, using the **swarm-notify SDK** (`ui/package.json` points at a pre-built `.tgz` on a swarm-notify GitHub release, tagged `v<version>-<commit>`; the lockfile pins its checksum. To move to a new SDK commit: build + `npm pack` it there, publish the file as a release, change the URL and run `npm install --package-lock-only` in `ui/`):

- **Append-only mailbox** (v2 feed topic): one message = one immutable feed index. The sender owns a persisted per-recipient **send cursor** (`notify/messages.ts`) so writes never depend on a network read-latest. ALL senders route through `notify/send-message.ts` → `sendMailboxMessage` (cursor + `mailbox.send`); per-recipient serialization via `notify/send-queue.ts`; node-readiness gate via `notify/bee-ready.ts`.
- **Payloads are direct-pushed** (`deferred: false` in the SDK and in Koa `/upload-bytes`) — "sent" means on-the-network; feed slots (SOC writes) are always direct in Bee.
- **First contact**: on-chain invitation ping via a notification registry on Gnosis (`registry.sendNotification`, signed and paid by the node wallet via the server) — surfaces the invite before the recipient has added you back. The **Nook address** is the address of the Swarm ID-derived identity key (never call it "ETH/wallet address" in UI).
- Contacts/threads/cursors are localStorage, **namespaced per derived identity** (`notify/active-identity.ts` `nsKey`).

### ACT encryption architecture

Encrypted drives use Bee's ACT (Access Control Trie) for chunk-level encryption. Three layers share one ACT history chain:

1. **Files** — uploaded with `swarm-act: true` header, each returns a new `Swarm-Act-History-Address`
2. **Grantees** — managed via `/grantee` endpoints, added to the SAME ACT chain (pass `historyRef`)
3. **Metadata feed** — Nook application layer. Feed topic: `keccak256(batchId + 'nook-drive-meta')`. Points to ACT-encrypted JSON metadata listing files. Wrapper (public) → metadata (ACT-encrypted).

ACT history chaining is critical: every operation returns a new history address that must be passed to the next operation. Breaking the chain means grantees lose access.

Share links: `nook://drive-share?topic=<hex>&owner=<hex>&publisher=<hex>&…` (parsed in `useSharedDrives.ts`). Non-grantees can read the feed but cannot decrypt the metadata (403).

ACT uses the **Bee node's public key** (from `/addresses`) as the sharing key, NOT the Nook identity key. The identity key is used for messaging and the identity feed (Nook address); ACT on account keys is a future direction.

**Revoke rotates the ACT key** (Bee `pkg/accesscontrol`): content uploaded before a revoke stays encrypted under the OLD key, so a re-granted person can't open it until the drive is **re-published** (`ui/src/lib/republish.ts` re-encrypts files under the current key).

**Bee 2.8.4 ACT format (#5744)**: ACT uploads and grantee lists return **81-byte references** (162 hex) and ACT uploads are always chunk-encrypted. bee-js's `Reference` accepts 32/64-byte references only; bee-js 14 adds `ActReference` for the 81-byte form (grantee calls, uploads with `act`, `MantarayNode.unmarshal`). Nook keeps these references as plain strings and makes every ACT call through plain `fetch` (`makeActBee` in `server.ts`, `/act/download`), not through bee-js. An ACT made before 2.8.4 gets a **new key on its first grantee change, an add too**: `act-head.ts` marks histories made/changed on 2.8.4 (`actNonced`) and reports `keyRotated` for the others, which triggers a re-publish. Re-publish now writes new chunks every time (fresh chunk keys), so it uses drive space again. Encrypted folders keep their file list on the record (`collectionPaths`) and re-publish reads files back by path; listing such a manifest through bee-js 14 is documented upstream but untested in Nook.

**bee-js 14**: `feed.createManifest` returns an upload result, not the reference — the permanent address is `result.reference` (`src/feed-update.ts`, which also checks it is 64 hex).

**Shared/encrypted content uploads are direct** (`swarm-deferred-upload: false`) — deferred uploads left chunks on the local light node and recipients got 404s. This applies to ACT file/collection uploads, metadata, and the feed wrapper.

## UI terminology

Swarm concepts are abstracted in the UI to avoid exposing technical internals:

| Swarm concept | UI term |
|---------------|---------|
| Postage stamp | Drive |
| Top up stamp | Extend drive |
| Stamp TTL | Expires in |

Never use "stamp", "postage", or "top up" in user-facing strings.

## Key data paths (runtime)

- **macOS logs**: `~/Library/Logs/Nook/`
- **macOS data**: `~/Library/Application Support/Nook/`
- **Windows logs**: `%LOCALAPPDATA%\Nook\Log\`
- **Windows data**: `%LOCALAPPDATA%\Nook\Data\`
- **Linux logs**: `~/.local/state/Nook/`
- **Linux data**: `~/.local/share/Nook/`

## Build output

- `dist/desktop/` — compiled TypeScript (main process)
- `dist/ui/` — built React dashboard
- `out/` — packaged Electron app (after `npm run package`/`make`)

## Branch workflow

- Feature/fix branches PR into **`develop`** (the default branch). develop is the testing ground — merge before testing, fix-forward there.
- **`master` is release-only** (branch-protected): release = PR develop → master (with version bump + CHANGELOG), `gh pr merge --admin`, tag `vX.Y.Z` on the merge commit. CI attaches Win/Linux assets on the tag; macOS DMG/ZIP are built and uploaded manually.
- Update `CHANGELOG.md` on every release.

## Electron & packaging

- Uses `electron-forge` with `forge.config.js` for packaging/publishing
- Targets: macOS (DMG + ZIP, with notarization), Windows (Squirrel EXE), Linux (DEB + RPM)
- Auto-updater is configured via electron's built-in mechanism
- TypeScript config (`tsconfig.json`): `"module": "commonjs"`, output to `dist/desktop/`
