# dsh-remote-vs · VSCode-style remote development for DSH

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[中文](./README.md) | English

SSH host management inside the DSH Host process + helper push pipeline + a **VS Code-style remote
workbench** (explorer / search / source control / commit graph with its commit-details pane / multi-tab editor / floating editor /
side-by-side diff / multiple terminals / port forwarding). Hosts live in DSH Settings ("Remote hosts");native right-Sidebar "Remote Workspace"
page. **The sidebar's editor is the DEFAULT
seat**: opening a file switches the whole column to it (one view at a time, no tree/editor split) and closing
the last file returns to the directory. The conversation view slot is registered too, but as the OPTIONAL
full-width seat — the editor's own expand/dock button moves the same buffer between the two. Since P2, native
tools inside remote workspaces transparently run remotely (see below).

```text
┌─ Local DSH Host ─────────────────────────┐
│  Plugin host half   │  Client half       │
│  hosts/keys/push/   │  settings + native │
│  routing            │  entry takeover    │
│  /api/dsh-remote/*  │  explorer page     │
└─────────────────────┴────────────────────┘
       │ ssh2 (files/proc/terminal) + helper RPC (remote fs)
       ▼
┌─ Remote Linux ─────────────────────────────┐
│  ~/.dsh-helpers/<ver>/<arch>/dsh-ssh-helper│
│  user-chosen remote working directory      │
└────────────────────────────────────────────┘
```

## Install

```sh
dsh plugin --profile web add dsh-remote-vs
```

(From npm, recommended; installing straight from the repository also works:
`dsh plugin --profile web add github:xiray-xia/dsh-remote-vs`.)

