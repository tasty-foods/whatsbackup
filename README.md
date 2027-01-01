# WhatsBackUp

**Version 2.23.0** · Large libraries load in smaller batches. Source filters, selection and local search reuse work while your archive is unchanged. Routine tray notices are silent. **Settings → AI & search → Background workload → Quiet** groups those notices during busy periods. Important alerts still follow your notification settings.

Hover over a file icon in List view or a search result to see a larger preview. Video tiles load still frames near the visible area and only start muted playback after an intentional hover. Document previews use supported files and existing transcripts. Other files show the available details. **Esc** dismisses the preview.

With Keyphone photo imports enabled, Windows folder notifications trigger checks for new USB and Bluetooth photos. A safety scan runs every three minutes in case Windows misses a change. If watching is unavailable, the app checks every 20 seconds. Existing backup schedules stay in place.

**Version 2.22.0** · In **Contacts**, use the source filters to compare original cards. Your main Google account supplies preferred names and is the default destination. **Auto-fix** selects up to 50 existing cards at a time for review. The name and at least one phone number or email must agree. Saving only appends missing details. Choose **Compare & sync** for new cards or another destination.

Choose **ControlGrid OS → Connect team** and sign in to compare office contacts. The team directory is read only in WhatsBackUp and never supplies fields to automatic copies, SMS or Google updates. An exact number or email can show a possible office match. Review it in the original record. **Contacts → History** shows up to 500 local changes and contact offers starting with this release.

**Version 2.21.0** · Choose **Share** on a Search result, in the Library or in a file preview. For several originals, select them and choose **Share** above the results. Choose **Keyphone via Bluetooth**, check the phone and file names, then choose **Send**. Accept on your phone if prompted. The phone must support Bluetooth file reception and the selected file type. Each file is sent separately and a failed or stopped transfer ends the batch.

**Windows Share** opens the Windows picker. **WhatsApp Web** and **Email** copy the originals and open the destination for you to choose a recipient and paste with **Ctrl+V**. Use **Copy for attachment** for another chat or email app. For pCloud copies, review access and expiry before creating a link.

