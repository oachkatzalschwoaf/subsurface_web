# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Topside is a mobile web app (PWA) for Subsurface dive logs: it reads and writes the Subsurface git
storage format directly, syncs with the Subsurface cloud or any git server through a small PHP
proxy, imports Garmin FIT files, works offline, and renders share images. GPL-2.0-only, public
repository. Code, comments, commits and README are English; the UI is German and English.

## Commands

Node ≥ 22.12, npm workspaces (`packages/core`, `apps/web`). On Windows PowerShell with a
restrictive execution policy, call `npm.cmd` instead of `npm`.

```bash
npm install
npm test                                       # all Vitest tests (vitest.config.ts: packages/*/test/**/*.test.ts)
npx vitest run packages/core/test/xml.test.ts  # one file
npx vitest run -t "round trip"                 # tests whose name matches
npm run typecheck                              # tsc for core + svelte-check for the web app; must be 0 errors
npm run dev                                    # app on http://localhost:5173 with a built-in git proxy
npm run build                                  # -> apps/web/dist/ (static files + git-proxy.php + .htaccess)
npm run preview -w apps/web                    # the build on http://localhost:4173, with the same git proxy as dev
node scripts/check-login.ts <email> [server]   # read-only cloud login check, asks for the password hidden
```

Local-only tests run against private data and are skipped when it is missing. Paths default to
siblings of the repository; override with `TOPSIDE_REAL_REPO` (clone of a Subsurface cloud repo),
`TOPSIDE_REAL_FITS` (folder of FIT files whose dives are in that repo), `TOPSIDE_REAL_SSRF`
(Subsurface XML export of the same logbook).

Dev-server proxy settings: `TOPSIDE_PROXY_HOSTS` (extra https git hosts, default
github.com,gitlab.com,codeberg.org), `TOPSIDE_PROXY_HTTP_HOSTS` (tests only: local plain-http git
servers such as `127.0.0.1:51234`). App name: `VITE_APP_NAME` in `apps/web/.env` / `.env.local`.

`apps/web/dist/` is tracked in git (deployed by FTP); rebuild after web changes and commit the
result. CI (`.github/workflows/ci.yml`, Node 22, every push) runs `npm ci`, the tests (the
private-data ones skip themselves), the type check and the build, and fails when `apps/web/dist/`
differs from that fresh build.

On Windows, run Vitest from a path with an upper-case drive letter (`W:\…`, not `w:\…`).
With a lower-case one every suite fails with "Cannot read properties of undefined (reading
'config')", because Vitest gets loaded twice under two spellings of the same path.

## Architecture

### packages/core — no DOM, runs in browser and Node

- `subsurface/` — the storage format. `parse.ts` mirrors Subsurface's `core/load-git.cpp`,
  `serialize.ts` mirrors `core/save-git.cpp`, `xml.ts` mirrors `core/save-xml.cpp` /
  `core/parse-xml.cpp`. `docs/format.md` describes the format (there is no official spec).
  Files are `GitTree` = `Map<name, string | GitTree>`; `flattenTree`/`unflattenTree` convert to
  path maps (empty directories as `path/`).
- **Byte-exact round trip is the central invariant**: parse → serialize must reproduce every file
  of a repository written by Subsurface (sources: github.com/subsurface/subsurface, `core/`; FIT
  fields: libdivecomputer `src/garmin_parser.c`). Number formats (`units.ts`: `put_milli`, `lrint`),
  string quoting (`text.ts`), line order, "write only when changed" sample rules and directory
  naming relative to the trip date all follow the C++ code line by line. When changing the
  writer, read the corresponding Subsurface source first.
- Sample model (`model.ts`): carried-over fields (ndl, tts, heartbeat, …) hold full values;
  temperature and tank pressure are set only where a reading exists — this matches Subsurface
  after its `fixup_dc_temp()`.
- `garmin/` — `fit-decode.ts` is an own FIT container decoder (Garmin's FIT SDK is deliberately
  not used: its license is incompatible with the GPL). `fit-import.ts` maps FIT messages to a
  `Dive` following libdivecomputer's `src/garmin_parser.c` (field numbers, alert names and
  severities) and drops repeated alerts like Subsurface's `fixup_dc_events()`. `dive-id.ts`:
  Subsurface's `diveid` = first 32-bit word (LE) of SHA-1 of the FIT file name zero-padded to
  24 bytes; duplicates are found by dive ID or start time within a minute (`findSameDive`).