**Requires DSH `0.2.3-alpha.4` or newer and below `0.3.0`** (`engines.dsh` enforces the range;
**adapted to and typechecked against `0.2.3-alpha.4`**). Note that the alpha.4 Host itself requires
**Node `^24.22.3 || >=26.13.1`** — upgrade Node before DSH when Node is older. On Host `0.2.3-alpha.3` use plugin `0.33.0`; on `0.2.2-rc.5`
use plugin `0.30.0`; on `0.2.2-rc.4` use plugin `0.23.0`; `0.2.2-rc.2` / `0.2.2-rc.3` use plugin `0.22.0`; on `0.2.2-alpha.3` / `0.2.2-rc.1` use `0.20.1`; the
`0.2.2-alpha.2` generation needs `0.17.0`. `--profile web` selects which profile to install, so it has to go into the profile your Web GUI runs from (`web` is
the common name; use your own profile's name). Desktop uses the reserved `desktop`
profile instead — see [Desktop](#desktop-dsh-desktop) below.

> **Upgrading from `0.33.0` (DSH `0.2.3-alpha.3`) to this release**: this version requires Host
> **`0.2.3-alpha.4`** — run `npm i -g @deepseek-ai/dsh@0.2.3-alpha.4` first and **restart `dsh web`**;
> on an alpha.3 Host `engines.dsh` disables this plugin. **No helper re-push needed** (alpha.4's
> `dsh-ssh` / `dsh-fs-ssh` are byte-identical to alpha.3 and the wire protocol is still 3). Also, from
> this release on, `bash` in local and remote workspaces is sandboxed under workspace-write/read-only:
> a host without an available sandbox runner (bubblewrap or kernel Landlock on Linux) **refuses the
> command** instead of running it unconstrained. Danger-full-access behaves as before.
>
> **Upgrading from `0.30.0` (DSH `0.2.2-rc.5`) to this release**: the alpha.3 helper moves from
> **G2 to G3** (adds `fs.writeBytes`, up to 8 MiB per call) while the **wire protocol stays 3**.
> So:
> - an existing host's old helper shares the plugin's protocol and is **not re-pushed
>   automatically** (the upgrade self-heal only recognises a protocol difference);
> - press **Deploy** once per host under Settings → Remote Hosts (or create a remote workspace,
>   whose wizard pushes automatically) to move to G3; each host pays one ~47 MB upload, and the
>   old version directory is kept remotely for rollback;
> - not pushing still works: browsing/editing/terminal and text + patch/delete/move are
>   unaffected, and only capabilities backed by `fs.writeBytes` (e.g. the experimental IM
>   plugin staging a file attachment as bytes into a remote workspace) fail.
>
> **Upgrading from `0.22.0` (or older)**: the remote helper's wire protocol moves from **2 to 3** (`0.23.0` through `0.30.0` re-push nothing; `0.31.0` moves to G3, see above).
> Existing host records are recognised as an older generation and the new helper is pushed
> automatically on the first connection (this needs the old build to still be in the local
> helper cache; if that cache was cleared, press **Push** once in Settings). Each host pays
> one ~47 MB upload on that first contact. The old helper directory is kept, so rolling back
> is just pushing the old version again.


### Desktop (DSH Desktop)

The Desktop app is an Electron shell around the complete dsh Web application, but it runs
in its own reserved profile, `desktop`, managed by the app itself: it does **not** share
`node_modules`, lockfiles, or plugin activation with the `web` profile of `dsh web`, so the
plugin has to be installed once for Desktop too. Sessions, settings, credentials and the
`dsh-remote.json` host configuration under `$DSH_HOME` are shared, so the host list needs
no re-setup.

Install either way:

1. **Desktop's Plugins page**: launch Desktop once → enter `dsh-remote-vs` (a pinned
   version works too) on the Plugins page → install → **fully quit** Desktop (tray Quit /
   application menu exit; the window close button only hides it) and reopen it.
2. **Desktop's bundled dsh command**: application menu → **Manage dsh Command… →
   Install**, fully quit Desktop, run `dsh plugin --profile desktop add dsh-remote-vs`,
   then reopen Desktop.

`desktop` is reserved for the Electron application: an **npm-installed `dsh` cannot manage
it** (it answers `profile "desktop" is managed exclusively by the Electron application`),
so one of the two routes above is required. The Desktop release version equals the DSH
runtime it bundles, and it must satisfy `engines.dsh` (`>=0.2.3-alpha.4`; check About);
older releases make the Plugins page refuse the install. Desktop opens no visible Web
port, but the plugin's HTTP routes and terminal socket are forwarded through Desktop's
Host (the terminal resolves its address from `__DSH_TRANSPORT__.streamBaseUrl`), so no
extra configuration is needed.

> The package carries the prebuilt helper (`vendor/dsh-remote-helpers/`, ~47 MB), so the
> first install is a large download — it is the **only** channel that delivers a helper
> (the official releases ship no helper executable), and dropping it would leave new hosts
> undeployable.

## Capabilities

### Remote workbench (VS Code-style UI)

| Capability | Notes |
| --- | --- |
| Explorer | Lazy tree + one click expands/collapses a directory + hidden-files toggle; **new: a 150 ms hover prefetches** that folder's listing (the expand paints from cache and revalidates in the background; if the prefetch is still in flight, the click waits for it and shows the loading line like a cold directory). On the Host every browse request shares **one long-lived SFTP session**, cutting a listing from two round trips to one (**the first one after a cold start or after the 2 idle minutes still pays the channel open**); context menu: new / rename / delete / copy / move / paste / find in folder / insert `@` reference / **download to local** (files stream to this machine; a directory **or a multi-selection** is archived on the remote host as one `.tar.gz` and streamed, so nothing is buffered in Host memory; a native **Save as** dialog picks the destination when the browser supports it, otherwise the browser's download folder; a bottom-right **download panel** shows live progress, allows cancel, and reports completion/failure; the search-hit menu offers it too; a download ends in one of three honest states — **saved / handed to the browser / failed** — and a hand-off never reads as "done", nor does a Host failure get saved as a file; the tree's empty area has its own context menu (new / upload / paste) and uploads, pastes and drops are **serialized** (a second transfer is refused with an explanation); the tree is keyboard-operable (`↑↓` move, `←→` collapse/expand, `Enter` open, `Shift+F10` menu) and dialogs trap focus and close on `Esc`); git status colours and folder roll-up marks; **type-coloured file and folder icons** (one themed artwork set matched by extension, file name and folder name; an expanded folder switches to its open variant; the coloured type icons now serve the directory tree, the SCM panel, the commit-details pane and the session-changes panel, while search and the other lists keep the neutral glyph); **drag-hover expand**: while dragging a row or dropping OS files, resting the pointer on a collapsed directory for ~650 ms opens it (spring-loaded folder, so the drop lands inside the folder you just revealed; cancelling the drag leaves nothing half-open); **multi-select delete** runs as one remote `rm` batch (per-item progress and cancel, no per-file SFTP round trips for a large tree), re-lists only the deleted entries' parents and refreshes git status in the background; **very large directories render only the rows near the viewport** while keeping the full scroll range; a directory's context menu can **open it in a terminal** |
| Transfer speed | Uploads/downloads use a **256 KiB × 32 in-flight window** over SSH (pipelined SFTP): single-file downloads and drag-and-drop uploads run ~8× faster than one stream, and the helper push (47 MB) uses parallel `fastPut` too; large uploads are no longer killed by a 60 s deadline (progress watchdog instead). A **download above 4 MiB gets a second dedicated SFTP channel** (one SSH channel caps its window at 2 MiB, so each extra channel adds a window): an interleaved same-process A/B measured **about 1.1–1.4×** (medians of 1.08–1.43× across samples, link-dependent; raw read probes 1.6–1.8× — the product opens two channels, not four); small files keep one channel and one less channel slot, and uploads stay single-channel (the remote write path is the bound, extra channels gain nothing) |
| Search | Two modes: **file names** (remote `find`) and **contents** (remote `grep`). The scope can be typed or picked from the remote tree by double-clicking the field (file-name mode has one too); content mode adds an opt-in "respect `.gitignore`" checkbox, an **Exclude** line (comma-separated globs, fillable by picking a folder) and `Aa` (case) / `ab_` (whole word) / `.*` (regex); results are grouped per file with match highlights, and clicking a hit jumps to that line; **content mode can be aborted** (changing or clearing the query kills the running remote `grep`; an older Host without the streaming route degrades to a one-shot, non-cancellable query), success with stderr warnings is reported above the results, and a **directory** hit in name mode is revealed in the tree instead of being opened as a file |
| Connection status and offline read-only | The top bar and the editor info bar show the current workspace's SSH link state (**connection OK / connection issue / ready, connects on demand**); **hovering the connection status** also shows **the egress THIS connection actually took** (`Egress: direct to host:port` / `Egress: via HTTP proxy host:port` / `Egress: via jump host <alias>`; with nothing connected it degrades to `Egress (configured): …`, plus the reason when the configuration cannot be used) — **runtime evidence**, not the "saved decision" the settings page shows: the saved decision says which route the NEXT dial takes and never rewrites a connection that is already up, so the chip wins when the two disagree. A drop is no longer silent — open editor tabs keep their cached content and turn **read-only** (saves are blocked with an explanation), the tree keeps showing cached directories while background refreshes stay quiet, and uncached directories say they are offline. When the link recovers, directories, git status, **unmodified file tabs and read-only diff tabs** refresh automatically (tabs with unsaved edits are left alone and the user is told). An errored link is retried at most three times, 30 s apart, then the chip is a manual retry control. While the link is down, "Undo this change" and the diff's hunk actions are blocked too; **a single operation's deadline is NOT treated as a broken link** — the chip stays ok and only that operation fails, with the real reason; when the link is down and the workspace has no cache, the SCM panel says it cannot read instead of sitting on "loading". **No cross-reload persistent cache** (remote source never lands on disk) — a deliberate privacy trade-off |
| Source control | **Repository-folder picker** (for workspaces whose git repository lives in a sub-folder: browse the remote tree, one-click jump to any repository discovered inside the workspace, type a relative or absolute path, and see which repository each folder resolves to); changes / staged / untracked / ignored buckets; **untracked directory rows expand on click**; per-file AND **per-hunk** stage / unstage / discard (behind a confirm) / commit; branches, remotes and stash panes; sync (fetch/pull/push), with **push refspec support** (Gerrit style `HEAD:refs/for/<branch>`; empty = plain `git push`, a non-empty value is remembered); fetch/pull/push/sync get a **live output panel** (server-sent events showing git/remote output, a running clock, **cancel** that kills the remote process group, and the full log for copying afterwards; an older Host without the streaming route falls back to the one-shot result); a non-repository workspace can **initialize a repository**, a branch can be **renamed**, and a remote URL can be **edited** (each behind a confirm/validation) |
| Session change review | The **collapsible** panel above the composer: what THIS SESSION changed, with a one-click switch to **this turn** (the most recent completed turn; the default stays the session total) — one row per file, file-type icon, `+a −b` on the right; clicking a file opens it in the remote editor with **line shading plus character-level inline diff**, `n/N ↑↓` jumps between change points; hovering a changed line puts a `⋯` menu at the row end with **Undo this change** (remote `git apply -R`, failures classified) and **Keep this change** (per block, local only, independent of the file-level ✓); a row's right-click opens a **read-only side-by-side diff** of the ledger baseline, and open tabs are marked "positions stale" when the panel's poll sees their row move. See "Session change review" below; the header can **show only unreviewed files** and **jump to the next unreviewed one** (wraps, never marks a file reviewed) |
| Side-by-side diff | Panes stay **exactly equal** + per-hunk buttons in the middle gutter + a **top horizontal scrollbar** (a very long line can no longer break the symmetry) + pinned line numbers, **rendering only the rows inside the viewport** (a 3000-line file goes from 9000 row containers to ~174, with exactly the same scroll range as a full render); switch between "before / after", and the after side is editable and savable (the save writes the working-tree file back; a diff above 8MiB is read-only, so a truncated prefix can never be written over the real file) |
| Commit graph | SVG branch/merge graph; selecting a commit opens the **resizable / expandable commit-details pane** below it with three views: **Commit details** (subject, author, time, full hash + copy, parents, refs, message body, checkout), **Contents** (changed files grouped by directory, collapsible and path-filterable; click for the diff, right-click or the row button to open in the editor), **Diff** (only the first ~1500 rows start expanded, later files start folded; both line numbers, `+/−` counts, line wrapping, previous/next-file navigation, and copy of one file's patch or the whole patch). Merge commits are shown against their **first parent** (git lists no files for a merge otherwise) |
| AI review | A single-file diff OR a **whole commit** can be handed to the conversation with one click — the request is **appended to the composer draft only** (nothing is sent automatically, and you can edit it first): a diff up to 32 KiB is inlined verbatim; a larger one (or one silently truncated at the 2 MB cap) becomes a summary request — file/commit facts + hunk headers + "fetch it yourself with `git show`" (a 2 MB diff is hundreds of thousands of tokens, so inlining it is pointless); an untracked or binary file is passed by path and the model reads it. Entries: the side-by-side diff toolbar and the commit pane's Diff toolbar; the button is disabled with the reason when the current session is not bound to this remote workspace, or the host exposes no conversation input channel |
| Multi-tab editor | Open/save/reload, dirty marks, several files at once; **saves are atomic** (side file + rename, writing through symlinks and keeping the mode bits); **a save is checked against the remote baseline** — when the file was written by someone else (an agent through the transparent route, a terminal, another editor) since it was opened, the save is refused and offers "overwrite / load remote version / show difference" instead of overwriting silently; image preview, **document previews** (Markdown/HTML, SVG, CSV/TSV tables, PDF, Office converted to PDF by the host officeKit (remote LibreOffice fallback), audio/video; text sources offer source/preview switching); closing a tab, reloading and switching workspace all **ask first** when there are unsaved edits (a workspace switch clears every tab, so it asks); `Ctrl+S` works globally, even when the editor is not focused; **a page reload reopens the file tabs you had** (per workspace, at most 12; paths only, never contents; tabs that no longer open are skipped and counted; caret and scroll position are not restored); **Ctrl+G goes to a line** and **Ctrl+D selects the next occurrence of the selection**; **inline blame** (off by default; enable it with the `B` toggle in the info bar — author + age; click the gutter cell to open that commit's details) and the file's **commit history** (`git log --follow`; click a row for that version's diff); **symbol outline** (`Ctrl+Shift+O`, language/indentation-based list of classes, functions and fields, click to jump) |
| Floating editor | Three entries: "Open in floating editor" in the file-tree / search-hit / source-control context menus, plus **double-clicking the "remote editor" tab** to float the editor as it stands (same tabs, previews, diff, find and change marks — not a second, thinner editor). Drag the title bar to move, drag any of the eight edges/corners to resize, maximize/restore (or double-click the title bar); **minimize to a draggable 52px 3D ball** (glass sphere with three orbital rings that spin on hover, two "peek" pulses on minimize and a breathing halo while idle; dirty dot on it, click or press Enter to restore, drag to park it anywhere); `Ctrl+wheel` zooms the editor text. Position, size, font size and the ball's spot survive a page refresh |
| Syntax highlighting | VS Code **Dark+ / Light+** palettes; covers java/aidl/smali, c/c++, go, rust, js/ts, json, py, yaml, xml, html/css, md, sh, properties/rc/toml, diff …; a **fallback colorer** takes over when no grammar matches, so a file is never left monochrome. Honest caveat: kotlin / gradle / smali are coloured by the Java grammar (no dedicated package), which gets keywords, strings and comments right but does not split their own syntax |
| Find | In-editor `Ctrl+F` (`Aa` / `ab_` / `.*`, `3/17` count, ↑↓, `F3`/`Shift+F3`, `Esc`); **selected text is carried into the box by `Ctrl+F`**; the widget is pinned to the top-right and does not scroll away; the `n/N` count refreshes on `F3`, clicks and caret moves |
| File tab menu | Right-click an editor file tab: copy the relative or absolute path, **reveal the file in the tree** (expands the parent and scrolls the file row to the centre, selected and focused — no manual scrolling), or **open a terminal there** |
| Terminal font size | **A− / A+** beside the terminal title (9–28 px, shared across tabs, remembered across reloads); wrapping follows the new size |
| Quick open | `Ctrl+P` (`⌘+P` on macOS) jumps to a file by name instead of expanding directories one level at a time: the remote file index is fetched once (`rg --files` when available, `find` otherwise; **both caps are enforced on the remote side**, and a truncated listing says so — "index truncated, only the first N files are searchable" — instead of pretending to be complete), filtered locally by a subsequence scorer (consecutive matches, the file-name segment and word boundaries carry weight; ties break on path order so the list never reshuffles). The first screen is your recently opened files. The index lives **in memory only**, stores paths and never contents, and is rebuilt after a save/upload/delete/rename/create; writes made by a terminal or an agent bypass that and come back on a page reload. The shortcut only takes over while the remote workbench is visible — a local chat page keeps the browser's own `Ctrl+P` |
| Jump | Clicking a search hit opens the file at that line, centres it and **lights the landing line** (fades after ~2.6s); repeat jumps in the same file work |
| Terminals | Tabbed multi-terminal (`+` to create, `✕`/middle-click to close behind a confirm), across hosts; session ids are persisted so a page refresh reattaches to the running shells, and a session is kept for **10 minutes after its last socket goes away** (enough for a refresh or a browser-tab switch) before the remote shell is closed; **a socket drop (as opposed to a shell exit) keeps the session and offers a one-click reattach** (the same session id reattaches, and the Host still reclaims it after the 10-minute TTL above), and only a real exit clears it; a reattach **replays the recent output**, so switching sessions no longer leaves a blank terminal |
| Workspaces | Binding list + routing-mode dropdown + the dual-mode (local / remote) new-workspace wizard; **unbinding asks first** (sessions and history stay readable, new remote calls are refused) |
| Workbench (session domain) | One rail page with three blocks, **independent of any remote host**: it reads the current session's agent family and DSH background jobs, so it works for a remote session too (this page binds no workspace and never opens SSH). **① Agent board**: the family network graph — each node shows context usage, the composition bar (system / tools / user / inject / skill / assistant / tool result), step count and elapsed time; click a node to open that session. **② Event inspection**: the cross-agent message stream (message / report / delegation, plus search) with an inspector showing the participants, outcome, body and structured result; a body over 800 chars ships as an excerpt, and opening it reads the full text on demand (48 000-char cap, truncation stated plainly). **③ Background jobs**: the commands and timeout tasks an agent started in the background — expand for the output tail (a running job refreshes every 2 s), copy the id, or terminate it (when the host answers `already-finished` the page says "already finished" instead of "terminated"). All three blocks **share one poll** (3 s; paused while the page is off screen or the tab is in the background), and no cost figure is shown (this plugin ships no price book). |
| View preferences | The two controls at the bottom of Settings → Remote hosts: **open the remote workspace for a new remote session** (off by default; only remote-workspace sessions trigger it, local sessions never do, it is decided once per session per page load, and a panel you close stays closed) and the **remote workspace width share** (45% by default, 20%–70%): when the plugin opens its “Remote Workspace” right-panel page, the column takes that share of the window width, and changing the share applies immediately while the panel is open. Both live host-side (`$DSH_HOME/dsh-remote-view.json`) so every window of the profile agrees |
| Port forwarding | A sidebar **"Ports"** page: lists the remote host's listening TCP ports (`ss`, falling back to `netstat`) and forwards any of them to a local port in one click, with the local URL for copying/opening. Manual rules ("remote address:port → local port, which may be auto-assigned") are supported too. **The local listener binds `127.0.0.1` only** (`ssh -L` semantics — never exposed to the LAN); **each host gets its own dedicated SSH connection for forwarding** (separate from the shared browse/exec one and the PTY one, so forward traffic never queues ahead of `git status`/SFTP channels), with an automatic **fallback to the shared connection** when the server refuses an extra one (the row then says "Shared"), evicted with the connection after 30 idle minutes; each rule has its own channel budget, rides the dedicated forward connection, and never consumes the shared connection's exec 4 + network 2 + git 3 budget. An SSH drop or the idle eviction does not kill the listener: the next local connection simply re-dials. Rules live in the browser (restored after a reload) and every one can be stopped; disabling the plugin, deleting the host, or unloading it releases the local ports. When the remote has neither `ss` nor `netstat`, or the probe times out or is interrupted, the panel says "cannot enumerate" instead of showing an empty list |

### Hosts and transport

| Capability | Notes |
| --- | --- |
| Host management | CRUD + connectivity test; key / password auth; config in `$DSH_HOME/dsh-remote.json` (0600), independent from `dsh-ssh.json` |
| Network egress | Every host picks **follow default / direct / proxy (HTTP CONNECT or SOCKS5) / jump host**. The host form's 「network egress」 block is **collapsed by default**: the collapsed row carries a read-only chip that already spells the route out (`direct` / `follow default (direct)` / `follow default (via HTTP proxy 192.0.2.10:3128)` / `via SOCKS5 proxy …` / `via jump host <alias>`), and only expanding it reveals the fields (four mode radios, type/host/port, username/password, jump-host dropdown); the toggle is a real `<button>` with `aria-expanded`, so Enter/Space work. Each host row carries the same chip (a `follow default` row resolves to the route it actually takes; with no known default it says just "follow default" instead of assuming direct); a setting that cannot work turns it **error-coloured** with the reason in `title` (jump host deleted, jump host pointing at itself, invalid endpoint). **Two levels**: Settings → Remote hosts also has a collapsible **default network egress** card (profile-wide, direct by default) — what `follow default` hosts use, overridable per host; that card's chip shows the **stored** value only, so an unsaved edit does not appear there. Proxy passwords are **never echoed**: editing an existing host shows an empty password box with "stored — leave empty to keep", and an empty box keeps the stored secret **for the same endpoint** (a changed `kind`/host/port/username drops it — re-enter it; the `password` field is not sent) |
| Key bootstrap | One click generates a dedicated keypair on password hosts and deploys `authorized_keys`, key auth from then on |
| Push pipeline | Remote arch/OS probe → version compare → skip-if-same / else push; the executable channel pushes a self-built helper. A failed deploy no longer retries on every remote file operation: it backs off from **5 seconds up to 5 minutes**, and the Settings "Push" button forces an immediate retry; **an automatic push (first contact or upgrade self-heal) raises a bottom-right toast on success** (`alias: pushed remote helper <version>`), while a manual push stays quiet (Settings already shows its state) |
| Remote files | SFTP browse / read / write / create / delete / rename. Boundaries hardened: 0-byte files no longer deadlock, and every SFTP operation times out at 60s and releases its channel; **a single directory listing is capped at 20000 entries** (the first 20000 after sorting — directories first, then names — announced in the host log; the protocol carries no "truncated" field, so the UI has no marker); **a save goes through a side file and a rename** (server-side `posix-rename` when available, otherwise backup-rename-rollback), **writes through symlinks** (the link itself survives) and keeps the mode bits **on a best-effort basis**; SCM status parsing unquotes git's C-quoted paths (any name with whitespace is quoted) |
| Compress, extract and cross-host send | The explorer context menu archives a file or multi-selection on the remote host as one `.tar.gz` beside the selection (an existing name is never overwritten — the archive takes a free name instead), extracts a `.tar.gz` into a sibling directory (escaping members are refused; an existing target directory is confirmed first), and sends the selection to another bound host (basenames kept, destination collisions confirmed once) |
| Remote terminal | ssh2 PTY + WebSocket, xterm rendering (copy-paste/theme-follow/reconnect-on-refresh; **the selection highlight is a visible blue in the light theme** — `#add6ff` light / `#264f78` dark, plus unfocused variants — no more white-on-white); `Shift+Insert` / `Ctrl+Shift+V` **paste exactly once** (xterm calls the key hook for keyup too, so the gesture used to run twice); **a reattach only takes over, it does not resize** (a page reload no longer shrinks a running shell to 80×24), and no resize frame is sent when rows/columns did not change; an output backlog applies real backpressure to the far end, and output within a short window is **coalesced into one frame** (flushed immediately past 64 KiB, and always before the exit frame) **Ctrl+click a path** reveals its folder in the directory tree (absolute / `~/` / relative tokens containing `/`, validated by stat in cwd → workspace-root → home order); a **"snippets" panel** next to the title stores name+command pairs, a click pastes into the command line **without Enter**, `Ctrl+B` adds one, and rows can be edited, deleted and dragged (Alt+Up/Down too), persisted in localStorage; echo after idle is flushed immediately, the client output path does not wait on xterm render callbacks, a closing socket releases its unsettled backpressure bytes, and the marks are 2 MiB / 512 KiB. so a busy command (`cat` of a large log, `dmesg`) costs far fewer frames and JSON parses; the terminal dials **its own SSH connection** per host (+1 connection, shared one as fallback) so bulk SFTP/git traffic no longer queues ahead of terminal I/O; **frames are capped at 1 MiB**, and pastes past 64 Ki characters are chunked on code points by the client instead of dropping the connection |
| Concurrent channels | The shared connection counts by purpose: **4** exec channels + **2** network-verb channels (fetch/pull/push) + **3** git-command channels (status/diff/log, the ledger's scans, and local writes such as commit/stage) = **9 counted**; one session is deliberately left free for the transient capability probe / group kill, so the total stays inside the measured `MaxSessions` (10) — a **bounded design, not spare headroom** (that one slot moved from exec to git: several workspaces/repositories scanning at once is more common than concurrent exec, at the cost of exec dropping from five to four — the fifth concurrent exec queues instead of being refused); a surplus operation queues for up to **30 seconds** (instead of being refused hard by sshd, which looks like a broken host) and then fails with `remote host <alias> is busy`. File transfer, terminals and port forwards ride their own connections and never take any of those 9; monitor sampling rides a dedicated connection too, and when the server refuses it the sample falls back onto the shared exec budget (and queues like any other exec); **agent subprocesses (every bash process including background jobs) and streaming archive downloads get their own connection (8 long-lived channels + 2 spare MaxSessions slots): while they fit those eight they take none of the 9, a refused dedicated connection falls back to the shared exec budget, and when all eight are busy a new command does not queue — it borrows one shared exec slot immediately (at most two per host, keeping two shared slots for short commands, so a foreground command is never blocked by eight background jobs; it queues on the dedicated budget once the borrow cap or the shared four are reached); cancel commands are never budgeted — if the dedicated link cannot open the control channel, the kill retries on the shared connection's reserved channel** |
| Monitor | A sidebar **"Monitor"** page samples one host or every host **only while the panel and the page are visible**, at the configured refresh interval (5 s by default; **2/5/10/30 s** in its settings — 2 s is the high-frequency floor and still samples only while the panel is visible): CPU, memory, swap, disk, load, network rate and since-boot traffic, temperature, uptime, TCP/UDP socket counts and the distribution/hostname, with process/thread counts in the tooltip, with up to 150 history points (5 minutes at the 2 s cadence, 12.5 minutes at 5 s) plus manual refresh and pause. The scope is "current host / a named host / all hosts" and survives a reload. The **first sample reports CPU% and the network rate as unknown** (both are deltas and need a second sample), and a non-Linux host shows unknown instead of 0. The Host caches one sample per alias for 1 second and joins concurrent requests, so one sample rides a **dedicated monitor SSH connection** — **+1 persistent connection per monitored host** (recycled after 30 idle minutes); a server that refuses its dedicated connection falls back silently to the shared one, says so on the monitor lane, and from then on the sample queues on the **shared exec budget** like any other command (it can answer `host is busy`). On its own connection it spends one channel of its own — never a shared exec slot and never the port-forward budget. Samples live in memory only — nothing is written to disk. The all-hosts list **puts problem rows first** (error before unknown; healthy and still-loading rows share a rank, and within a rank your configured order is kept — no reordering on a live percentage), and a failing row shows "last healthy N ago", which covers **this panel session only** and is not an uptime figure. A **process section** (single host, collapsed by default, sampled only while expanded) shows a `ps` snapshot sorted by CPU/memory/PID, filterable by command/user/PID, with a confirmed **End** action per row; a PID must come from the latest snapshot, and a host without a usable `ps` says it cannot enumerate. An **SSH connections section** (collapsed by default, sampled only while expanded) shows, per host, the six connection kinds (shared / terminals / port forwards / file transfer / monitoring / agent shells) as "open or closed · N channels", with the route the shared connection **actually took** on that line (direct / HTTP or SOCKS5 proxy / jump host, the same wording the connection chip uses); below it one line per channel budget, **each with its own queue**: `Shared channels 3/4 · 0 queued`, then — when the Host reports them — `File-transfer channels 1/6 · 0 queued`, `Network-verb channels 2/2 · 1 queued` (git fetch/pull/push) and `Git-command channels 2/3 · 1 queued` (git status/diff/log, the session ledger's own scans, and local writes such as commit/stage), plus `Monitor channels 1/2 · 0 queued` and `Agent-shell channels 1/8 · 0 queued`. At most six lines, and a line appears only while that budget has something running or waiting. The **helper** (the p2 transport) keeps its own SSH connection too: when the Host reports it, one more lane follows the pool kinds — `Helper` with `open · 1 ch · 3 calls in flight` — and that last part is the number of RPC calls in flight, **not a queue**, so it never adds to the queue badge, the summary's queued count or the ordering. A Host that cannot report the helper omits the lane entirely rather than claiming "closed". **The host this workspace is bound to always leads**, then a host with work queued (which shows its queue count); the rest keep a stable alias order. Numbers are tabular so a refresh does not make the text jump. When a host refused its own SFTP connection and file operations fall back to the shared one, the file-transfer lane says so under it (`sftpFallback`, not an error state); a monitor sample that fell back says so on the monitor lane (`monitorFallback`); agent shells that fell back say so on the agent-shell lane (`procFallback`). The data is a local read of the pool the Host already holds in memory (no remote command rides it); a Host that does not know the route leaves the header plus one muted line. |
| Timeouts and process cleanup | Ordinary git commands default to 300 s (configurable); the **network verbs (fetch/pull/push/sync) default to 20 minutes with a 30-minute ceiling**. exec runs in its own session (`setsid --wait`); on timeout OR cancel it sends TERM and **escalates to KILL after 3 seconds**, reaping the child processes with it; a host without `setsid --wait` is detected by a one-shot probe and falls back to the old behaviour, with a host-log line saying the timed-out remote command may still be running; **directory / multi-selection archive downloads carry a 600 s server-side budget** (remote `timeout -k 3 600`; a host without GNU `timeout` falls back to the unbudgeted old behaviour) and fail with the real reason when it expires |
| Git graph | Remote repo status + branches + SVG commit graph + commit details/contents/diff pane (exec + frontend parsing, zero Host additions) |
| Import | One-click import from `~/.ssh/config` and from an existing `dsh-ssh.json` (read once, no coupling); `Host a b` multi-pattern entries are expanded one by one, `Include` is reported as not expanded instead of being silently dropped, and every skipped host names an actionable reason (no User / no IdentityFile / invalid port …) |
| Environment check | An "environment check" per host: one remote command probes OS/kernel, glibc, `git`, `ripgrep`, `tar`, `setsid --wait`, `$HOME` free space, CPU/memory, the deployed helper version and sshd's `MaxSessions`, shown as a three-state table (**available / missing / unknown**). "Could not determine" is reported as **unknown**, never as "missing" (insufficient permission, unparseable output and a dropped link are all unknown); every row keeps the remote's own words, stderr is merged rather than discarded, and the whole report copies in one click |

### Network egress (proxy / jump host)

For hosts the machine can reach, but only through one more hop out of this network. Four points:

- **Two levels**: one profile-wide **default network egress** (Settings → Remote hosts → Default network egress,
  `direct` by default), plus a per-host `follow default / direct / proxy / jump host`. A host without the field
  reads as `follow default`, and the default's own default is direct ⇒ **an upgrade changes nothing**;
  `follow default` stores "no opinion", it does not copy the value of the moment.
- **Proxy** supports `HTTP CONNECT` and `SOCKS5`, both with optional username/password (Basic /
  SOCKS5 user-pass sub-negotiation).
- A **jump host** rides another stored host's SSH connection (one `direct-tcpip` hop), and the jump host dials
  through **its own** egress (direct / proxy / follow default). **Multi-hop is refused at parse time**
  (`ProxyJump a,b` is skipped with the reason), and a host that others already jump through cannot be turned into
  a jump host itself (that would make every dependent a two-hop chain). What the row names are the two runtime
  problems — a **chain** (the jump host is itself a jump host) and a **dangling** one (the jump host was deleted) —
  instead of surfacing as "connection failed" at dial time.
- Failures stay layered: `proxy layer` (unreachable / auth required / tunnel refused / wrong protocol) and
  `target layer` (jump host unusable, endpoint invalid) each get an actionable sentence.
- It only affects the plugin's own SSH dials (exec / SFTP / terminal / port forwarding share the same resolution);
  system environment variables and DSH's own `HTTP_PROXY` are untouched.

Importing `~/.ssh/config` maps `ProxyJump` / `ProxyCommand` too: a single-hop `ProxyJump bastion` **whose jump
host is imported from the same config** (being visible in that import is enough — **file order does not matter**,
so `Host target` before `Host bastion` still imports both) becomes a jump host; `ProxyCommand nc -X connect -x
host:port` → HTTP proxy, `nc -x host:port` → SOCKS5, `ssh -W %h:%p bastion` → jump host. Multi-hop, a third-party
program (`corkscrew`, …) or a jump host that was not imported is **skipped with a reason**, instead of quietly
dropping the proxy and leaving a host that can never connect.

#### How to confirm the jump host is really used

**Start with the connection chip's tooltip**: it states **the egress THIS connection actually took**
(`Egress: via jump host <alias>` and friends), not what the settings store. The two can disagree — switching a
host from direct to a jump host leaves an already-open connection serving on the old route until that edit drops
it (see above). For an independent check, look at three machines:

1. **Target host**: `ss -tn state established '( sport = :<port> )'` — the peer should be **the jump host's
   public IP**, not your own.
2. **Jump host**: `ss -tnp | grep <port>` — the `sshd` process should have an outbound connection to the
   target's `host:port`.
3. **Your machine**: no direct connection to the target port (empty output is what you want):
   `ss -tn state established '( dport = :<port> )'` on Linux, `Get-NetTCPConnection -RemotePort <port>` on
   Windows, `netstat -an | grep <port>` on macOS.

### Agent capabilities

| Capability | Notes |
| --- | --- |
| Agent tools | `remote_hosts` / `remote_exec` / `remote_read` / `remote_write` / `remote_ls` |
| **P2 transparent remote execution** | Native `read/write/edit/bash/glob/grep/jobs` inside remote workspaces run directly on the far end |
| **P2 remote apply_patch** | The Remote preset enables `apply_patch` (`applyPatch` defaults to the resolved `edit` value here, the same as stock; the remote provider implements patch/delete/move, so the preset can offer it as-is): its Update/Delete/Move operations call `fs.patchText` / `deleteFile` / `moveFile`, which route to the helper's `fs.patch` / `fs.delete` / `fs.move` (wire protocol 3), so remote files really can be patched, deleted and moved instead of answering "not supported" |
| **P3 remote @ references** | `@` in remote sessions completes remote files (fileReferences router: scoped live listings / bare queries via a remote rg index) |

## Project structure

```text
dsh_remote_vs/
├── cordis.patch.yml        # composition: plugin row + private local realm + routers + preset-remote
├── src/
│   ├── index.ts            # plugin entry: store/pool/worlds/routes/tools/preset-switch wiring
│   ├── protocol.ts         # frontend/backend wire contract (route table + pure types, shared)
│   ├── paths.ts            # addressing under $DSH_HOME (store/view preferences/keys/build cache/alias dirs)
│   ├── store.ts            # host + binding + tombstone persistence (0600 JSON, atomic writes)
│   ├── view-settings.ts    # client view-preference persistence (auto-open remote workspace / panel width share, 0600 JSON, atomic writes)
│   ├── preset-switch.ts  # auto-switch decision: a new session in a remote workspace moves to the Remote preset
│   ├── workspace-title.ts # the title a remote binding gets in DSH's own workspace sidebar
│   ├── pool.ts             # ssh2 long-lived pool (exec/shell/sftp/putFile/monitor, TOFU host keys)
│   ├── sftp.ts             # remote file engine (SFTP windowed reads-writes/tree ops)
│   ├── keygen.ts           # password-host key bootstrap (generate→deploy→flip)
│   ├── deploy.ts           # push pipeline (probe/compare/ship/double-verify/manifest)
│   ├── importers.ts        # ssh_config / dsh-ssh.json parsing importers (ProxyJump/ProxyCommand → egress)
│   ├── proxy.ts            # egress tunnels (HTTP CONNECT / SOCKS5 handshake + pure ProxyJump/ProxyCommand parsing)
│   ├── routes.ts           # /api/dsh-remote/* route table + terminal WebSocket upgrade
│   ├── terminal.ts         # PTY session registry (reconnect-on-refresh/disconnect cleanup)
│   ├── forward.ts          # local port-forward manager (direct-tcpip channels / one listener per rule / budgets)
│   ├── listen-ports.ts     # remote listening-port probe (ss/netstat command + pure parser)
│   ├── metrics.ts          # host-monitor probe (one POSIX /proc command + pure parse/CPU·net deltas)
│   ├── monitor.ts          # monitor sampler (per-alias TTL cache/in-flight join/counters/forget)
│   ├── processes.ts        # monitor-page process-section snapshots (ps parsing/sorting, pure logic)
│   ├── tools.ts            # the 5 Agent tool definitions
│   ├── timeouts.ts         # one timeout policy for every remote round trip (deadline constants)
│   ├── notices.ts          # host one-shot notices (hitched onto the next JSON response for the browser)
│   ├── http.ts / loopback.ts # JSON body IO + loopback trust fence
│   ├── workbench/          # ── session-domain workbench (unrelated to remote hosts) ──
│   │   ├── fleet.ts        # agent-family folding: families/cross-agent messages/delegations/team board (soft reads, no pricing)
│   │   ├── tasks.ts        # background-job list/output tail/kill (ctx.jobs)
│   │   └── errors.ts       # workbench error vocabulary (400 caller / 404 aged-out / 502 host)
│   ├── git-format.ts       # git command builders + pure frontend parsing (zero Host additions)
│   ├── git-ops.ts          # the full remote git surface: status/diff/branch/remote/stash/commit/hunk patch builders + parsers
│   ├── fs-ops.ts           # remote file-operation command builders (copy/move/remove/stat)
│   ├── search-ops.ts       # remote content search (grep builder + NUL-separated parser + match splitting)
│   ├── archive.ts          # remote archiving for the download route (directory/multi-selection tar.gz streaming)
│   ├── compress.ts         # remote compress/extract command builders (escape-proof, free archive names)
│   ├── transfer.ts         # cross-host send planning (target derivation/collision probing, pure functions)
│   ├── changes/            # ── session change ledger (host half) ──
│   │   ├── recorder.ts     # per-session recording of remote file changes (the ledger core)
│   │   ├── status.ts       # ledger remote-command builders + reply parsers
│   │   └── text-diff.ts    # the ledger's line-level text diff
│   ├── p2/                 # ── P2 transparent routing ──
│   │   ├── worlds.ts       # world decisions (cwd key/alias/tombstones) + remote RPC/FS/proc contexts
│   │   ├── helper-rpc.ts   # helper wire protocol over an ssh2 exec channel (handshake/heartbeat)
│   │   ├── in-flight-gate.ts # counting gate with a FIFO queue for in-flight calls
│   │   ├── router-fs.ts    # transparent fs router (target→world map/path translation/policy rewrite)
│   │   ├── router-subprocess.ts # transparent process router (argv0 reduction/pwsh gate)
│   │   ├── ssh-proc.ts     # ssh2 process runtime (setsid group kill/marker/stdin/spill)
│   │   ├── shell-bash.ts   # routed bash executor (local verbatim/remote strips DSH_*)
│   │   ├── remote-sandbox.ts # the helper's `sandbox` RPC: wire schema and request shape
│   │   ├── router-spill.ts # transparent spill router (session world key/remote dir)
│   │   ├── spill-retention.ts # remote spill retention policy (pure command builders)
│   │   ├── router-refs.ts  # transparent @ reference router (agent world key, P3)
│   │   ├── file-refs.ts    # remote @ search (live fs-ssh listings/rg index/ported stock scoring)
│   │   ├── bridge.ts       # private-realm local publishes (localFs and other early services)
│   │   └── bridge-refs.ts  # standalone refs bridge (local-refs needs workingDirectory: must split)
│   └── client/             # ── browser half (React, bundled into lib/client.js) ──
│       ├── index.tsx       # surface decision (better-first/settle-boost/native fallback) + settings + directoryFlow takeover
│       ├── auto-open-remote.ts # a remote session's first appearance opens the plugin's right-panel page at the configured width share
│       ├── view-settings.ts    # client view-preference cache (load/save/subscribe; shared by the settings page and the auto-open behaviour)
│       ├── store.tsx       # module-level state shared by both surfaces (useSyncExternalStore; open files/terminals/view live here)
│       ├── RemoteRoot.tsx  # sidebar surface: VS Code activity rail (explorer/search/SCM/history/editor/terminal/workspaces)
│       ├── RemoteEditorView.tsx # conversation-view surface (the "remote editor" tab next to 对话/轨迹, full width)
│       ├── RemoteExplorer.tsx   # explorer: tree + context menu + file ops + @ references + status marks
│       ├── drag-expand.ts       # drag-hover auto-expand (pure state machine, shared by both drag paths)
│       ├── SearchView.tsx       # search panel: name / content modes + Aa/ab_/.* + grouped hits + jump
│       ├── EditorPane.tsx       # editor pane: tabs + info bar (build stamp / tok count) + image/MD/HTML preview
│       ├── FloatingEditorWindow.tsx # floating window frame (title-bar drag/8-way resize/maximize/ball minimize/font zoom)
│       ├── float-tab-trigger.ts     # double-click on the "remote editor" tab (the tab row is the host's, so label-based)
│       ├── FloatingPlaceholder.tsx  # "docked elsewhere" placeholder + dock button left on the other surfaces
│       ├── float-editor.ts      # window geometry/resize/surface rules (pure; driven directly by the self-check)
│       ├── live-editor.ts       # live buffer + scroll/caret handoff across a surface change
│       ├── CodeEditor.tsx       # CodeMirror wrapper: grammar table/theme/find widget/jump/fallback wiring
│       ├── changes/        # ── session-changes panel ──
│       │   └── ChangesDock.tsx # the session-change panel above the composer (review/revert/keep)
│       ├── scm/            # ── source control ──
│       │   ├── ScmPanel.tsx     # changes/staged/untracked + per-file and per-hunk actions + commit box
│       │   ├── DiffView.tsx     # side-by-side diff (top scrollbar/hunk buttons/editable after side)
│       │   ├── HistoryPanel.tsx # SVG commit graph + resizable/expandable commit-details pane
│       │   ├── CommitPane.tsx   # details/contents/diff tabs + patch toolbar + context menus
│       │   ├── commit-model.ts # patch blocks/line numbers/counts/directory grouping/file stepping (pure)
│       │   ├── actions.ts       # remote git action layer (over the exec channel)
│       │   ├── diff-model.ts    # unified diff → side-by-side row projection (pure)
│       │   ├── status-map.ts    # status bucketing + tree marks (pure)
│       │   └── ExecPanel.tsx    # live output panel for the network verbs (fetch/pull/push/sync)
│       ├── vsc/            # ── VS Code skin and controls (zero new runtime deps) ──
│       │   ├── kit.tsx / vsc.css    # icons/dialogs/context menu/segmented control + all styles (scoped to .rvs-root)
│       │   ├── editor-palette.ts    # Dark+/Light+ palette + fixed class names (rvs-ck-*)
│       │   ├── editor-theme.ts      # editor chrome theme (live light/dark swap)
│       │   ├── editor-langs.ts      # file extension → CodeMirror grammar
│       │   ├── fallback-highlight.ts# coloring used when no grammar matched (via tokenize.ts)
│       │   ├── FindWidget.tsx       # Ctrl+F find widget (pinned top-right)
│       │   ├── reveal-line.ts       # jump + landing-line highlight
│       │   ├── tokenize.ts / markdown.tsx # read-only pane tokenizer / dependency-free markdown renderer
│       ├── NativeExplorer.tsx# native page type definition + seat body (no-sidebar fallback)
│       ├── composer.ts / use-remote-chat-target.ts / selection-popup.ts # remote @refs/selection-to-chat
│       ├── ai-review.ts    # AI review prompt builder (single diff / whole commit, byte tiers, pure)
│       ├── api.ts          # typed fetch wrapper over /api/dsh-remote
│       ├── MonitorView.tsx # monitor panel (one/all hosts, curves, pause/refresh, persisted scope)
│       ├── wb/             # ── workbench page (agent board / event inspector / background jobs, one shared poll) ──
│       │   ├── WorkbenchPage.tsx # page shell: the three blocks stacked + the single poll + visibility pause
│       │   ├── data.ts          # workbench RPC wrapper + shared polling + on-demand full text/job output
│       │   ├── graph.tsx        # agent board: family graph + per-node context composition bars
│       │   ├── events.tsx       # event inspector: cross-agent message stream + detail inspector (expand for full text)
│       │   ├── jobs.tsx         # background jobs: list + output tail + kill
│       │   ├── model.ts / types.ts / format.ts / jobs-format.ts # snapshot→view model + formatting
│       │   └── workbench.css    # fleet styles (scoped to `.rvs-fleet-root`, no cross-talk with sibling plugins)
│       ├── ConnectionsSection.tsx # monitor SSH pool section (six kinds/channels/slots+queues/actual egress/fallback marks; no sampling while collapsed)
│       ├── metrics-model.ts # monitor model (history window/sparkline geometry/capacity+rate formatting)
│       ├── DoctorPanel.tsx      # environment-doctor panel (one screen of three-state evidence + copy-all)
│       ├── DownloadDock.tsx     # download progress dock (live progress/cancel/done-failed reporting)
│       ├── RemoteTransferDialog.tsx # "send to host…" dialog (pick target host, then destination folder)
│       ├── HostsView / WorkspacesView / WorkspaceWizard / TerminalView / XTerm / PortsView / Dialog
│       ├── SettingsHosts.tsx        # settings occupants (host mgmt/binding list/default egress, self-fetching)
│       ├── DirectoryFlow.tsx        # native entry occupant (local dual-mode/remote wizard)
│       ├── RemoteDirectoryPicker.tsx# remote directory browser dialog
│       └── i18n.ts / theme.ts / ui.tsx # bilingual dictionary/theme signal/shared styles
├── vendor/dsh-remote-helpers/ # helper seeds (shipped, seeded into cache at startup, see below)
├── docs/                   # local-only working docs (only docs/media/ screenshots ship)
│   ├── MAINTENANCE.md      # local-only (.gitignore), not shipped: upgrade impact, checklist, pitfalls, release
│   ├── VERSION-HISTORY.md  # local-only: per-release change log (0.7.1 → 0.37.0)
│   └── GATES.md            # local-only: local gate inventory and measured assertion counts
├── locale/                 # bilingual plugin metadata
└── lib/                    # build output (**must be committed**; only .map is ignored; restart after link install)
```

`vendor/dsh-remote-helpers/` (committed) holds helper seeds: at startup the plugin spreads them into
`$DSH_HOME/dsh-remote-helpers/` (copy-if-absent, never overwrites), so fresh installs can push right away.
When a new helper is built, swap the 6-piece set (tarball + sha256 + helper.json + three patches: `glibc-ceiling.patch`, `pkg-sea-bare-import.patch`, `ssh-helper-runtime-deps.patch`)
into vendor, delete the three old-version files, and commit (details live in the local-only `docs/MAINTENANCE.md` §4, which is gitignored and not distributed).

`.spike/` and `scripts/` (both gitignored, **never distributed with the repository**) hold the
development-time verification and self-check scripts: `.spike/` has the live-host ones — `p2-router.ts`
main regression (real remote + real Cordis + real router classes) and probes like `grep-probe.mjs`
(build with the local `tsconfig.scratch.json`), plus `model-check.mjs` / `reveal-check.mjs` /
`fallback-check.mjs` / `client-load-check.mjs` / `tool-schema-check.mjs` which need no host at all;
`scripts/` has the plain-node regression gates (`node scripts/check-*.mjs`, with `verify-lib.mjs`
checking the build artifact). Both are covered under "Development".

## Remote workbench (VS Code style)

![The sidebar's four views: files, search, source control, history](docs/media/sidebar-views.gif)

Both surfaces share one state module (`store.tsx`): **the sidebar "Remote Workspace" editor page** (the default
seat — a standalone tab when `dsh-better-sidebar` is installed, otherwise the native right-Sidebar page; it owns
the whole column) and **the conversation-view "remote editor" tab** (the optional full-width seat next to
对话/轨迹). Only one of them is mounted at a time and the buffer, caret and scroll position are handed over
when the seat changes.

- **Editor chrome** (ported from the same author's editor reference): an opaque VS Code Dark+/Light+ code surface
  (`#1e1e1e` / `#ffffff`) with editor-panel tokens, a 30px tab strip (dirty dot, middle-click close, diff/image
  glyphs), an info bar with reload / save / word-wrap / font A−A+ / float / seat switch, and — in the full-width
  seat — a **clickable breadcrumb** (sibling-file picker over the remote listing route) plus a **status bar**
  (language, line:column, selected characters, indent, wrap, font size, save state, UTF-8). Word wrap is one
  shared preference persisted in localStorage (all seats); font size is shared by the docked and full-width
  seats, while the floating window keeps its own per-window `Ctrl+wheel` zoom.
- **Image preview**: png/jpg/jpeg/gif/webp/bmp/ico/avif render in the tab with a click-to-toggle
  fit/actual size and the file size plus pixel dimensions; a capped read says "image too large" instead of
  drawing a broken thumbnail. SVG keeps opening as TEXT (editable) — it is markup, not a raster image.
- **Closing the last file returns to the directory**: the editor page hands the column back to the explorer
  (a dirty tab still asks first). A diff tab carries one extra icon: **switch to content editing**, opening the
  same path as an editable content tab (commit drill-downs, deletions and binary diffs do not offer it).

- **Activity rail**: explorer / search / source control / commit graph / editor / terminal / workspaces.
  A panel stays mounted after its first visit, so switching back neither refetches nor flashes. While it is
  hidden it does **no remote work** (directory listings, the SCM stash/branch/remote queries and editor
  image reads all wait for the next foreground pass), and visibility is MEASURED on the plugin root
  (IntersectionObserver) instead of being taken from a host prop.
- **No blank wait when switching workspaces**: the last git state read for each (workspace, repository
  directory) is kept in memory, so switching back paints the change list, branch and tree marks **in the
  same frame** and re-reads behind it. The panel says "cached · refreshing" meanwhile; the change list and
  the stage/commit/discard buttons still act on that workspace (⟳ and "reset repository directory" are
  disabled while the background read runs — pressing them would only queue a second walk of the same tree).
  One git read per repository DIRECTORY at a time (changing the directory lets the two directories' reads run
  side by side — they are two different walks); a manual refresh's answer is always post-click (it queues
  after the running read); a read of a workspace you left behind only fills its own cache and never repaints;
  a failed background read keeps the list and shows why instead of declaring the workspace "not a
  repository". The first visit to a workspace still waits — cache cannot invent a read.
- **Editor**: tabs plus an info bar (path, language, **build stamp**, `tok N` coloured-token count,
  saved state, reload/save). Those three marks exist for troubleshooting: the stamp answers "is the
  browser running the bundle I just built?", `tok 0` answers "did a grammar match this extension?".
  A **diff tab** carries one extra icon next to "reload the diff": **switch to content editing**, which opens
  the same path as an editable content tab (working-tree / staged diffs; commit drill-downs do not offer it —
  opening today's file from a historical blob would read as editing the commit).
- **Floating editor**: "Open in floating editor" from the file-tree / search-hit / source-control context
  menus, or double-click the "remote editor" tab, lifts the editor into a window above the shell (same tabs
  and buffers; closing or docking puts it back on its original surface). Drag the title bar, resize from the
  eight edges/corners, maximize/restore; **minimize to a 52px 3D floating ball** (a glass sphere with three
  orbital rings: the rings spin on hover, the ball plays two short "peek" pulses the moment it is minimized and
  keeps a breathing halo while idle, so it stays visible on both themes — no full-width bar, park it in any
  corner, click/Enter restores it, and it shows a dot while there are unsaved edits); zoom the text with
  `Ctrl+wheel`; unsaved text is explicitly handed over between the main surface, the floating window and tab
  switches (the disk-side baseline is kept separately, so the dirty mark can never be mistaken for saved).
- **Find and jump**: `Ctrl+F` opens a widget pinned to the editor's top-right corner
  (`position: fixed` anchored to the editor's rect, so no ancestor scroller can carry it away);
  a selection is carried into it by `Ctrl+F`; a jump from the search results centres the line and
  lights it up.
- **Terminals**: tabbed sessions with the session id persisted one by one, so a page refresh reattaches
  to the shells that are still running; **a reattach only takes over, it does not resize** (a live shell is
  never shrunk to 80×24 — the true size comes from the one tab that can measure itself, sent as a `resize`
  frame, and no frame is sent when rows/columns did not change); the selection highlight is **readable in
  both themes** (`#add6ff` light / `#264f78` dark, with dimmer unfocused variants) and `Shift+Insert` /
  `Ctrl+Shift+V` insert exactly once; output within a short window is coalesced into one frame (far fewer
  frames and JSON parses for a busy command, always flushed before the exit frame); a session is kept for **10 minutes** after its last socket goes away before the remote shell is
  closed (it used to be kept forever, so closing the browser left the shell holding an sshd session slot).
- **Known limits (stated honestly)**:
  - There is **no public API to select the "remote editor" view**; the plugin can only click the shell's
    own tab by its label and toasts a hint when that fails (`revealEditor()`).
  - Untracked directories arrive as a **single `dir/` row**; clicking it **expands** the files inside
    (one path-limited `git status -uall -- dir/`, so the cost tracks the directory, not the repository;
    click again to collapse). An expansion is a snapshot of the moment it was opened — collapse and
    re-expand to refresh it.
  - Opening a file is capped at 8MiB (official helper constant); beyond that it is shown read-only, and the diff's after-side is read-only for such files too (a truncated prefix is never written back).
  - A save checks the remote baseline it was opened from (mtime and size): if the file was written by someone else in the meantime (an agent through the transparent route, a terminal, another editor) the save is **refused** and offers "overwrite / load remote version / show difference" instead of silently replacing their work. This **narrows** the race rather than closing it: SFTP reports mtime in whole seconds, so a same-second change of the same length is still undetectable, and a window remains between the check and the moment the bytes land: a save writes a side file and then atomically renames it, so a write by someone else during that window (seconds for a large file) is still overwritten — the difference is going from "blind whole-file write" to "a much smaller window". Programmatic writes (agent tools, helper push, deploy manifest) carry no baseline and behave exactly as before.
  - The find widget floats above the code (like VS Code) and takes no layout space.
  - Output backpressure is **per shell**: one tab that cannot keep up pauses every tab attached to that
    shell — a deliberate trade, preferring to hold the remote command back on behalf of the slowest
    consumer over letting host memory grow without bound.
  - A directory listing past 20000 entries is truncated, and since the protocol has no "truncated" field
    the UI shows **no marker at all** — only the host log line
    `listing <path> on <alias> shows 20000 of N entries`.
    - **Monitor limits**: sampling happens only while the Monitor panel is the visible view AND the page is
      in the foreground (hidden means zero remote traffic); the complete metric set comes from Linux
      `/proc`, so other platforms show unknown; temperature exists only when the host exposes a thermal
      zone (many VMs do not); CPU% and the network rate are deltas, so the **first frame is unknown**;
      samples live in memory only and the curves restart after a page reload. Each new reading has its own
      rule: **since-boot traffic** is the non-loopback `/proc/net/dev` counter (not a monthly figure — the
      plugin keeps no billing period); **sockets** are the in-use counts from `/proc/net/sockstat` plus
      `/proc/net/sockstat6` (IPv4 + IPv6 summed, listening included; not `ss -t`'s connection list);
      **processes** are what the login user can see in the current PID namespace (`hidepid=1/2` reports
      fewer — a visibility rule, not a missing measurement); **threads** come from `/proc/loadavg`'s
      `runnable/total` (kernel threads included); a host **without swap** says "no swap" instead of 0 %,
      and only an unreadable `/proc/meminfo` is unknown.
    - **Pool section limits**: sampled only while the section is expanded, the Monitor panel is the visible
      view AND the page is in the foreground (collapsed means zero requests and zero traffic); it reads the
      connection state the Host holds in memory, never a remote command; a Host that does not know the route
      (404) leaves the header plus one muted line and is not asked again.

## Session change review (Cursor style)

![Session change review: the panel lists the files this session changed, opening one paints whole-line and intra-line differences, the top-right control steps through the changes, and hovering reverts a single change](docs/media/session-change-review.gif)

The **collapsible** panel above the composer (titled "本次改动") answers, per **session**, "what did this turn
change?". Its data comes from the plugin's own change ledger (`/api/dsh-remote/changes`), not from DSH's
`workspaceChanges` — the latter cannot see a routed session at all (the probe measured 58 remote sessions
with zero change events).

- **How new files are found**: the untracked scan first runs a cheap `git ls-files --others --directory`
  (an untracked directory is reported once instead of being walked file by file, which is what made this step
  expensive on a monorepo), then expands only the reported directories **within bounds** (one batched command for all of them, so a directory holding nothing visible costs no round trip; at most 20 directories,
  the same 500-row cap, one 60-second budget shared with the walk). Hitting any limit — or an expansion failing —
  marks the list **incomplete** and says so in the panel instead of silently listing fewer files; with no
  untracked directory it runs **no extra command at all**.
- **The panel**: one row per file (file-type icon + relative path + `+a −b` on the right), aligned left and
  right with the composer card; click the header to collapse/expand, `⟳` forces an immediate rescan. With no
  changes it says "this session has not changed any file yet"; when it cannot compute, it states the
  **specific reason** (see the limits below) instead of handing you an empty list to guess about.
- **Scope switch: session total / this turn** (the default is still the session total; nothing changes unless
  you switch). The two small buttons in the header appear only when the host really published a completed
  turn (not before the first turn ends, and not against an older host). In "This turn" the title becomes
  **"Turn #N · HH:MM"** and both the rows and `+a −b` describe the **selected turn** only (by default the
  most recent completed turn) — a file some earlier turn changed but the selected turn did not is absent.
  The host also retains the most recent few completed turns, and when `‹ ›` appear in the header you can
  step to an older/newer one (the retention bound is under the limits below); a turn switch is kept only
  for this panel session and a remounted panel returns to the newest turn. The scope choice is remembered per browser
  (`rvs.changes.scope`). N is a **completed** turn number: the turn the session is running right now is never
  folded in early.
- **Opening a row in turn mode** uses the same marks/undo machinery as the cumulative view, but the baseline
  is **what the file looked like when the previous turn closed**: `n/N ↑↓`, the hover "Undo this change"
  (reverse-applies that turn's hunk) and the row's "Revert all changes in this file" (the turn's whole-file
  reverse patch) all undo **this turn's** work only. If the file was modified after the turn closed, the host
  answers "stale" and the panel **says so and switches back to the session-total view** before fetching that
  comparison — it never paints line numbers from a comparison that no longer describes the file. Turn mode
  has no "undo the new file (delete it)" entry (that needs git's index copy, and the turn cache keeps
  patches only); the row menu says to delete it from the session-total view or the Source Control panel.
- **A successful revert hides the row from the turn list**: the turn view is the delta FROZEN when the
  turn closed, and the host never rewrites it — so "reverted, but the row is still there" is finished by
  the **client presentation layer**. After a single-change revert (that file had exactly one change this
  turn) or the row's "Revert all changes in this file", the row is filtered out and the file count /
  `+a −b` are recomputed from the **visible** rows; the panel says how many were hidden, and when nothing
  is left — and the view is COMPLETE — it says "all changes from this turn have been reverted" (not
  "this turn changed no file"). A partial view or a still-pending scan keeps the "N hidden" sentence:
  the panel does not assert what it cannot prove.
  Records are keyed by `(session, turn, path)` in browser storage (`rvs.changes.reverted.<session>`) and
  survive a page reload. A PARTIAL undo of a multi-hunk file does **not** hide it (the remaining changes
  must stay visible), a failed revert never hides anything, and a browser with storage disabled simply
  does not remember (the list stays as before) — no remote write is ever affected, and the host's frozen
  accounting is unchanged.
- **Clicking a file** opens it in the remote editor with change marks: added lines get a **green line
  background**, deleted characters are drawn as an **inline struck-through chip** (a deleted character does
  not exist in the new file, so it can only be an inserted widget), and the left gutter carries a change bar.
  When that file is **already open**, clicking the row **re-reads it** from the remote before painting: the
  line numbers come from the host's comparison against the CURRENT content, while the buffer still holds the
  bytes from when it was opened, so an agent edit made in between would shift every mark. A tab with
  **unsaved edits** is neither re-read nor marked (a re-read would overwrite what you are typing) and the
  panel says so.
- **Jumping between change points**: the floating `n/N ↑↓` control at the editor's top-right
  (`Alt+Shift+Cmd/Ctrl+↓/↑`) cycles through them; typing in the editor invalidates the marks and says
  "position may be out of date". **The panel's poll invalidates open tabs too** (the session or the remote
  side changed the same file again, or the file left the list; the poll runs every 3 seconds while expanded,
  15 seconds while collapsed and 30 seconds while the panel shows nothing): once the poll judges the marks
  stale, the editor **withdraws them** with the same "positions stale" notice and the hover block-undo entry
  is disabled at the same time — an open tab never keeps painting marks nobody knows are out of date, and
  clicking that row recomputes against what is there now.
- **View diff (read-only)**: right-click a row → "View diff" opens the file as a **side-by-side** diff whose
  data comes from the **session ledger** (baseline = session start), not from `git diff` (that compares
  index/HEAD and may include uncommitted edits that predate the session). The before side is reconstructed
  exactly from the served hunks plus the current file, reusing the existing side-by-side renderer. The page
  is read-only: no editing, no per-hunk stage/revert, and reloading still goes through the ledger. Binary and
  oversized rows keep the entry **visible but disabled**, with the reason in its hint (opening it could only
  show an empty or fake view); when the content was withheld at the byte cap — or the "after" read hit the
  8 MiB cap — the page is **not opened** and says the comparison is incomplete (the two panes would be
  misaligned).
- **The five outcomes of opening a row are stated**: a diff withheld at the byte cap says "the comparison is
  incomplete (it may count the whole file as changed), so nothing is marked and nothing can be reverted"; an
  oversized file says "no line-level comparison, no undo — open the file to read it"; binary files, files the
  remote cannot read, and files whose change is already gone each get their own sentence instead of a silent
  empty list.
- **Row-end `⋯` menu**: hovering a changed line puts a small `⋯` at the row's right end (one row tall, its
  vertical centre locked to that row, so the pointer reaches it horizontally without entering another row);
  clicking it opens "Undo this change" and "Keep this change".
- **Undo this change**: pick undo in that menu → remote `git apply -R`. When the context no longer
  matches, the far end refuses outright (not one byte of the file changes); a tab with unsaved edits is
  refused first, so a remote patch can never overwrite your buffer. On success the caret stays where it was.
  In the **session-total** view the marks are then re-read against the current remote content (they do not
  simply vanish because something was undone); in **this turn** they do — a turn mark's freshness requires
  the disk to match the turn-close bytes exactly, so a save or a successful block revert expires the whole
  batch and says so, and you switch back to the session-total view or click the row again to recompute.
  **The block you just reverted can be redone**: after a successful block revert, the editor info bar gains a
  "Redo" button that forward-applies that one patch on the remote (still `git apply`, and still refused
  outright when the context no longer matches, which also dismisses the button). It tracks only the most
  recent block revert — editing the file, switching/closing the tab, switching session, or reverting
  something else invalidates it, and a whole-file "Revert all changes" has no redo.
  **Failures are classified**: surroundings moved / the file is gone from the repository / permission denied / the
  repository has a `dubious ownership` problem (set `safe.directory` or fix ownership) / the patch is corrupt
  — each with the sentence that tells you what to do, plus git's raw wording.
- **Keep this change (per block, local only)**: the same menu carries a toggle, "Keep this change" —
  "I read this block and agree with it". It **writes nothing, sends nothing, and does not touch the diff
  data**; the state lives in browser storage per session, keyed by a stable block identity (file + the four
  hunk-header numbers), so it survives a page reload. It is a **second level** and does **not** sync with the
  row's ✓: a block note is "I looked at this piece", the ✓ stays a file-level manual mark. No bulk keep. Once
  a block is kept, its **change colours are withdrawn** (no line background, no gutter bar), but the diff
  data is untouched — hovering still offers "Undo this change" or un-keep.
- **Follow the session's workspace**: the sidebar, the editor's dropdown and the file tree all follow the
  workspace the **current session** lives in; after a manual switch they are not pulled back within that
  session, and a new session follows again. The capability lives in the store, so it works even when **the
  sidebar was never opened**; clicking a changed file is "show me this result", not a manual switch.
- **Repository directory**: the one the user picked under Source control → repository directory always wins;
  when the session root is not a repository, a single candidate one level below is adopted automatically,
  while several candidates produce an explicit hint to set it in Source control.

**Known limits (stated honestly)**:

- The baseline is the **session start**, not HEAD: untracked files that already existed before the session
  began are not counted as this session's work.
- Tracked files refresh when a **turn ends** (the panel polls as a backstop — every 3 seconds while expanded,
  15 seconds while collapsed, 30 seconds while it shows nothing — so the numbers usually catch up within a
  second or two); **new files** created in a shell are found by a **slow scan** whose single-run budget is
  up to **60 seconds**, re-run at a self-tuning interval (at least 5 seconds, naturally longer on a huge
  checkout). `⟳` forces an immediate rescan.
- **How fast a manual edit shows up**: with no turn event (you changed a file from a terminal or an editor)
  the panel's self-heal rescans on a window derived from the **last `git status` cost**
  (`clamp(scan × 4, 5s, 30s)`): a small repository (100ms class) → **5 seconds**; an AOSP-class tree
  (1.7s measured) → **6.8 seconds**; the **30-second ceiling only applies once a scan costs ≥ 7.5s**.
  The cost is therefore calculable: on such a tree, with the expanded 3-second poll, roughly **one `git status`
  every ~9 seconds** — about **3×** the old 30-second window (the price of keeping the 4× design, paid
  for surfacing manual edits in ~7s instead of 30s).
- **Coming back to the page** (tab shown again, or the window regaining focus) asks the host for **one
  immediate rescan**, and it is NOT the same thing as `⟳`: only tracked files are re-scanned
  (`trackedOnly`), the slow walk's cadence is untouched and a written-off `git ls-files --others` is NOT
  re-armed (11s on the reference tree, minutes cold — focus can happen every few seconds). `⟳` is the one
  that re-runs everything. Both are debounced by 5 seconds, skipped while the page is hidden, and skipped
  when a request is already in flight (in-flight for over 60 seconds counts as a failed request, so one
  stuck fetch cannot disable the refresh forever).
- **Note**: `⟳` and "coming back" only SCHEDULE the rescan — the response still carries the previous
  summary, and the fresh numbers arrive on the next poll (≤ 3 seconds expanded, ≤ 15 seconds collapsed),
  not with the refresh call itself.
- A non-git workspace, or one holding several repositories with no repository directory set, shows the exact
  reason (`no git repository at the workspace root, and N candidates below it — set the repository directory
  in Source Control`) rather than an empty list.
- Binary and oversized files are marked "binary / too large" on the row and get no character-level diff;
  **non-UTF-8 text (GBK and friends) is treated as binary** (no counts, no undo) so it cannot produce
  garbage numbers and an undo that always fails.
- **Oversized files get no line-level comparison (a deliberate trade-off)**: the panel's scan reads at most
  **256 KiB** per file, and anything past that is listed with its `+a −b` pinned to `0/0` (not real counts),
  so opening one only opens the file with the sentence "too large, no line-level comparison" — no marks and
  no undo. The host's single-file diff read can reach 2 MiB, but the panel deliberately does not take it:
  doing so would compare real counts against `0/0` and mislabel tabs "positions stale". The price is that a
  too-large file can only be read whole.
- **Renames diff against the old path's baseline**: a git rename/copy (R/C) is listed once, under its
  **new path**, but its content is compared against the old path's baseline, so counts reflect only real
  edits; a pure rename (unchanged content) gets no row. "Revert all changes" restores content only and
  does not rename it back — use Source Control to undo the rename itself.
- **Submodules and nested repositories stay out of the ledger**: a submodule (gitlink) change never appears
  in the panel, and a nested independent repository is the same — its inner changes are not presented as
  this session's work; look in that repository's own Source Control panel.
- **The turn view is a BOUNDED per-turn history**: at each turn close the host records every listed file's
  text and diffs the next close against it, so the turn the session is running right now is never mixed in.
  The most recent **5** completed turns are retained (the current newest included), with a roughly **24 MiB**
  total cap on retained patch text that evicts from the OLDEST turn first (rotation happens only when a new
  turn closes, and never evicts the current turn); an evicted turn is invisible in the panel and its
  comparison can no longer be fetched. Viewing an older turn only paints marks while the file still matches
  that turn's close byte for byte — otherwise it falls back to the session-total comparison as stale — so
  block/whole-file undo against an older turn sits behind the same freshness guard and is refused whenever
  a later turn touched the file; do not treat it as a usable undo path.
- **The turn's patches and hunk text have a budget (4 MiB by default)**: it counts whole-file reverse
  patches plus hunk lines only (retained turns' patch text is separately capped at roughly 24 MiB in
  total); both full texts and the snapshots are bounded separately by the scan caps and mostly shared by
  reference across retained turns, so the real residency sits well below the nominal sum. Over budget,
  that session's **new turns keep the real counts only** — no marks, no undo, the reason stated, and the
  host **stops collecting new turn deltas for the rest of the session**. Continuing would compare the
  next turn against a snapshot that was never advanced and attribute old work to it. Already-landed
  turns stay in the retained history (counts still viewable); the session-total view is unaffected.
- **New files are found by the slow scan**: a turn close first uses whatever scan result is cached and the
  list says "still waiting for the new-file scan"; after the slow walk (`git ls-files --others`) lands the
  **same turn is recomputed** and that marker clears. When the walk is written off, the list was cut by the
  file cap, or a PREVIOUS turn never finished its correction, the turn view stays marked partial — and a
  path whose previous side was withheld (binary / too large) is dropped rather than reported as a
  whole-file creation.
- Binary/oversized files keep "binary / too large" in the turn view too, with no line-level comparison; the
  turn cache does not keep their bytes.
- When the untracked scan gives up (e.g. the far end refuses), the panel **states the reason** and keeps the
  refresh entry point instead of silently listing fewer rows.
- Undo carries **provenance** (session / binding / repository directory), so a patch can never be applied to
  another host after switching sessions or bindings; a file this session created whole is not offered for
  undo (a reverse patch must never delete an untracked file).
- Binary/oversized rows show "View diff" **disabled with its reason**; content withheld at the byte cap (or
  an "after" read over 8 MiB) opens no diff at all, because those hunks are a whole-file fake comparison
  that could never be reverted.
- When a file is back at its session baseline, opening the row says "no diff to show right now" instead of
  claiming the remote cannot read it.
- "Positions stale" never triggers an automatic re-read. In the **session-total** view a successful save
  recomputes the marks against the current remote content; in **this turn** a save (or a successful block
  revert) expires the whole batch and says so — click the row again (which falls back to the session-total
  comparison) or switch back to the session-total view to recompute. If that file is already open AND
  clean, the recompute also re-reads the editor buffer (the marks must describe the same bytes the buffer
  holds); with unsaved edits the re-read is refused, no marks are painted, and the panel explains why.

## P2 transparent remote execution (Windows native)

Single-Host mixed routing: native tools dispatch by which world the session cwd lands in — remote aliases go
over helper RPC (fs) / ssh2 (processes), local stays untouched; both share one Host and one GUI.

- Alias dirs: `$DSH_HOME/remote-ssh/aliases/<id>` (empty shells, routing keys only), auto-registered into the native workspace list as `<server> > <base>`
- Routing switch (dropdown at the top of Settings → Remote hosts; underneath it is profile patch `- id: remote-vs`, `config.routingMode`, volatile, no restart):
  default `enforce` (real routing); switch to `off` (pure local passthrough) / `shadow` (logs, still local) as debugging escapes
- New workspace: the native "Add workspace…" entry is adopted (local/remote dual tab; remote leg = host→push→bind wizard)
- Presets: a `Remote` preset (bash toolset); under enforce, new remote sessions switch to it automatically (default preset only, never overrides an explicit choice)
- Ground truths (measured, not assumed):
  - Remote `grep/glob` call remote `rg` through routing (both measured hosts ship rg 13; no remote rg means no hits)
  - Whole reads >8MiB report `FS_TOO_LARGE` (official helper ceiling) — use streaming/paged reads; **writes are uncapped** (a 46MiB whole write passed live)
  - Oversized process output lands in a Host temp spill file (`readFrom` returns tail + path, full text lives in the file — same as stock)
  - After unbinding, new calls are explicitly refused (fail-closed tombstones), history stays readable
  - Disconnects: in-flight calls are not replayed; new calls reconnect automatically; the link state is shown explicitly in the top bar / editor info bar, and while it is down the editor and cached directories stay **read-only visible** (see "Connection status and offline read-only")
- Verify: `npx tsc -p tsconfig.scratch.json && node .spike/build/.spike/p2-router.js`
  (real remote + real Cordis + real router classes, 61/61; P0 routing and GUI need a Host restart + smoke pass)
- Details: the local-only `docs/MAINTENANCE.md` (§2 coupling points, §3 checklist)

## Self-built helper (P1)

Upstream never published helper binaries (all Release assets are empty), so this plugin builds its own:

- Build machine: WSL2 Ubuntu-22.04 (glibc 2.35, matching the remote targets), build-host Node v24.21.0 + pnpm 11.28.5;
  the node **embedded by pkg is v24.23.0** (that is what `helper.json`'s `nodeVersion` records; pkg 6.21.0 resolves
  the latest 24.x patch release from nodejs.org at build time — v24.22.3 on the rc.4 build day)
- Sources: the `dsh-v0.2.3-alpha.3` tag (commit `841f76d3…`) — the **build baseline tracks the wire protocol version, not the Host version**;
  this generation is **protocol 3 (G3)**: on top of G2's `fs.patch` / `fs.delete` / `fs.move` it adds
  `fs.writeBytes` (8 MiB per call, base64). **"Protocol 3" does not imply those methods are present**:
  the G1 generation (`dsh-v0.2.2-alpha.2`) also reports protocol 3 but lacks patch/delete/move, and the
  G2 generation (`dsh-v0.2.2-rc.4`) lacks `fs.writeBytes`, so the helper must be built from a G3 tag (`dsh-v0.2.3-alpha.3`)
- Command: stock script `pnpm exec tsx scripts/build-exe-for-ssh-helper.ts --target=node24-linux-x64`
- Deviation 1: no docker for the manylinux 2.28 rebuild, so a `DSH_GLIBC_CEILING`
  env override was added (default stays 2.28); this build targets 2.35 (see `glibc-ceiling.patch`)
- Deviation 2: the upstream tag's own helper build path is missing three dependencies (`@deepseek-ai/dsh-error` is a
  required peer; `@deepseek-ai/dsh-fs-patch` and alpha.3's new `@deepseek-ai/dsh-attachment` are never built into the
  runtime by `compileRuntime()`); without them the closure gate aborts / the handshake fails with
  `ERR_MODULE_NOT_FOUND`. The patch is archived as `ssh-helper-runtime-deps.patch`
- Deviation 3: `@yao-pkg/pkg` 6.21.0 SEA resolves a bare import made from a real file outside the snapshot starting at
  the mount point `/snapshot/node_modules`, while the payload lives at `/snapshot/<project>/.../staging/node_modules`;
  alpha.3's new scoped-repl PTC evaluates programs as real files, so the official `native-flock` check failed with
  `ERR_MODULE_NOT_FOUND`. `pkg-sea-bare-import.patch` starts the lookup at the packaged entrypoint's directory; it
  patches dependency sources (`node_modules/@yao-pkg/pkg/prelude/sea-bootstrap.bundle.js`) after `pnpm install`
- Checks: stock `verify-ssh-helper-artifact.ts --archive=<tarball> --sandbox=required`, all 8 green
- Size and cache: the linux-x64 archive is **47 MB** (47,497,147 B); cache `$DSH_HOME/dsh-remote-helpers/`
  (`*.tar.gz` + `.sha256` + `.helper.json` with binarySha256, feeding P2's helperHash)
- Full rebuild procedure for upgrades: the local-only `docs/MAINTENANCE.md` §4 (gitignored, not distributed)

## Security model

- All `/api/dsh-remote/*` routes are loopback + same-origin only.
- **Unavailable behind a remote Web UI (relay / tunnel)**: that fence only admits a loopback socket, a loopback `Host` header and a same-origin request, so opening the GUI through `ds-harness-remote` or a cloudflared tunnel makes every `/api/dsh-remote/*` route answer `403 forbidden: loopback-only` — the client shows a readable "plugin API is local-access-only" message instead of the raw phrase. This is the fence working, not a fault: open DSH in a browser on the local machine. SSH itself still works, because the Host dials out from there.
- Passwords / key passphrases are stored in plaintext in `dsh-remote.json` (0600) — same trust model as the existing SSH plugin.
- Pushed artifacts are sha256-verified both ways (tarball in, binary out); the helper install dir is separate from workspaces; the sidecar's `version`, platform and tarball path are whitelist-validated (no unvalidated string is interpolated into a remote shell line), and a failed install keeps the previous version.
- Host config writes are fsync'd and re-checked against a stamp (a concurrent Desktop/Web edit inside the read-modify-write window is replayed instead of silently overwritten).
- **SSH host-key pinning (TOFU)**: each host's key fingerprint (SHA-256) is persisted per alias in `dsh-remote.json` under `hostFingerprints`; the first connection records it and every later connection checks it — a changed key refuses the connection by default and logs both the was/now fingerprints. Deleting the host, or changing its endpoint (address/port/proxy/jump), clears the record for re-recording on the next connection; description/tag/credential-only edits keep the pin.
- Remote sessions may read explicit local absolute paths (the tool spill-file contract requires it); acceptable under the same model trust — a known trade-off recorded in the local maintenance notes.
- **Port forwards bind `127.0.0.1` only**: another local process can reach one, which is exactly the `ssh -L` trust boundary (the local user account). The target is dialed **from the remote host**, so it can reach that host's private network; "open in browser" always builds an `http://` URL — a forwarded HTTPS service needs the scheme edited by hand.

## Development

```sh
pnpm install
pnpm run typecheck
pnpm run build
dsh plugin --profile web add link:<absolute path of this directory>
```

**How a change goes live: `pnpm run build`, then restart `dsh web` — for the host half and the client half alike.**
**`lib/` is committed.** The package has no `prepare` script (pnpm 12 refuses to run one for a git
dependency), so a `dsh plugin add github:…` user receives the repository as it is: **after editing
source you must `pnpm run build` and commit `lib/` with it** (`node scripts/verify-lib.mjs` checks that the
entries are present, committed and loadable; the self-check scripts live on the maintainer's machine only,
see below). The 106 `scripts/check-*.mjs` gates and the `.spike/` probes are maintainer-machine local assets (`.gitignore` excludes `scripts/` and `.spike/`), not distributed with the repository and run on the maintainer's machine at release time; a public clone can run only `typecheck`, `build`, `bundle` and `watch` out of the box.
The Host reads plugin bundles into memory at startup (`initialBundleSnapshot`: it stats mtime/ctime/size into a
revision, then reads the bytes; the response carries `Cache-Control: public, max-age=31536000, immutable`), so a
**client-only** change (`src/client/**`) behaves exactly the same way: a browser refresh — `Ctrl+Shift+R`
included — only re-fetches the bytes captured at startup, under the same `rev`. How to tell:

1. Each build injects a stamp (`MMDD-HHmm`) into `lib/client.js`, shown at the right of the editor info bar;
2. Restart `dsh web` → refresh the page: **the stamp must change** (if it does not, you are still on the bytes
   captured at startup);
3. For colour issues, read `tok N`: `0` means no grammar matched the extension AND the fallback colorer
   did not take over (the console line next to it names the file).

> The one exception is DSH's own development watcher (`pnpm run dev:web`, via `ClientModuleRegistry.rebuilt`);
> there is no watcher on a plugin user's side and `dsh web --help` has no watch option, so "restart" is the rule.

Self-checks (no host, no DSH, a few seconds each):

```sh
node .spike/client-load-check.mjs # really evaluates the client modules: load-time errors tsc/bundler/other harnesses miss
node .spike/tool-schema-check.mjs # all 5 agent tools: run execute, then validate the result with the RUNTIME's own validator
node .spike/model-check.mjs      # 55 checks: real git output → parsers, diff model, hunk patches, class↔CSS contract
node .spike/reveal-check.mjs     # 5 checks: jump target, landing highlight, repeat jump in one editor
node .spike/fallback-check.mjs   # 12 checks: the fallback colorer colours java/cpp/shell in a real DOM
node .spike/editor-dom-check.mjs # 12 checks: a real CodeMirror in jsdom emits colour spans for java/shell/cpp
node .spike/i18n-check.mjs       # zh/en dictionary consistency: no missing key, no orphan, matching placeholders
node .spike/ref-check.mjs        # 32 cases: assertRef accepts real revision suffixes, rejects every injection surface
node .spike/status-check.mjs     # runs the generated git commands in a real shell to prove exit codes are no longer masked
node .spike/cache-check.mjs      # incremental token cache vs whole-document tokenizing, 9 languages × 8 edit shapes
node .spike/layout-check.mjs     # height chain + scrollbar contract: header rows stay pinned, the bar is wide enough to grab
node .spike/viewstate-check.mjs  # scroll+caret round trip across a remount (stateful scrollTop: tells "restored" from "reset")
node .spike/tabswitch-check.mjs  # real React drives three wirings: both ref-reading ones must fail, reporting must pass
node .spike/letter-check.mjs     # status letters: untracked `?` no longer collides with conflict `U`, plus both render sites
```

`.spike/layout-fixture.html` (generated by `build-fixture.mjs`) is the fixture for
measuring layout in a browser: it mechanically inlines the **host's real slot CSS**
and the **shipped vsc.css**, so after a CSS change you re-run
`node .spike/build-fixture.mjs` and can measure the height chain, the scroll
container and the scrollbar width for real. Pure-CSS defects are invisible to
tsc, to the bundler and to jsdom — this fixture is the only place they reproduce.

`markdown-check.ts` has to be compiled first (it imports a `.tsx`, which Node cannot load):
`npx tsc -p tsconfig.scratch.json && node .spike/build/.spike/markdown-check.js`.

> `.spike/` is git-ignored, so these checks are local only and run in no CI. **Run them before quoting any
> number** rather than copying a figure out of any file — one `model-check` count drifted across the README,
> the local maintenance doc and the review reports as 44 / 48 / 55, while the harness actually prints 55/55
> (its source holds 57 `check(` call sites, 2 of them inside loops and reachable only on failure, which is
> exactly why "57 call sites" and "55 checks run" differ by 2).

The live-host regression is still `npx tsc -p tsconfig.scratch.json && node .spike/build/.spike/p2-router.js`.
Before touching anything for a new DSH release, read the local-only `docs/MAINTENANCE.md` (§2 coupling points, §3 checklist) — it is gitignored, so a clone will not have it. After any change (host half or client half) the mandatory steps are: `pnpm run build` → `node scripts/verify-lib.mjs` (entries present, committed and loadable) → restart `dsh web`; and before committing, run every local gate under `scripts/` (`node scripts/check-*.mjs`, 106 of them at the time of writing, plus `verify-lib.mjs` and the shared TS loader `_ts-hook.mjs`).

## License

MIT © 2026 xiray-xia — see [LICENSE](./LICENSE).

Third-party components bundled in or required by the published package are listed in
[THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).

The `vendor/` helper seed is built from DeepSeek Harness sources (MIT) at tag `dsh-v0.2.3-alpha.3`
with the stock build script; see "Self-built helper" above for the exact procedure and the three
documented deviations (`glibc-ceiling.patch`, `ssh-helper-runtime-deps.patch` and
`pkg-sea-bare-import.patch` in the seed set).