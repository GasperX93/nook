# Changelog

## [0.7.9](https://github.com/GasperX93/nook/releases/tag/v0.7.9) (2026-12-30)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Drive page
* **One line per drive** — the drive list is now a compact table: name, used space, items, last upload and days left. More drives fit on the screen.
* **Sort by any column** — click a column name to sort, click again to reverse. Nook remembers your choice.
* **Drive options inside a drive** — Extend drive, Auto-extend, Share and Rename are now also in the three-dot menu when a drive is open, next to its days left and used space.
* **Sortable file list** — files inside a drive sort by name, size or upload date, and each file shows when it was uploaded.
* **Shared with me** — the same compact list, with who shared each drive and when you added it.
* **Narrow windows** — the name of a drive or file always stays readable; other columns give way first.

### Extending drives and withdrawing
* **Extend drive handles a slow network** — if the network gives no clear answer, Nook tells you the extension may still go through and shows it once it arrives. There is nothing to press again.
* **Auto-extend waits for an answer** — after a payment with no clear answer, Nook waits before it tries again.
* **Exact withdraw amounts** — the amount you type is the amount that arrives. "Max" for xDAI holds back the fee and works.
* **Clear message for an address that cannot receive xDAI** — nothing is sent.
* **"Extending…"** — after you pay for more time, the drive says so until the new days show.

### Wallet activity and notices
* **Activity without the block explorer** — when the explorer does not answer, Nook reads your xBZZ movements of about the last 30 days from the chain.
* **Notices show at once** in the bell.
* **Bandwidth deposit** — the notice appears once the payment is confirmed.

### Fixes
* **Stopping and restarting the node** — Nook waits until the node has really stopped before starting it again.
* **Deletable drives** — a deletable drive can no longer be shown and used as a normal one while the page is loading. Folder and file names are checked on upload.
* **Shared drive message** — "Open" takes you to that drive.
* **Renaming a shared drive** shows at once.
* **Your own Nook address** can't be added as a contact.
* **Update** — if Nook does not come back after an update, the dashboard tells you to open it again.
* **macOS** — Nook no longer shows in the Dock for a moment at start.
* **Auto-extend check** — when the node is not ready at start, the check is repeated after a few minutes, not after hours.

### Under the hood
* **The dashboard key is out of the address bar** — it is kept for the open tab only and no longer written to the log file.
* **Input checks** on the routes that write, send or sign.
* **The status answer** no longer contains the node password.

## [0.7.8](https://github.com/GasperX93/nook/releases/tag/v0.7.8) (2026-12-20)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Important: shared encrypted drives need 0.7.8 on both sides
* **Update before you share** — this version brings a new Bee node with a new format for encrypted drives. A drive shared from 0.7.8 can't be opened in 0.7.7 or older; the older version shows "Could not access this drive". The person only needs to update Nook, nothing has to be shared again. Drives shared from an older version still open in 0.7.8.
* **The share window says so** — it reminds you that people you share with need Nook 0.7.8 or newer.

### Bee 2.8.5
* **New Bee node** — Nook now runs Bee 2.8.5, which includes the security fixes of Bee 2.8.4 and a fix for uploads reaching the network. Updating is recommended. Nook downloads the new node by itself on first start.
* **Older encrypted drives are brought to the new format when needed** — when you add a person to an encrypted drive made before this version, Nook re-publishes the drive so everyone with access can open all files. After removing a person, use Re-publish drive as before. A re-publish now uses drive space again each time.

### Buying and extending drives
* **A purchase that takes long is no longer lost** — if the network is slow, Nook tells you the purchase is still on its way and not to buy again. The drive then appears by itself with its name and type, and you pay once.
* **Also when the purchase is interrupted** — if your node stops or the computer sleeps in the middle of a purchase, the drive comes back with the name you gave it, and as a deletable drive if you chose that.

### Fixes
* **Expired drive with auto-extend** — the "Couldn't extend" notice came back after every start. Nook now tells you once and switches auto-extend off for that drive.
* **Swarm ID connect window** — it no longer offers to buy a drive that Nook doesn't use.

### Under the hood
* **Safer builds** — the Bee download is checked against a pinned checksum, install scripts of dependencies are blocked, and release builds are made only from the release branch.
* **Security updates** of Electron and several libraries.