- `subsurface/edit.ts`, `merge.ts`, `app/drafts.ts` — logbook changes: append dives with
  Subsurface numbering, copy missing dives between logbooks (sites/trips reused or created),
  drafts that describe user input independently of a logbook copy and are applied later.
  `app/presets.ts`: equipment presets (never pressures) and suggestions taken from the logbook
  (cylinder types, suits, buddies); the web app keeps presets in `localStorage` (`lib/gear.ts`).
  `app/edits.ts`: changes to existing dives (field-level, keyed by the dive's start time; also
  pictures and deletion), to sites (by uuid) and to trips (by location + one of its dives), applied to a
  freshly fetched logbook at sync. Deleting keeps the other dive numbers, as Subsurface does. `app/notes.ts`: notes taken before a FIT file
  exists, matched to dives by time, or turned into a dive without samples (model
  "manually added dive", for which Subsurface draws a stand-in profile).
  `app/pictures.ts`: picture references ("Topside/<date time site>/<name>", so Subsurface's
  "Find moved media files" matches the unpacked full export), offsets from Exif, ordering as
  Subsurface's add_picture(). Folder and file names are ASCII (`safeFileName`): Subsurface for
  Windows cannot open other paths. The images stay in IndexedDB (`apps/web/src/lib/media.ts`).
  `clashingPictureNames` renames a pending picture at sync when another device used its name for
  a different picture meanwhile (same dive and moment ±2 s = the same picture, kept once).
  `pictureKey` = the reference from "Topside/" on: the key in IndexedDB and the path on GitHub.
  With a PC folder (`topside.json` in the GitHub repository, shared by all devices, read before
  each sync) references become "<folder>/Topside/…" so Subsurface Desktop finds the clone's files;
  `placePictures` rewrites them at every sync. Subsurface has no media base folder setting, and
  its "Find moved media files" only keeps a per-PC mapping (its `hashes` file).
- `subsurface/gas.ts` — gas use and SAC exactly as Subsurface computes them (real-gas
  compressibility, salinity, surface pressure); the XML export writes `sac` like Subsurface.
  `app/stats.ts` — logbook statistics and the dive search.
- `sync/sync.ts` — isomorphic-git on objects only (no checkout). `fetchLogbook` clones the branch
  tip only (`depth: 1`; the whole history if the server cannot) and reads the tree;
  `inspect()` (`subsurface/inspect.ts`) refuses writing (returns `problems`) unless the tree
  round-trips exactly (a missing empty directory is fine: Subsurface's merge of two states drops
  `02-Filterpresets/`); `SyncError` is in `sync/errors.ts`, so neither needs isomorphic-git;
  `pushLogbook` commits on top of the fetched commit and never force-pushes (a moved remote is a
  `conflict`). `withHeadSymref` works around the Subsurface cloud advertising no `HEAD`, which
  isomorphic-git otherwise rejects. `initRemote` fills an empty branch. `memory-fs.ts` is the
  in-memory fs used in the browser.
- `sync/github.ts` — an own private GitHub repository next to the logbook, over GitHub's REST API
  (CORS, no proxy, no isomorphic-git): pictures on the default branch at the paths the logbook
  references, a copy of the logbook's files on the branch `logbook` (`mirrorFiles`; empty
  directories cannot be stored), single files such as `topside.json` and `logbook.ssrf` with
  `writeTextFile` (blob as its own request, commit only when it differs). Commits go through blobs/trees/commits and a non-forced ref
  update with up to three tries; an empty repository is started with a README via the contents
  API. Never deletes a picture. Tested against `test/helpers/fake-github.ts`.

### apps/web — Svelte 5 (runes) + Vite