**Contacts** · Compare contacts from Google accounts, WhatsApp and Keyphone. Review additions to either Google account or group matching contacts on this PC. See [contact setup and source ownership](GOOGLE_SETUP.md#google-contacts).

Open **Search → People in photos → Scan photos on this PC**. Name a face, then review **Possible matches**. Search for a name or try “Sam sitting”. The scanner estimates sitting or standing when the body is visible. Correct the pose or add searchable details in the photo. Only confirmed names count. To tag someone the scanner missed, open the picture and choose **Name people in this photo**. The local index stays out of archive backups. **Erase face data** removes it and stops the scan.

Use **Settings → Sources & imports → Check connections now** to check saved sign-ins and folders without starting an import. The phone photo check covers the local backup folder. A change of account in Gmail, Google Drive or Dropbox requires reconnecting before imports continue.

New media with identical bytes can share one Library file across sources, even when names differ. A source may need to download a file to compare it. Under **Clean up → Before import → Import settings**, the local filter skips common system files, Office lock files and unfinished downloads from Gmail and cloud drives. Use **Clean up → Skipped** to request a copy from the source. AI screening is optional. After an import, Home shows files worth reviewing. The background review leaves originals in place.

In **Clean up**, filter the waiting list or review suggestions under **After import**. Choose **Move to Trash** on one file or select all matches. The Library also offers **Select files → Move to Trash**. This moves WhatsBackUp’s saved copies, including its managed backups. Use **Undo** or **Clean up → Trash → Restore** to bring them back. **Delete forever** permanently removes selected copies in Trash.

Choose an archive folder, then link WhatsApp now or later. Search opens with recent files. In Library, use **Files & audio** for documents and recordings. **Show original message** opens a matching saved WhatsApp message. **Back** (Alt + Left) returns to your last view. The website lets visitors try these paths with fictional data.

**[Search](https://whatsbackup.cc/faq.html#ask-ai)** opens by default. Type to search your PC or paste a picture to compare it with saved images. Try “Find the WhatsBackUp logo and check Google Photos and pCloud.” You can also create a saved Library view or review a suggested setting change before confirming it.

Find an unindexed attachment through its name, caption or nearby conversation. Optional AI can [check resized pictures](https://whatsbackup.cc/faq.html#picture-search) in batches of up to eight. Review the match, crop or isolate a logo, and copy it or save a PNG. **Trace SVG** approximates simple flat colours. The original stays unchanged.

Emerald is the default dark theme. Use [Change colours](https://whatsbackup.cc/faq.html#themes) at the top right to switch to Cobalt, Amethyst, Copper, Light or Match system. Choose your opening screen in **Settings → Appearance** and [Windows notifications](https://whatsbackup.cc/faq.html#notifications) in **Settings → App**.

Version 2.10.0 adds **Contacts**, one searchable list for multiple Google accounts, saved WhatsApp contacts and your Bluetooth phonebook. See each source, compare possible duplicates and review missing contacts before copying them to your preferred Google account. [Connect Google Contacts](GOOGLE_SETUP.md#google-contacts).

**Conversations** brings WhatsApp and Bluetooth texts together. Open **All**, **WhatsApp** or **SMS** at the latest messages. In the Windows app, **Enter** or **Send SMS** immediately sends a text through your paired phone. Carrier charges may apply. WhatsApp stays read-only in Conversations. [Phone setup and contact matching](INSTALL.md#phone-on-windows) explains the delivery ticks, duplicate checks and optional Google Contacts connection.

Home shows WhatsApp and Phone separately, with the location of your media copies. The **Phone** section replaces Keyphone and keeps your existing backups. Review exact duplicates on Home and create [pCloud links](INSTALL.md#pcloud-links) beside the attachment controls.

Version 2.7.1 lets [ChatGPT](CHATGPT.md) inspect a saved photo or crop at full resolution after you approve it on Windows. Search archived messages, documents and transcripts, preview Library files, see chats that may need a reply, or request actions over a private OpenAI tunnel. Access starts off. Imported Keyphone photos count as Library items. SMS searches and backup file names require separate access and approval.

Version 2.6.3 adds **Keyphone** to the Library source list and **Sources & imports**. Turn on photo import to include existing and new KP1 pictures in search, favourites, exports, cloud copies and any AI analysis you have enabled. SMS and other phone files stay local.

Version 2.6.2 adds **Keyphone** to the Windows sidebar. The WhatsBackUp installer includes the KP1 USB and Bluetooth support. The tray app manages it, including while the main window is closed. Keyphone photos can appear in the Library. See [Phone setup and migration](INSTALL.md#phone-on-windows).

Version 2.6.0 introduced **Ask anything**, now **Search**. Search filenames,
captions, messages, photo and video descriptions, document text, voice-note
transcripts, topics, chats, albums and people together. Optional AI interprets
multilingual requests and answers questions with numbered sources. The microphone
needs a speech provider. Set up providers and a budget in **Settings → AI & search**.
Provider charges may apply.

Version 2.5.2 adds optional **Yiddish Tools** transcription. In **Settings →
AI & search**, enable voice transcription with OpenAI or Groq and save your
Yiddish Tools API key. New voice notes detected as Yiddish go to Yiddish
Tools for a second pass. The result appears in Conversations, the player and
search. Open a previously transcribed voice note and choose **Transcribe as
Yiddish** to correct a missed detection. Existing notes are never bulk resent
when you add a key. Removing the key disables new submissions.

Your team’s plan or credits apply separately from the monthly AI budget.
Recordings and transcripts are saved in your team’s Yiddish Tools library.
Review [training preferences](https://yiddish.tools/privacy) before enabling
this option. Training is on by default.

Version 2.5.1 adds **What’s new** in the sidebar and puts **Documents & files**
inside Library. Cloud copies can use subject folders and descriptive filenames
drawn from saved descriptions, document text, captions and transcripts. Files
without an identifiable subject go in **To identify**. In **Storage & copies**,
choose **Preview existing files** to review the paths before applying or undoing
moves. The original archive filenames remain available in the file details.

Version 2.4.6 uses less memory in the system tray. After 30 seconds hidden or
minimized, the idle dashboard closes and restores your browsing view when you
reopen it. Capture, notifications and scheduled work continue. The app also
releases idle file readers and checks new cloud copies without rescanning the
whole archive after every capture.

Version 2.4.5 shows PDF pages, spreadsheet cells and document contents directly in
Documents & files. Open a PDF at fit width, zoom or scroll through its pages, or
switch worksheets in a workbook. Recordings with saved transcripts show an excerpt
on the card and the complete text alongside playback.

Version 2.4.4 makes the archive easier to browse. Home shows recent files, the Library
has visible sorting and display controls, and chat search finds people by name.
The Windows app, system tray and installer share the new WhatsBackUp monogram.

Version 2.4.3 makes the automatic Google Photos import work: it now signs in
and reads the library the same way the Gemini import does, and a failed run is
tried again the next day instead of never. See [AUDIT.md](AUDIT.md).

Version 2.4.2 can keep a daily copy of your conversations and the archive
index in the cloud folder, imports a chat's history much further back, lets
you transcribe a single voice note by hand, and adds one **AI strength**
choice (Light, Balanced, Strong) for OpenAI Auto. The chat list opens on the
most recent chat. See [AUDIT.md](AUDIT.md).

Version 2.4.1 makes large archives fast and safer. The engine no longer
freezes for seconds on the chat list and AI coverage polls, two photos sent
together to a group no longer overwrite each other, and "Remove sample images"
can no longer empty the index. The Library, Search & ask and the media viewer
are tidier. See [AUDIT.md](AUDIT.md).

Version 2.4.0 adds **Auto** model selection within OpenAI. It chooses available
models by task and budget, keeps the manual choice for later, and records
standalone search/test usage including paid failures. See [AI_MODELS.md](AI_MODELS.md).

Version 2.3.0 adds a searchable live OpenAI model catalogue, safe model testing
before switching, modern Responses API support, and compatibility controls for
legacy endpoints and reasoning effort. See [AI_MODELS.md](AI_MODELS.md).

Version 2.2.0 adds a Documents & files workspace, read-only Gmail attachment
imports, the official Google Photos Picker, Google Takeout folder imports,
source/month/type cloud folders with preview and undo, and full-file duplicate
checks with reversible cleanup. Google connections require a real desktop OAuth
client; see [GOOGLE_SETUP.md](GOOGLE_SETUP.md). No shared credentials are bundled.

A Windows desktop app that saves every photo, video and message from your WhatsApp — to a local folder, and to a cloud folder if you point it at one.

The 2.0 release makes the archive understood rather than just stored. The AI reads photos, documents and (optionally) voice notes, follows each conversation into **Topics** with decisions and keywords, finds the versions of one thing that were sent and suggests the **Final** to keep (keeping copies the file into a `Finals` folder, nothing is deleted), and answers questions over the whole archive with cited sources in **Search & ask**. Search runs from every angle at once: full-text over messages with stemming and date/kind/direction filters, AI labels, vectors for search by meaning, topics, chats and people. Contacts and chats are now persisted and kept in sync with a catch-up pass on connect and every twenty minutes. The 1.6.0 workspace underneath is kept whole: photo details, document text, sampled video scenes, favourites, saved searches, selected-file ZIP exports and persistent appearance preferences. Personal organisation lives in `data/library.json`; display choices live in `data/settings.json`.

For installing and using it, see **[INSTALL.md](INSTALL.md)**. This file is about how it's built.

In 2.1.1, selected files and previews offer **Open folder**, **Copy path**,
**Copy for attachment** and **Copy file link**. Attachment copying uses the
Windows file clipboard, so Ctrl+V can attach the original in an app that accepts
files. File links use the existing storage path; they are not public pCloud share
links. The preview lists separate archive and cloud-drive copies. Files stored
only on the mounted cloud drive are identified explicitly.

The [desktop audit](AUDIT.md) records the reviewed flows, shipped changes and remaining product limits. Other features include ChatGPT and Gemini image imports (`src/chatgpt/`, `src/gemini/`), Google Photos imports (`src/google-photos/`), media copy verification (`src/backup.js`), reversible cleanup (`src/cleanup/`), and opt-in status scheduling (`src/status/`). Import summaries are persisted in `data/*-import.json`. Run `npm test` for regression checks.

### Google Photos

**Settings → Sources → Google Photos** connects a separate browser profile in
`<appHome>/google-photos-session`. The person signs in themselves. Import now
walks the main timeline, collecting each viewport before the virtual grid
recycles it, and downloads photos and videos using the website's Download
action. Stable photo IDs and SHA-256 file hashes avoid repeat imports; duplicate
aliases live in `data/googlephotos-seen.json`. Originals enter the existing
media index, AI queue and cloud-copy sweep. Videos are kept in the local video
folder and served through the existing fallback, even when cloud storage is
configured. Automatic scans are off by default; intervals are 1–168 hours.

Stop import closes the scan browser and retains completed downloads. A later
scan starts at the top and skips saved items. Every attempt, including stops
and failures, persists an import summary. Google photo-label dates are used
when readable; otherwise the gallery uses the import date. Original file bytes
and embedded metadata are preserved. Archive, Locked Folder, trash and media
only in shared albums are outside the main timeline and are not imported.

Google removed full-library access from its Library API in its
[2025 API changes](https://developers.googleblog.com/google-photos-picker-api-launch-and-library-api-updates/); the Picker
requires manual selections. This connector depends on the Google Photos web
interface, so sign-in restrictions or website changes can interrupt it. It does
not upload or propagate deletions. ZIP/motion-photo bundle downloads and unknown
file types are reported as failures, rather than saved as thumbnail substitutes.
For a complete bulk export, Google Takeout remains Google's supported route.

---

## How it works

```
Electron main process  (electron/main.js)
├── window            → loads http://127.0.0.1:8788, which serves public/
├── tray              → live status, quick actions, quit
├── supervision       → restarts the engine with backoff if it dies
├── updates           → electron-updater against GitHub Releases
└── utilityProcess    → the capture engine, its own crash domain
        │
        └── src/index.js
            ├── src/web.js        Express: dashboard + JSON API
            └── src/whatsapp.js   whatsapp-web.js driving its own bundled Chrome
                    │
                    └── media → images/videos/files folders (+ cloud folder)
                        text  → node:sqlite database
```

Two Chromiums ship in the installer: Electron's, which draws the window, and a
pinned Chrome that whatsapp-web.js drives. That's ~150 MB more than reusing
Electron's own — bought deliberately, because whatsapp-web.js expects to launch
and own its browser, and the linked WhatsApp session *is* that browser's profile.

**The Chrome version is pinned** (`tools/fetch-chrome.js`). The session folder is
a Chromium profile; swapping the browser underneath it risks invalidating the
link and forcing everyone to scan a QR code again.

## Data

Nothing writable lives next to the program. Installed, everything is under
`%LOCALAPPDATA%\WhatsBackUp\`:

| Folder | Contents |
|---|---|
| `data\` | `messages.db` (SQLite, incl. the `ai_*` tables), `index.ndjson` (media index), `settings.json`, `library.json` (favourites and saved views) |
| `session\` | the Chromium profile that *is* the WhatsApp link |
| `logs\` | rotating log, capped by the `logMaxMB` setting |
| `media\` | images / videos / files, unless the user chose another folder |

`npm run server` starts the dev server: a throwaway archive in `.dev-home/` on port 8799, WhatsApp link off. Running `node src/index.js` directly without `WB_HOME` still falls back to the project folder. The Electron shell (`npm start`) sets `WB_HOME` to the installed app's data folder even in development, so it shares that archive. Use a separate `WB_HOME` with the server for isolated testing. `src/paths.js` is the switch.

`electron/migrate.js` imports an older install: it refuses to run while the old
copy is alive (a live SQLite `-wal` holds writes the `.db` doesn't have yet),
copies rather than moves, and verifies row and file counts before reporting
success.

## Content search and AI sorting (`src/content/`, `src/ai/`)

Local search and document text indexing work without a key. AI starts off and
uses the provider and budget you choose.

**label** — detailed descriptions, object states and visible text are cached in
`ai_labels`. Photos are resized before a vision request; identical photo bytes
reuse a current label. FFmpeg samples video frames with timestamps for a vision
request. Video audio is not transcribed, and sampling can miss brief scenes.
PDF, Office and text document contents are extracted locally; scanned pages can
be transcribed by the chosen AI provider. Chats send a digest of 30 newest +
30 sampled messages at 200 chars each. Old labels or changed detail settings
may require fresh indexing and additional provider usage.

**Search** — typing searches saved text locally. **Read document text locally**
works without AI. Submitting with AI can send the request and short excerpts
of matching results to the provider. Results can identify a document page or
video timestamp.

**Picture checks** — with AI photo analysis enabled, visual search can send
up to eight previews per batch, each resized to fit within 512 × 512 pixels.
For logo searches, matching filenames or captions can accompany the previews.
**Check more pictures** includes unindexed pictures without text clues.
Unavailable previews are skipped. The search engine lives in `src/find/` and
the interface in `public/find.js` and `public/archive-desk.js`.

Expensive decoding runs in bounded worker threads, with one thumbnail lane and
one indexing lane. Quiet/Balanced/Faster controls limit concurrent AI requests.
Indexing can pause and resume across restarts. Paid responses are recorded even
when a later operation fails; the monthly budget stops new batches once reached
(an already-running batch may finish). Changing detail limits invalidates only
the corresponding content profile.

**arrange** — one text-only call over all the labels. Three things keep the
result stable instead of reshuffled on every run:

- existing groups are sent **with their ids**, and the model is asked to move
  items into them rather than invent a fresh taxonomy;
- the user's own corrections are replayed as house rules, and rows with
  `source = 'user'` are re-attached *after* the AI's, so a correction can never
  be undone by a later sort;
- members are referenced by **ordinal index**, never by record id — echoing 400+
  thirty-character ids costs thousands of output tokens and silently truncates.

An album the user renames keeps its old name in `prev_names`, because a model
proposing "Equipment & repairs" means the album now called "Machine repairs";
without the alias the arrange builds a second album and strands the first.

**Providers** are two adapters: Anthropic via `@anthropic-ai/sdk`, and
OpenAI-compatible via plain `fetch` — which covers OpenAI, Gemini's `/v1beta/openai`
shim, OpenRouter, Groq, Ollama and LM Studio. Presets are data in `presets.js`.

**Capabilities are probed, not tabled** (`probe.js`). A hardcoded `vision: true`
is wrong the moment someone types a model name: Ollama accepts `response_format`
and ignores it, a gateway can route to a text-only model and drop image parts.
Test connection asks three separate questions — reachable, honours JSON, sees an
8×8 red PNG — and the runner remembers a "no" so it skips the photos instead of
failing several hundred charged calls. No `minItems`/`maxItems` in any schema;
OpenAI's strict mode rejects them, so group-size rules live in the prompt and are
enforced in `arrange.validate()`.

The key is encrypted with Electron `safeStorage` (Windows DPAPI), stored as
ciphertext in settings.json, and handed to the engine in memory over `parentPort`.
It is stripped from `/api/settings` and the diagnostic report. The engine's
`utilityProcess` runs with `--use-system-ca` — without it, Node's bundled roots
fail on any machine with TLS inspection and the first call dies as "fetch failed".

`demo` is a real preset: a local fake provider that labels and groups with no key
and no cost, for seeing what sorting looks like before paying for it. In 2.0 it
also fakes transcripts, topics, vectors and finals judgements, so every screen
can be exercised offline (`tools/seed-dev.js` builds an archive for exactly that).

### Understanding, topics, finals and search from every angle (2.0)

The runner (`src/ai/index.js`) now drains one queue of typed jobs — image,
video, document, audio, chat, topic, finals, embed — picking the provider in
the chain that can do each one (`capabilities()`: vision, audio, embeddings are
probed per preset) and booking every paid reply through `onUsage` the moment it
arrives. A second pass ten minutes after a kick judges the version sets and
makes the vectors, so the first pass stays cheap.

- **Transcribe** (`provider.transcribe`, `label.labelAudio`) — voice notes and
  audio go to `/audio/transcriptions` (Groq's whisper is free, OpenAI's is not);
  off by default, `aiTranscribeAudio`. The transcript is indexed and shown under
  the bubble.
- **Documents** (`src/ai/extract.js` for tests; the content worker in the app) —
  text comes out locally, scanned pages through vision; the label carries
  *facts*: title, type, parties, dates, amounts, references.
- **Topics** (`src/ai/topics.js`) — each chat is read in windows from a cursor
  (`ai_topic_cursor`), so a rerun only reads what is new. Topics are bounded to
  the messages the model was shown (`validate`), then arranged into themes
  (`ai_groups.kind = 'topic'`) once there are enough of them.
- **Finals** (`src/ai/finals.js`) — candidate sets are clustered without AI:
  dHash fingerprints (`src/imaging.js`, or the shell's `nativeImage`), alike
  captions or labels, same chat and kind, 72 hours. The model judges the set
  with the chat around it; the suggestion is stored in `finals_sets`, the
  person's decision in `finals_marks`. Keep copies the file to `Finals` under the
  media and cloud roots with a readable name; nothing is ever deleted or moved.
- **Vectors** (`src/ai/embed.js`) — labels, transcripts, topics and chat
  summaries are embedded (`ai_embeddings`) when a provider can; search by
  meaning is a cosine scan in memory and is skipped silently without a key.
- **Search** (`src/search.js`) — one query is parsed for dates ("last month",
  "in March"), kinds ("invoices", "voice notes"), direction ("sent") and chat
  ("with Lotte"); the rest hits FTS5 over messages with stemming (AND, with an
  any-word fallback for questions), the label index, the vectors, topics, chats
  and contacts, and comes back as one ranked answer per group.
- **Ask** (`src/ai/ask.js`) — the same retrieval, then one text call with the
  sources numbered; the answer cites them and the UI opens each one in place.

**Sync** (`src/whatsapp.js`, `src/contacts.js`, `src/messages.js`) — contacts
and chats are persisted tables, not a cache; lid→phone pairs are learned from
the client so group authors resolve to names; a catch-up pass on connect and
every 20 minutes walks each chat from its last synced message, and edits and
revocations are recorded rather than lost. The dashboard offers a catch-up and
a per-chat sync by hand.

## Building

```bash
npm install
npm run dist          # icons, Chrome, Keyphone, OpenAI tunnel client and Windows installer
```

`npm run release` does the same and publishes to GitHub Releases (needs `GH_TOKEN`).

For a manually published release, run `npm run verify-release` after building.
Publish the installer, its `.exe.blockmap`, and `latest.yml` together in a stable
GitHub release. Keep it as a draft until all three uploads finish, then mark it
as latest. A locally built installer alone does not update the public feed.

Installed copies check on startup and every four hours when automatic checks
are enabled, retry network failures after 15 minutes, and also support manual
checks from the header, Settings → App, or the tray. A ready update can be
installed immediately or on a full quit; closing to the tray is not quitting.
Desktop updater diagnostics are saved under `<appHome>/logs/updates.log`.

- `npm start` — run the desktop app from source
- `npm run server` — the dev server on port 8799 with the throwaway `.dev-home/` archive (no Electron, no WhatsApp link)
- `npm run icons` — regenerate app and tray icons
- `npm run test:mcp` — test MCP search, tools, permissions and lifecycle on temporary archives
- `npm run test:mcp:windows` — exercise the real tunnel runtime against a loopback fixture, plus Electron with a synthetic KP1
- `node tools/seed-dev.js && node tools/dev-server.js` — a throwaway archive
  under `.dev-home/` (photos with three versions of one advert, a PDF, a Word
  file, a voice note, a group chat) served on port 8799 with the WhatsApp link
  disabled and the `demo` provider on, for working on the dashboard and the AI
  passes without touching a real archive. The `dev` entry in
  `.claude/launch.json` starts the same thing.

## Website (`docs/`)

[whatsbackup.cc](https://whatsbackup.cc/) uses static files in `docs/` on
`master`, served by GitHub Pages. No build step is needed. The download page
links to a specific Windows installer even without JavaScript. A GitHub release
lookup can update that link when a newer stable installer is available.

```bash
node tools/serve-site.js     # preview at http://127.0.0.1:4321
node --test tests/site.test.cjs
node --test tests/site-demo.test.cjs
```

The homepage is a browser-only, clickable sample archive. `docs/assets/demo.js`
owns fictional files and local interaction state; it does not call the installed
app, an AI provider or any account connection. `demo.css` follows the existing
desktop colours. Keep every route reachable with a keyboard and on small screens.
Use `website-direction.md` for the scope and review record. The generated sample
photo has provenance beside the asset. Review-style cards are explicitly
illustrative use cases, with no customer identity or rating structured data.
The Contact page invites actual feedback; publishing a person's words requires
their permission.

Keep the version in `index.html`, `download.html` and `llms.txt` aligned with
`package.json`. Check the installer URL and release notes together. Update the
help and privacy pages whenever a feature changes what leaves the PC.

`docs/` is deliberately outside the electron-builder `files` list, so none of it
ships inside the installer.

## When WhatsApp breaks it

It will. WhatsApp ships changes to its web client without notice, and this app
reaches into that client's internals. In July 2026 they renamed the serialized
field on message ids, and both `getChats()` and `downloadMedia()` in
whatsapp-web.js started throwing a minified `r` — capture died silently for a
month before anyone noticed.

Three things came out of that, and they're the parts to understand before
changing `src/whatsapp.js`:

- **`msgKey(msg)`** resolves a message id by *shape* rather than by field name,
  so the next rename doesn't break it.
- **`downloadMediaByKey()`** replaces the library's `downloadMedia()`, which
  looks messages up by the field that no longer exists.
- **`listChatsTolerant()`** reads the chat list directly and skips chats it
  can't parse, instead of `getChats()` failing whole-hog on one bad chat.

And the safety net: the engine counts consecutive live download failures. Three
in a row and the tray goes amber, a notification fires, and the dashboard shows
a banner. Silent failure was the actual bug — not the missing fix.

To debug the next one, set `WA_DEBUG_PORT=9222` and attach to the WhatsApp page
with any CDP client; `msg.mediaData.mediaStage` and the real (unminified) error
names are usually enough to find what moved.