## [0.7.7](https://github.com/GasperX93/nook/releases/tag/v0.7.7) (2026-10-31)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### ENS
* **ENSv2 support** — ENS upgraded to ENSv2 on 27 October. Linking a domain to your website now supports both ENSv1 names and names upgraded to or registered on ENSv2.
* **Complete domain list** — the list includes ENSv2 names. A domain can also be typed.
* **Check before signing** — Nook verifies that the link will succeed before the wallet asks for confirmation, and explains why if it won't (for example, the wallet doesn't own the name, or there isn't enough ETH for the fee).

## [0.7.6](https://github.com/GasperX93/nook/releases/tag/v0.7.6) (2026-10-24)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Fixes
* **Update on Mac works reliably** — clicking Update could keep spinning with your node stopped, especially if you clicked a while after the update was ready. Nook now restarts into the new version, and if an update can't finish it starts your node again and tells you to quit and reopen Nook.
* **The update notice names the right version.**

### Update keeps spinning?
* Quit Nook from the menu-bar icon and open it again — the update finishes then. This can still happen once, when updating from 0.7.5 or older to 0.7.6.

## [0.7.5](https://github.com/GasperX93/nook/releases/tag/v0.7.5) (2026-10-24)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Security
* **Tighter local security** — Nook's local server and node are locked down further. Updating is recommended. Nothing changes in how you use Nook.

## [0.7.4](https://github.com/GasperX93/nook/releases/tag/v0.7.4) (2026-10-23)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Fixes
* **Safer Bee updates** — Nook now downloads its Bee node only when Bee itself changes, and checks every download before using it. In rare cases a download that went wrong could leave Nook on "Starting your node" after an update; Nook now repairs that by itself on the next start.

### Stuck after updating to 0.7.3?
* Quit Nook, delete the files `bee` and `nook.version` in Nook's data folder (macOS `~/Library/Application Support/Nook`), and start Nook — it downloads Bee again. Your wallet, drives and contacts stay. Or install 0.7.4, which repairs it by itself.

## [0.7.3](https://github.com/GasperX93/nook/releases/tag/v0.7.3) (2026-10-23)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Use Nook in any browser
* **Contacts and conversations in every browser** — contacts, your name and read status are kept in the Nook app folder, not only in the browser. Another browser, a private window or cleared site data shows your contacts and whole conversations, including the messages you sent.
* **Drives in every browser** — file lists, folders, encrypted-drive settings and Shared with me are kept in the app too. Every browser on the computer shows the same drives, and a change in one shows in the others within seconds.

### Messages
* **Conversations load fast again** and no longer get stuck on "Loading conversation…".
* **A sent message never shows twice.**
* **A contact who wrote to you never falls back to "Send invite"**, and invites you sent or accepted are remembered in every browser.

### Sharing encrypted drives
* **Giving someone access during an upload works** — before, an encrypted upload that finished after you shared the drive locked the new person out.
* **Send update** is a clear button and can't send the drive twice. Opened from "Notify recipients", the share dialog says who got the update.
* A renamed drive shows its new name in every browser.

### Fixes
* Image files download again — a thumbnail could block the download.
* A new browser no longer shows "Access removed / restored" for old drive messages.

### Upgrading from 0.7.2
* **Open Nook once in the browser you usually use** after updating. That browser hands its contacts and drive lists to the app; after that every browser shows them.
* Until then, a new browser or private window shows a notice and doesn't know which drives are encrypted — don't upload to encrypted drives there.
* Going back to 0.7.2 keeps your files and contacts, but don't share or remove access to encrypted drives while on 0.7.2.

## [0.7.2](https://github.com/GasperX93/nook/releases/tag/v0.7.2) (2026-10-20)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Drives
* **Cheaper drives** — sizes are 110 MB, 680 MB, 2.6 GB, 7.7 GB and 20 GB, and each costs about half (or less) of what the same size cost before. Older drives now show their true size, which can be bigger than before.
* **Used space you can trust** — a drive shows how much it really stores, including folder indexes and older versions of a website. "Almost full" and "Full" still warn you in time.
* **Files that don't fit are refused before uploading**, with how much space is left.