- `lib/workspace.svelte.ts` is the app state, all in IndexedDB (`lib/db.ts`): offline copy of the
  logbook, pending draft batches, pending dive/site/trip edits, dive notes and picture metadata
  (`lib/media.ts`). Sync = fetch fresh → apply batches → dive edits → site edits → trip edits →
  one push (retry once on conflict); local mode applies changes directly. Remote operations run
  one after another (`queued`), and a sync forgets only the changes it uploaded. A draft whose
  trip or site vanished meanwhile falls back to one of the same name (`applyDrafts`) instead of
  blocking. `logbook` is parsed once per stored state and never changed; `view` and local
  changes work on `editableCopy()` (shares the samples). The round-trip check is stored with the
  logbook. Pending changes can be discarded one by one on the Data page. Deleting a not yet
  synced dive only drops its draft. Every change of the stored or pending state makes new `view`
  objects, so the edit forms are keyed by the dive's time, the trip's first dive or the site's uuid,
  never by the object, and compare with what they started with: a sync that ends while someone types
  must not empty them.
  GitHub (optional, `github` key in IndexedDB, token included — the user's choice): after each
  sync, also in local mode, `syncGitHubNow()` uploads the referenced pictures not marked
  `onGitHub` (large JPEGs shrunk by `shrinkPicture`, which replaces the device copy too) and
  copies the logbook when its state (commit, or "local <savedAt>") differs from `copied`: its
  files to the branch `logbook`, Subsurface XML to `logbook.ssrf` on the default branch; its
  errors are returned, never thrown, so the logbook sync still counts. `toUpload` (pending
  changes, or `githubBehind`) highlights "Sync" — with "upload at once" off it is the only
  trigger, so small changes do not each become a commit. Then `fetchMissingPictures()` loads every picture the device lacks in
  the background (newest dives first; switch `topside.fetchPictures`); `fetchPicture()` also loads
  one when its dive is shown.
  The app may be open in several tabs. Everything they share (`SHARED_KEYS`) is written with
  `update()` (a change of the stored list in one IndexedDB transaction, `dbUpdate`) or `replace()`,
  never computed from this tab's copy; compare entries by content (`without`), not by identity.
  Each write counts up the key's revision, and `refresh()` reads what other tabs wrote: before
  every change and sync, and when the tab comes to the front.
- `lib/sources.ts` — cloud / own git / local sources, `remoteFor()` builds the remote incl. the
  proxy URL, password-manager helpers. Secrets stay in memory; nothing writes them to storage
  (only the GitHub token for pictures is stored, see above).
- `lib/git.ts` — the sync functions of core, loaded on first use from `lib/git-load.ts`
  (isomorphic-git, Buffer polyfill, in-memory fs), so they stay out of the start bundle. Never
  import `fetchLogbook` and the like from `@topside/core` in the web app directly; core is marked
  `sideEffects: false` so the bundler can leave the sync code out. The share editor, map and
  statistics pages are loaded with `import()` as well.
- `components/` — `DiveChart` draws depth/temperature/heart rate as separate panels on one time
  axis (no dual axes), pictures taken during the dive as thumbnails above the profile (previews
  and the viewer come from `DivePictures` via `bind:previews` / `bind:this`), and zooms (wheel,
  two fingers) and pans (mouse drag, two fingers); one finger still scrubs. The zoom is kept with
  its dive in `$state.raw` (a deep `$state` would hold a proxy that never equals the prop). `DetailsFields` is the one form for new dives, notes and edits. Routing is
  hash-based (`#/dive/<when>`, `#/edit/<when>`, `#/share/<when>`, `#/site/<uuid>`,
  `#/trip/<first when>`, `#/stats`, `#/map`); from 900 px width the log shows list and dive side by
  side. `MapPage` loads Leaflet on demand and shows one flag per dive site with a position (dives
  store no position of their own; FIT entry/exit points go into the site at import); popups are
  built from DOM nodes, never HTML strings. Tiles: OpenStreetMap only (Esri imagery needs a licence).
- `lib/share-render.ts` — canvas share image. Every field is its own block in a relative layout
  (`title`, `subtitle`, `graph`, `stat:<id>`); sizes scale with `min(W, H) / 1080`. Editor
  settings live in `localStorage` (`topside.share`, `version: 2`; older ones are converted).
  The numbers `photo…` and the mark in the profile belong to the moment the background photo was
  taken (`pictureTime` for the dive's pictures, `takenAt` for a chosen file, `momentInDive`); they
  exist only while that photo is shown, so `relayout()` lays out just the available numbers.
  Fonts come from Fontsource and must be SIL OFL. The icons in front of the numbers are own SVG
  paths (`ICONS`, 24 × 24 grid) drawn with `Path2D`, not an icon library.
- `lib/i18n.ts` — `en` defines the keys, `de` is typed by it; add every string to both. Language =
  choice stored in `localStorage` (`topside.lang`), else the first system language the UI has,
  else English. `t` and `locale` are live bindings that `setLanguage()` replaces; `App.svelte`
  re-renders everything in a `{#key}` block, so read them at render time (component setup is fine,
  module-level constants are not — `format.ts` caches its formatters per locale).
- `help.html` + `src/help/` — the help page, a second Vite entry (`vite.config.ts`). Every
  `<section id>` holds one `<article lang="de|en">` per language; `help.ts` shows one language
  (same `topside.lang` choice as the app) and filters by search. The header's ? links to
  `help.html#<section>` for the current route (`helpSection` in `App.svelte`). Keep the help in
  step with UI changes and quote button labels as they are in `i18n.ts`.
- `pwa.ts` — Vite plugin (runs after Vite's HTML plugin) that generates `manifest.webmanifest`
  (with `VITE_APP_NAME`) and `sw.js` caching the build including `help.html` (its text and the
  icons go into the cache version); `git-proxy.php` is never cached. Pages: network first, but
  after 3 s the cached copy answers. The previous cache version is kept (an open page may still
  load its lazy chunks), older ones are deleted. A new `sw.js` takes over at once (`skipWaiting`,
  `clients.claim`), but there is no update notice: a running page keeps its version until it is
  reloaded (an installed app on Android until it is restarted). `.htaccess` sends
  `Cache-Control: no-cache` for the pages, `sw.js` and the manifest.
- UI conventions in `App.svelte`: results and errors go through `run()` into the toast bar at the
  bottom (cleared on a route change); full-screen overlays are `<dialog>`s with `use:overlay`
  (`lib/overlay.ts`), which adds a history entry so the phone's back button closes them. The
  "New" page keeps its input in IndexedDB (`workspace.saveAddInput`) until it is uploaded.

### Git proxy

Browsers cannot reach the Subsurface cloud (no CORS), so `apps/web/public/git-proxy.php` forwards
git smart-HTTP (`git-proxy.php/<host>/<path>`). Only the Subsurface cloud hosts plus hosts listed
in `git-proxy.config.php` (see `.example.php`, never committed), and only the three git
endpoints; disallowed hosts get 421. The Vite dev server has the same proxy in `vite.config.ts` —
keep both allowlists in sync. `public/.htaccess` sets a strict CSP (no inline styles, images from
`self`/`blob:`/`data:`, map tiles from `tile.openstreetmap.org`, `connect-src` also
`https://api.github.com`), `Referrer-Policy: no-referrer`
(the tile layer sends `strict-origin`, as OpenStreetMap asks for a referrer), passes the
Authorization header to PHP and enables `AcceptPathInfo`.

## Rules

- No private data in the repository: no `.ssrf` or `.fit` files or copies of a real logbook, no
  names of people (buddies, divemasters) and no account e-mails — also not in docs, screenshots or
  test expectations. Dive sites in the README screenshots are fine. Fixtures are synthetic
  (`packages/core/test/fixtures/sample-repo.ts`, `test/helpers/fit-builder.ts`).
- Tests read real repositories from the git object store (`test/helpers/git-tree.ts`), not the
  checkout: `core.autocrlf` would otherwise change line endings.
- Sync tests run against a local `git http-backend` server with Basic auth whose `HEAD` points
  nowhere, like the cloud (`test/helpers/git-server.ts`).
- The XML export writes the computed `sac` like Subsurface; `otu`/`cns` need Subsurface's deco
  model and are left out. The local XML test compares against a real Subsurface export line by
  line with only those two removed.
- There are no browser tests in the repository; UI changes are checked by hand or with ad-hoc
  headless-browser scripts.
- TypeScript is strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` in core).
  Imports use `.ts` extensions. Avoid TS-only runtime syntax such as parameter properties: scripts
  run with Node's built-in type stripping.
