# Install and use WhatsBackUp

WhatsBackUp saves WhatsApp messages and media on Windows. It can also import images from ChatGPT and Gemini, import photos and videos from Google Photos, and copy media to a folder managed by pCloud, OneDrive, Dropbox or another cloud client.

## Install

1. Download the **Windows installer** from [GitHub Releases](https://github.com/tasty-foods/whatsbackup/releases/latest).
2. Run the installer on Windows 10 or 11. Node and Chrome are included; administrator access is not required. The installer is unsigned, so Windows may show a publisher warning. Verify that your download came from the release above before deciding to run it.
3. Read the unofficial-client notice, choose a media folder, optionally choose a cloud folder, and decide whether to start with Windows.

## ChatGPT access

Version 2.7.1 includes an optional private MCP server and the Windows tunnel client. Open **Settings → ChatGPT access**. You will need a private OpenAI tunnel and a restricted runtime key. [Follow the setup guide](CHATGPT.md) to connect, choose tools and test the connection. Existing connections keep their tunnel. Refresh the plugin’s tools in ChatGPT after updating.

When connected, anyone allowed to use your tunnel can read archived messages, contacts, indexed text and Library previews. The connection starts off. Changes and Phone backup searches have separate controls. Importing images from a ChatGPT account does not enable this connection.

<a id="keyphone-on-windows"></a>

## Phone on Windows

Open **Phone** in the sidebar. The app keeps existing Keyphone backups. Bluetooth features depend on the phone and the permissions it shares with Windows. You can use Phone even when WhatsApp is disconnected.

- **USB backup**. Connect your phone with a data cable, unlock it and choose **File transfer (MTP)**. Turn on **Automatic USB backup**. WhatsBackUp remembers the linked device. The phone may need File transfer selected again on each connection. The first backup saves all exposed files. Later checks compare the contents and keep new and changed files, including earlier versions. Wait until the check finishes before disconnecting.
- **SMS backup**. Pair your phone in Windows Bluetooth settings, choose **Connect phone**, then pick it from the list. Choose **Back up SMS** and allow message access on your phone. Automatic SMS backup is optional and checks every two minutes.
- **Conversations**. **All** combines SMS and WhatsApp history for matching phone numbers. Choose **SMS** or **WhatsApp** to see just that source. Each view opens at the newest messages. Short codes, unknown senders and ambiguous matches stay separate. The app keeps SMS out of WhatsApp search, cloud copies and AI indexing.
- **Sending a text**. In **All** or **SMS**, check the number next to the text box or use **New SMS**. **Enter** and **Send SMS** send immediately through your Bluetooth phone. Use **Shift + Enter** for a new line. Normal carrier charges may apply, including multiple parts for longer texts. WhatsApp conversations are read-only. ChatGPT cannot send texts.
- **SMS status**. The clock means the phone accepted the text. One tick means it appears in Sent. Two ticks mean the phone reported delivery. Some phones and carriers never provide delivery reports. If the connection drops, check Sent on the phone before trying again. WhatsBackUp does not retry automatically.
- **Contacts**. Open **Contacts → Accounts → Read phonebook** and allow Bluetooth contact access. [Connect Google Contacts](GOOGLE_SETUP.md#google-contacts) to see multiple address books alongside your saved WhatsApp contacts. Choose **Review** to compare possible duplicates. Choose **Send to phone** for a missing contact, then accept the card on a phone that supports Bluetooth Object Push.
- **Send to your phone**. Choose **Share → Keyphone via Bluetooth** on a Search result, Library file or preview. For multiple files, check them first and use **Share** above the selection. Confirm the file names and phone, then accept on the phone if prompted. Your phone needs Bluetooth Object Push and support for the file type. **Stop transfer** cancels the current attempt and skips the rest. Check the phone for files already accepted before trying again.
- **Receive from your phone**. Choose **Receive files** and then share selected files from your phone over Bluetooth. Turn receiving off when you finish.
- **Photo import**. Open **Sources & imports → Phone → Turn on photo import** or use **Phone → Import photos into Library**. This saves copies of existing and new pictures from the USB and Bluetooth backups. The app checks about every 20 seconds while running and skips identical pictures. Choose **Library → Source → Phone** to browse them. Your normal cloud copy and AI settings apply. Turning off import keeps existing Library copies.
- **Local preview only**. With photo import off, you can still show unimported pictures in the Library without uploading them. Open **Phone → All files** to find the original backups.
- **In the background**. Closing the window leaves WhatsBackUp running in the tray. Quit WhatsBackUp to stop all backups. Use its existing Start with Windows setting for automatic launch after sign-in.

The integrated app reads the existing `%LOCALAPPDATA%\KeyphoneDesk` archive in place. Keep the same Windows account to open Windows-protected SMS. Your photo and file copies are ordinary files. SMS, other files and local previews stay out of the Library’s cloud and AI processing. Importing a photo does not schedule a status post. WhatsBackUp uninstall leaves your local backups in place.

If upgrading from standalone Keyphone, exit it before opening this build. Remove the old Keyphone application in Windows Installed apps once you have checked your counts in WhatsBackUp. The old uninstaller turns off local previews. Choose **Local preview only** or enable photo import in WhatsBackUp.

## pCloud links

Select up to 20 backed-up files in Library, or open a photo or file and choose **pCloud link**. For a single file, **Show in pCloud Drive** selects it in Explorer. Right-click it and use pCloud’s sharing menu.

To generate links in WhatsBackUp, register an app in [pCloud My Apps](https://docs.pcloud.com/my_apps/) with access to existing files. Add the redirect address shown in WhatsBackUp (`http://127.0.0.1:48241/pcloud/callback`). Enter the app key, choose **Connect pCloud**, then approve your own account in the browser. Windows encrypts the saved connection. **Disconnect pCloud** forgets it on this PC. Existing shared links remain active until they expire or you disable them in pCloud.

**Shared link** opens a preview page and can request a password and expiry. **Direct link** downloads the original with an expiry chosen by pCloud. Check the selected filenames before choosing **Create link**. Anyone with a working link and any required password can access the file. Copy the generated links and share them yourself. WhatsBackUp checks the existing pCloud file against the archive before requesting its link.

## Storage and identical files

Open **Storage & copies → Save PC space**. Connect pCloud and select **Review PC copies** for a one-time check of the default media folder. After you approve, WhatsBackUp compares files at least seven days old with the pCloud server. Only eligible, verified local copies are moved to the Windows Recycle Bin. They still use disk space there. Check the cloud originals and keep an independent backup before permanently removing anything.

Keep the search index and cached previews on the PC for offline use. Opening a cloud-only original or creating a missing thumbnail requires the drive. Check pCloud for completed uploads before relying on the cloud copy.

Home and Clean up offer exact matches automatically. Review the originals and extra copies before confirming. Only extras with an independent matching original in each location are eligible for this batch. **Set aside** removes the selected duplicates from the Library and cloud folder and keeps recoverable files locally. Restore them under **Clean up**. Only **Delete forever** permanently removes the set-aside files and releases their disk space.

## Save your first items

For an existing installation, use **Check for updates** in the desktop app's
header or **Settings → App**. Wait for **Install [version] and restart**, then
choose it. Your linked accounts, media and settings are kept. Automatic checks
run on startup and every four hours; closing to the tray does not install an
update, while a full quit does. Settings → App shows the last successful check.
If a check fails, choose **Retry update check**; the log folder contains
`updates.log` for diagnosis.

The **Overview** shows your next step and the state of each source.

- **WhatsApp:** choose **Link WhatsApp**. On your phone, open WhatsApp → Settings → Linked devices → Link a device and scan the QR code. New messages and selected media are captured while the app runs. Choose **Import older chats** to retrieve available history; expired media cannot always be recovered.
- **ChatGPT or Gemini:** open **Settings → Sources**, connect the account in the sign-in window, then choose **Import now**. ChatGPT reads conversations before downloading their images. Gemini imports generated images from its Library. You can keep browsing during imports. Turn on the schedule if you want periodic imports.
- **Google Photos:** open **Settings → Sources → Google Photos**, choose **Connect Google Photos**, sign in, then choose **Import now**. Photos and videos from the main timeline are copied into your library and included in cloud-folder backups. Turn on the schedule for periodic imports. Large libraries can take hours; **Stop import** keeps completed files, and another import skips them. This uses Google's website and can stop working when it changes. Archived photos, Locked Folder, trash and media only in shared albums are excluded. Gallery dates fall back to the import date when Google's photo date cannot be read. Original file metadata is preserved. Nothing is uploaded or deleted in Google Photos.

The app depends on these services' web clients. A completed import may still include failed requests; Sources shows failures so you can retry missing items. Previously saved items are skipped.

## Find and organise

In the redesigned workspace, **Library** searches chats, captions and filenames. Source, type, date and other filters narrow the results; **Clear all** removes the filters. Expand **Albums & tags** to explore groups. **Conversations** reads and searches saved WhatsApp message text.

Use the star on a file to add it to **Favourites**. **Save view** keeps your current search, filters and sort order in the sidebar. Choose **Select files**, mark the files you need and use **Export selected** for a ZIP of that selection. **Export view** includes matching files, including videos and documents. Both ZIP options include imported phone pictures and skip local previews. You can access the originals under **Phone → All files**. If a selected file is unavailable, the app explains the problem before starting the download.

Open **Settings → Appearance** for light, dark or system colour, comfortable or compact density, grid/masonry/list layouts and your starting screen. Switch off hover video previews or reduce motion there. These changes save immediately. **Ctrl K** focuses search; **Ctrl ,** opens appearance settings; **Esc** closes a dialog or preview.

AI sorting is optional. In **Settings → AI & search**, enable it, choose a provider, enter your own API key, test the connection and review what will be sent before accepting the notice. Review the estimate and monthly budget before starting. Sorting creates albums and conversation projects and adds image descriptions to search. Your edits to names and assignments are retained. Providers may charge for usage; free tiers have limits. Spare providers can keep sorting going when one reaches a limit.

With sorting on, the AI also understands the rest of the archive. Each option has its own switch in **Settings → AI & search**:

- **Ask anything** is the screen the app opens on. One box searches everything at once: file names, captions, messages, photo and video descriptions, document text, voice-note transcripts, topics, chats, albums and people. Results appear while you type, without AI, and it understands words like "invoices last month", "photos sent" or "with Lotte" in several languages. With AI on, press **Enter**: the AI reads a request in any language, checks the best findings and answers a question with numbered sources; click a source to open it. The microphone button takes a spoken request when a provider in your chain offers speech.
- **Topics** lists what each conversation was about, stretch by stretch, with the decisions made and the people involved. Click a topic to read the chat at that point. The latest topics also sit on the Overview and above each conversation.
- **Finals** shows the places where several versions of one thing were sent — an advert, a quote, a retaken photo — with the AI's suggestion for the one to keep. **Keep this one** copies that file into a `Finals` folder next to your media (and in your cloud folder); nothing is deleted or moved. Any photo, video or document can also be kept from its viewer with **Keep as final**. Kept items carry a ★ in the Library, and the **Finals** filter shows them.
- **Transcribe voice notes** is off until you turn it on. With a provider that offers speech (Groq is free), voice notes and audio files get a transcript under the message and in search.
- **Search by meaning** uses vectors when your provider can make them, so "cake boxes" also finds "packaging for pastries".

Contacts and conversations are kept in step with WhatsApp: a catch-up runs when the link connects and every twenty minutes. **Catch up now** and **Sync contacts** in Settings → Sources run it by hand, and **Sync** at the top of a conversation refreshes that one chat. Chats WhatsApp knows but nothing has been saved for are listed as such.

## Understand your backup

The overview counts media files in your configured cloud folder and checks their sizes. **Back up now** checks again and copies missing or incomplete media when a local original is available. The cloud client performs the upload; check that client to confirm remote completion.

**Message text is stored on this PC.** Conversation backups, AI tasks and ChatGPT access can share text when you enable them. To export a readable copy, use **Settings → What to save → Export full transcript (local HTML)** and keep the export somewhere safe. Media-folder copies do not constitute a database backup.

The app stores settings, message databases and browser sessions under `%LOCALAPPDATA%\WhatsBackUp\`. Media uses the folder you chose. Keep browser sessions private: they contain account login state. Uninstalling preserves your archive.

## Clean up or post statuses

**Clean up** suggests possible copies, small images and similar items. Review them: a suggestion is not proof that a file is disposable. **Set aside selected** is reversible; **Delete selected forever** is permanent.

**Status Studio** is optional and separate from archiving. It posts from your WhatsApp account only after you enable it and turn off dry run. Review the audience, schedule and preview before going live.

## If something needs attention

| What you see | Next step |
|---|---|
| WhatsApp not connected | Follow the overview's linking step, or use Settings → Sources → Reconnect now. |
| Downloads failing | Check the connection and Settings → App → Check for updates. |
| Import incomplete | Read the error in Sources, check sign-in if needed, then Import now to retry. |
| Cloud folder offline | Reconnect your drive or cloud client, then Back up now. |
| Items remain local | Check that the originals exist and the cloud folder is writable. |
| Settings could not save | Read the error, correct the field or restore the connection, then save again. |
| AI cannot see photos | Test the selected provider/model and choose one that supports images. |

Closing the app window normally leaves capture running in the tray. **Quit WhatsBackUp** stops capture, imports and scheduled posts until you open it again.