### Extend drive
* **The price you see is the price you pay**, also on drives whose node was behind the network.
* **A bigger drive stays bigger** after Nook restarts. (Bee kept a size change only until the next restart unless something was uploaded; Nook now saves it right away.) A drive that already lost its bigger size says so, and adding space fixes it.
* The drive shows "Extending to …" until the network confirms the new size.

### Identity & messages
* **More room** — the reserved space for your identity and messages holds about 800 messages (was about 5). When it gets old or full, Nook buys a new one instead of changing the old one; the old one runs out on its own.

### Updates
* **An Update button** — when a new Nook is out, the sidebar and Settings show it. On Mac and Windows it's already downloaded in the background: click Update and Nook restarts into it.

### Under the hood
* bee-js 13.

### Upgrading from 0.7.1
* **Nook buys new reserved space once, by itself** — about 2.5 xBZZ from the node wallet, a couple of minutes after the first start. Keep about 3 xBZZ in the wallet; if there's less, the bell tells you how much to add.
* **Open Messages after updating**, so nothing unread is left in the old space, which runs out within a month.
* This update still shows the old "Restart?" pop-up; the Update button is there from 0.7.2 on.

## [0.7.1](https://github.com/GasperX93/nook/releases/tag/v0.7.1) (2026-10-15)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Messages
* **A more compact chat** — messages from one person stack together, the time sits inside the bubble, a "Today / Yesterday / date" line separates days, and your messages (grey, on the right) are easy to tell from theirs (outlined, on the left).
* **Formatting** — **bold**, *italic*, `code`, code blocks, lists and clickable links. Use the buttons above the message box or ⌘B, ⌘I, ⌘E and ⌘⇧8 (Ctrl on Windows and Linux).
* **A message box that grows** with what you write, and a small arrow above it to open it wider for long messages.

### Fixes and wording
* **Adding a contact by Nook address works without the `0x` in front** — before, Nook said the person hadn't published their identity.
* **"Auto-renew" is now "Auto-extend"** everywhere, including the reserved space for identity and messages in Settings.
* New splash tagline: "Your own corner of the web".

### Under the hood
* **Bee 2.8.3** — fixes for chequebook setup, downloads and stewardship, and stricter safety checks on stored data.
* Swarm ID 0.7.0 — your Nook address stays the same.

### Upgrading from 0.7.0
* **The first start takes a little longer** — Bee 2.8.3 converts its local storage once. After that, don't go back to 0.7.0 on the same computer.
* **Coming from 0.6 on a Mac?** macOS may ask once for your password to let Nook read "Nook Safe Storage" in your keychain (0.7 is the first signed version). Choose **Always Allow**.

## [0.7.0](https://github.com/GasperX93/nook/releases/tag/v0.7.0) (2026-09-29)

New to Nook? Read the [user guide](https://nook-drive.eth.limo/docs.html) and [how Nook works](https://nook-drive.eth.limo/how-it-works.html) on the Nook website — [nook-drive.eth.limo](https://nook-drive.eth.limo).

### Sign in with Swarm ID
* **Swarm ID is your Nook identity** — one account you own, used for contacts, messages and being findable. Your Nook address is derived from it, so signing in again after a reinstall gives you the same address. A browser wallet is now only for paying — it never creates or changes your identity.
* **Findable by default** — during setup Nook publishes your identity for you, so others can reach you by your Nook address.

### Drives that take care of themselves
* **Auto-renew** — opt in per drive, and Nook extends it before it runs out, from the node wallet.
* **Reserved space for messages** — Nook sets aside a small space (about 3 xBZZ, 3 months, renewed automatically) for your identity and messages, so they never compete with your drives.
* **Bell and Activity** — a notification center for everything Nook does on its own, and a list of every payment from the node wallet (drives, renewals, bandwidth deposits).

### Uploads you can follow
* **Progress everywhere** — every upload and download shows in the sidebar from any page; leave a drive and come back, and the progress is still there. Uploads pause (and say so) while your node is stopped, then carry on.
* **Honest progress** — the network step shows real confirmed pieces, the real pace and a rough time left.
* **Big files** — large uploads no longer load the whole file into Nook's memory (tested with 2 GB).
* **Deletable drives** — progress survives leaving the drive or reloading, and folders can be renamed.

### Sharing and messaging
* **Share with a Nook address or contact link**, and the person gets the drive in Messages with one click to add it.
* **Removing and restoring access** is reflected on the other side ("access removed" / "access restored").
* **Reinstalled contacts** are spotted, with a one-click **Share again**.
* **Invites** reach people you haven't talked to yet through a small on-chain notice on Gnosis Chain. It's signed and paid by your Bee node's own wallet (a tiny xDAI fee) — no MetaMask or other external wallet needed.

### Publishing
* **Site updates are safe** — the new version is stored on the network before your permanent address switches to it, and progress shows on the site's own row.
* A warning when a new site would take over an existing site's permanent address.
* Your ENS name is linked only once Ethereum confirms it.

### Reliability and safety
* **Blockchain connection with fallback** — if the public Gnosis endpoint is busy, Nook switches to a second one automatically; you can still set your own.
* **Another Swarm node on Nook's ports** is detected and Nook stops, instead of using that node (or its funds).
* Transactions set proper fees (fixes gift-code redeem failing with "FeeTooLow").

### Look and feel
* New app icon and Nook wordmark, onboarding that walks you through funding, a Send feedback link, logs in Settings, and sizes that match Finder.

### Upgrading from 0.6

* **Messages move to Swarm ID.** Sign in with Swarm ID (top right) — you get a new Nook address. Contacts and conversations from your old wallet-based address stay with it and aren't shown; send your contact link to the people you talk to (Contacts → Copy my contact link).
* **Drives, files, shares and your node wallet are unchanged** — they belong to your node, not your identity.

## [0.6.1](https://github.com/GasperX93/nook/releases/tag/v0.6.1) (2026-09-11)

### Messages you can trust

* **A send now survives quitting the app** ([#117](https://github.com/GasperX93/nook/issues/117)) — messages are stored in a persistent outbox *before* any network work and only leave it once they are verifiably on the network. Quit right after hitting send and the message is delivered the next time Nook runs. Bubbles tell the truth the whole way: *sending…* → sent, or *not sent — tap to retry*. Applies to chat messages, drive-share notifications (an honest "queued" badge instead of a false failure), and invitation acks.
* **Drive shares reach the person's current identity** ([#122](https://github.com/GasperX93/nook/issues/122)) — if a contact re-created their Nook identity on the same machine, share notifications silently went to their old, unread mailbox. They now route to the newest identity, and when several contacts share one device an amber "2+ identities" badge in the share dialog shows exactly who gets notified.
* **A locked inbox announces itself** ([#65](https://github.com/GasperX93/nook/issues/65), first half) — after a restart, messaging silently stopped until the wallet was reconnected, with no hint anywhere. A banner now says "To use Messages, connect your wallet" whenever an inbox exists but isn't unlocked. (Keeping the identity unlocked across restarts is planned for the upcoming identity release.)

## [0.6.0](https://github.com/GasperX93/nook/releases/tag/v0.6.0) (2026-09-11)

### Deletable drives (Beta)

* **Drives where deleting really frees space** — a new "Deletable files" drive type ([#99](https://github.com/GasperX93/nook/issues/99)): files are stamped client-side against a local slot ledger, so deleting a file returns its exact storage to the drive and new uploads reuse it. Includes exact ledger-based usage, folders, drag-and-drop folder uploads with browseable indexes, and receipt-confirmed upload progress ("N chunks confirmed by the network"). Plain and encrypted; sharing comes in a later release.
* Powered by **etherchunk 1.2.0** — including fixes for encrypted uploads just past 16 MiB being truncated on download (Cafe137/etherchunk#3) and files with many identical blocks (zero-padded videos, disk images) failing with "Bucket full" on an empty drive (Cafe137/etherchunk#4)

### Honest drive lifecycle

* **Expired drives tell the truth** ([#106](https://github.com/GasperX93/nook/issues/106)) — drives are checked against the chain: an expired drive moves into a collapsed "Expired" section as a record of what it held, uploads to it are refused with a clear message instead of a cryptic chunk error, and it can be removed for good (removal of a still-live drive is refused). Expired drives with nothing on them clean themselves up.
* **Usage bars stop crying wolf** — drives include reserve capacity, so the bar turns amber (not full-red) past the advertised size, and red is reserved for genuine fullness. File expiry labels now follow the drive's live on-chain lifetime, so extending a drive no longer leaves files falsely marked EXPIRED.
* **Downloads fail loudly, never hang** ([#105](https://github.com/GasperX93/nook/issues/105)) — stall guard with a clear retry, progress that survives navigating away and back

### Node

* Bundled Bee upgraded **2.8.1 → 2.8.2** (existing installs upgrade automatically on launch) — a security-hardening release: malformed peer data, corrupted local state, and misbehaving RPC providers can no longer crash the node (including panics during drive purchases and top-ups)
* **ENS links work again** — the default ENS resolver endpoint was a dead gateway (answered health checks but failed real queries); replaced with a working endpoint, existing installs migrate automatically

### Wallet

* **One-step top-up** — funding from other chains now swaps straight to xBZZ in a single action (gas top-up included) instead of a multi-step bridge-swap-transfer chain (multichain-widget 0.12.0)
* **Top-up widget looks native** — restyled with Nook's design system (follows light/dark, readable tooltips and icons)

### Known issues

* A message sent moments before quitting the app can be lost while still showing as sent — a persistent outbox is planned for the next release ([#117](https://github.com/GasperX93/nook/issues/117))

## [0.5.4](https://github.com/GasperX93/nook/releases/tag/v0.5.4) (2026-07-16)

### Node reliability

* **Bee supervisor** — the node now recovers on its own: restarts back off after crashes, a crash-loop guard stops endless restart cycles, wedge detection catches a node that is running but frozen, and every node request has a timeout so nothing can hang forever ([#94](https://github.com/GasperX93/nook/issues/94))

### Upload honesty

* **Two-stage upload progress** — uploads now show what is really happening: "Uploading…" (into your node) followed by "Propagating to network…" driven by the node's real sync counters. Slow propagation softens the indicator instead of failing the upload ([#92](https://github.com/GasperX93/nook/issues/92))
* **Shared content is verified before you share it** — share links are only produced once the network can actually serve the content, encrypted uploads finish with an availability confirmation, and shared drives get an hourly health check with a one-click fix when the network lost their metadata ([#93](https://github.com/GasperX93/nook/issues/93))

## [0.5.3](https://github.com/GasperX93/nook/releases/tag/v0.5.3) (2026-07-15)

### Messaging reliability

* **Conversations can no longer freeze** — the inbox reader previously stopped at the first unreadable feed index, so a single gap or unreachable payload in a sender's feed silently hid every later message, forever. The reader now skips past gaps (with a bounded lookahead) and unreachable payloads (swarm-notify#59, [#98](https://github.com/GasperX93/nook/pull/98)). Verified live on an affected conversation: all previously hidden messages delivered.

### Docs

* CLAUDE.md and README updated for the 0.5.x feature set (messaging, contacts, drive rename, honest usage, branch workflow)

## [0.5.2](https://github.com/GasperX93/nook/releases/tag/v0.5.2) (2026-07-14)

### Messaging & sharing reliability

* **Direct network push for message payloads and drive-share metadata** — quitting Nook right after sending could strand a message (or a shared drive's metadata) in the local store: it looked sent, but the recipient's inbox stalled on it forever. Send/share now completes only once the content is on the network ([#86](https://github.com/GasperX93/nook/issues/86), swarm-notify#58). Verified with the "send and quit within 2 seconds" test.

### Drives

* **Rename drives** — hover pencil next to the name (also in the ⋯ menu); names persist on the node via `PATCH /stamps`, surviving reinstalls ([#83](https://github.com/GasperX93/nook/issues/83))
* **Honest usage display** — usage bars use Bee 2.8.1's true fill ratio instead of the worst-case estimate ([#84](https://github.com/GasperX93/nook/issues/84)); tooltip explains reserved-vs-file-size overhead
* **Purchase safety net** — drive purchases auto-bump to the network's minimum storage duration ([#85](https://github.com/GasperX93/nook/issues/85))

## [0.5.1](https://github.com/GasperX93/nook/releases/tag/v0.5.1) (2026-07-08)

### Bee node

* Bundled Bee upgraded **2.8.0 → 2.8.1** (existing installs upgrade automatically on launch) — crash-safe chunk store recovery after unclean shutdowns, substantially reduced blockchain RPC traffic during postage sync, retrieval redundancy fixes
* bee-js 12.2.1 → 12.3.1

### Bug fixes

* Website publish: a failed publish no longer buys a second drive on retry — the already-paid storage is remembered and reused ([details](https://github.com/GasperX93/nook/issues/79))
* Bee log rotation: replaced the rotation library with a rotation-safe writer — fixes frozen Bee logs and the dashboard becoming unreachable ("Not Found") after days of uptime ([#80](https://github.com/GasperX93/nook/issues/80))
* Dashboard UI files are now unpacked in the app bundle, so a transient read error can never take the dashboard down mid-run

### Features

* Contacts can be renamed — pencil icon next to the name ([#78](https://github.com/GasperX93/nook/issues/78))
* Website publish: "Permanent address" is now ON by default, so published sites stay updatable

### Cleanup

* Leftover swarm-desktop fork metadata tidied ([#76](https://github.com/GasperX93/nook/issues/76))

## [0.5.0](https://github.com/GasperX93/nook/releases/tag/v0.5.0) (2026-06-22)

### Features

* **Messaging** — end-to-end encrypted direct messages between Nook users (Swarm Notify integration): contacts, message threads, and on-chain invitation pings so first-contact works even before someone has added you
* **Nook identity** — a wallet-derived "Nook address" you publish so others can reach you; used for messaging and contacts
* **Contacts** — add people by Nook address or contact link, with name autocomplete and per-contact unread badges
* **Encrypted drives & sharing** — create ACT-encrypted drives and share them with contacts; grant/revoke access per person; deliver via Messages or a contact link
* **Re-publish** — re-encrypt & re-upload a drive's files under its current key so re-granted people can open existing files after a revoke (and to push up content that hasn't reached the network)

### Reliability fixes

* Append-only mailbox feed — fixes rapid-send message loss (the old single-slot feed overwrote messages sent close together)
* Indexed feed reads now resolve the message content (fixes messages silently never arriving)
* Direct (non-deferred) upload for shared/encrypted content — fixes recipients getting "content unavailable" on shared files (chunks now reach the network's storers, not just the local node)
* Per-recipient send serialization + node-readiness gate (hold sends until the node can actually push)

### UI improvements

* Reworked share modal — names instead of raw keys, one clear "Share" action, per-person notify/revoke inline, plain-language on-chain option
* Shared-drive de-duplication (re-importing the same drive updates one entry instead of duplicating)
* Apple-style red notification badge on Contacts
* ENS resolves on Ethereum mainnet regardless of the connected wallet's chain

## [0.3.6](https://github.com/GasperX93/nook/releases/tag/v0.3.6) (2026-03-16)

### Features

* Chequebook auto-funding: automatically deposits 0.7 xBZZ for bandwidth when balance drops below 0.5 xBZZ, keeps 0.5 xBZZ wallet reserve
* Bandwidth balance shown in xBZZ tooltip (hover the info icon next to "Used for storage and bandwidth")
* Max BZZ withdraw now includes chequebook balance — auto-pulls from chequebook if wallet balance is insufficient
* xBZZ card updated: "Used for storage and bandwidth"

### UI improvements

* Wallet page content width constrained for better proportions

## [0.3.5](https://github.com/GasperX93/nook/releases/tag/v0.3.5) (2026-03-12)

### Dependency upgrades

* Electron 18 → 41 — latest Chromium, better security and performance
* bee-js 8 → 11 — updated to match Bee v2.7.0 API
* Vite 5 → 7 — faster UI builds, resolved CJS deprecation warning
* TypeScript 5.3 → 5.9 — required for bee-js v11 generics
* Electron Forge 6 → 7 — improved packaging, proper devDependency pruning
* Housekeeping: prettier 3, fs-extra 11, concurrently 9, uuid 10, lucide-react 0.577, rimraf 6, cross-env 10, file-stream-rotator 1
* Patch bumps: koa, winston, js-yaml, viem, autoprefixer, postcss, tailwindcss

### Bug fixes

* Drive search now only shows files from active drives (previously showed files from expired stamps)

### Cleanup

* Removed unused `/price` endpoint (tokenservice.ethswarm.org is down, UI never called it)
* Removed inherited screenshot plugin (never wired into Nook)
* Excluded ~40 dev-only module scopes from packaged asar (smaller install footprint)

## [0.3.4](https://github.com/GasperX93/nook/releases/tag/v0.3.4) (2026-03-11)

### Features

* Global RainbowKit ConnectButton in top bar with dropdown (copy address, disconnect)
* ENS avatar shown in wallet button
* Page titles in top bar
* ENS domain linking for published websites — link from Drive or Publish page
* Auto chain switch — prompts wallet to switch to Ethereum mainnet when needed
* "Already set" detection when content hash already matches
* Only one website can own a domain — duplicates are auto-cleared
* Website badge on drive cards to distinguish websites from regular files

### Reliability

* Friendly error messages for transaction failures (redeem, withdraw, swap)

## [0.3.3](https://github.com/GasperX93/nook/releases/tag/v0.3.3) (2026-03-10)

### Features

* True ultra-light mode — new installs start with no blockchain connection, Bee API available immediately
* Postage sync now takes ~2–3 minutes (down from ~11 minutes) thanks to clean snapshot loading
* Funding monitor auto-detects wallet balance and restarts Bee in light mode
* RPC fallback for gift code redeem, withdraw, and swap when config has no RPC endpoint
* "Exit Developer Mode" button on Developer page

## [0.3.2](https://github.com/GasperX93/nook/releases/tag/v0.3.2) (2026-03-10)

### Bug fixes

* "Create your first drive" now navigates to the Drive page (was going to Account)
* Syncing step waits for node to fully switch to light mode before showing "ready"
* "Insufficient BZZ" warning no longer flashes briefly during drive purchase
* Better error messages when creating a drive while node is still starting or syncing

### UI improvements

* Wallet page: single-column layout — Top Up widget above Redeem Gift Code
* Top Up widget is collapsible with accent-colored header and wallet icon
* Funding banner shows for existing users with empty wallets

## [0.3.1](https://github.com/GasperX93/nook/releases/tag/v0.3.1) (2026-03-06)

### Features

* Ultra-light mode startup — Bee starts without blockchain connection, API available immediately
* Backend funding monitor polls wallet balance every 15s, auto-switches to light mode when funded

### UI improvements

* Updated copy: BZZ → xBZZ across wallet page
* Removed screenshot plugin from tray menu
* Hidden broken swap UI (will be re-enabled when fixed)
* Simplified status banners

## [0.3.0](https://github.com/GasperX93/nook/releases/tag/v0.3.0) (2026-03-05)

### Features

* Onboarding wizard — full-screen setup flow for first-time users
* Embedded multichain widget and gift code redemption in onboarding
* Withdraw funds — send BZZ or xDAI to any external address
* Realistic drive capacity — effective (usable) sizes instead of theoretical maximums
* New drive presets: 110 MB, 680 MB, 2.6 GB, 7.7 GB
* "Full" badge when a drive can no longer accept uploads
* Download progress percentage for large files
* Extend drive error messages and immediate TTL update
* GitHub and feedback links in Settings > About

## [0.2.0](https://github.com/GasperX93/nook/releases/tag/v0.2.0) (2026-03-03)

### Features

* Navigation & layout overhaul — sidebar with icon labels, Apps section
* Website Publisher moved to dedicated app under Apps
* Drive is now the home for all file and folder uploads
* Folder tree with nesting indicator
* Website Publisher: live upload progress, feed toggle with permanent address, mutable stamps
* Wallet page separated from Account

## [0.1.1](https://github.com/GasperX93/nook/releases/tag/v0.1.1) (2026-03-03)

### Bug Fixes

* Redeem gift code: re-fetch xDAI balance after BZZ transfer to avoid "insufficient funds" error
* Redeem gift code: empty or already-redeemed codes now show a clear error message
* Redeem gift code: UI showed "500 Internal Server Error" instead of the actual error message
* Wallet balance now refreshes immediately after a successful redeem

## [0.1.0](https://github.com/GasperX93/nook/releases/tag/v0.1.0) (2026-03-01)

### Features

* Initial public release
* Publish files, folders, and static websites to Swarm
* Drive — organise uploads in folders and subfolders
* Feeds — permanent feed address that updates on new publish
* Wallet — xDAI and BZZ balance, swap, redeem gift codes, multichain top-up
* My Storage — manage drives, TTL bars, extend before expiry
* Settings — RPC endpoint, network stats, developer mode
* Auto-download and manage Bee node binary
