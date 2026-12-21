# Use WhatsBackUp in ChatGPT

Requires WhatsBackUp 2.7.0 for Windows, or 2.7.1 for full-resolution photos. The app includes the MCP server and OpenAI’s tunnel client. Keep the PC awake and WhatsBackUp running, including in the tray. **Settings → Sources → ChatGPT** imports pictures into your archive. **Settings → ChatGPT access** lets ChatGPT query that archive.

## Connect once

1. In [OpenAI tunnel settings](https://platform.openai.com/settings/organization/tunnels), create a dedicated tunnel for WhatsBackUp. Associate your own ChatGPT workspace and copy the tunnel ID. Creating a tunnel requires Tunnels Read and Manage.
2. In [OpenAI API keys](https://platform.openai.com/settings/organization/api-keys), create a restricted runtime key with Tunnels Read and Use. Keep it private. Enter it directly in WhatsBackUp.
3. Open **Settings → ChatGPT access** in the Windows app. Paste the tunnel ID and key. Choose your permissions, then **Start connection**. Read the Windows prompt. Confirm only if the tunnel is yours and private.
4. Wait for **Tunnel ready**. In [ChatGPT Plugins](https://chatgpt.com/plugins), choose **+ → Add custom MCP server**. Name it **WhatsBackUp**, choose **Tunnel**, then select the same tunnel. Use **No authentication** for the plugin. Access is controlled by the tunnel, with a separate session secret between its local client and WhatsBackUp. Review the warning and tool list, create the private plugin and install it for yourself.
5. Start a new chat. Select **@WhatsBackUp** and ask “What version of WhatsBackUp am I running, and is capture healthy?” Check that **Settings → ChatGPT access** shows a recent `app_overview` call. This confirms a real tool call. Tunnel readiness alone only indicates transport health.

**Use a tunnel only you control.** Everyone allowed to use it can query the same Windows archive. There is no additional per-person login. Do not share the plugin or connect a shared tunnel. Never point a proxy or tunnel at the dashboard port. The app starts a dedicated listener on a separate loopback port and makes an outbound connection. Do not paste keys into chat.

## What to ask

- “Find the quote I received last month. Show me the amount, the exact source and the messages around it.”
- “Which direct chats have an incoming message more than a day old with no later saved reply? Flag possible sync gaps.”
- “Find the voice note about delivery and show its transcript. Use the saved text only.”
- “Show my latest imported Keyphone photos, then star the two I choose.”
- “Find the photo of the label. Use inspect_photo to read the serial number in the bottom right corner.”
- “Compare files saved this week by source. Which ones still need a cloud copy?”
- “Find duplicate photos and show me the candidates before moving anything.”

Local citation links open the original on this PC while WhatsBackUp is running on the same dashboard port. Use the returned ID with `fetch` or `read_content` when reading on another device. Search sees saved content, including any indexed audio and document text. An incomplete archive can miss messages or suggest a reply that was already sent.

## Choose access

**Read only** is the default after connecting. The 23 base tools can read messages, contacts, saved documents and transcripts, image previews, status history, backup progress and more. Results requested by the plugin can reach ChatGPT, including sensitive text in archived content. AI sorting and its document-sharing preference are independent of this permission.

**Allow changes** adds 24 actions. Each requires **Allow once** on the PC, including full-resolution photos, paid AI tasks, exports and scheduling. The prompt expires after 50 seconds. Review the exact arguments. Split large batches into smaller selections. Approve only requests you recognise. AI tasks also need the app’s existing provider permissions and budget. Queued live Status posts may publish at the next slot. Dry-run items can later post if you switch to live mode.

**Photo detail** starts with the saved Library image. With your approval, `inspect_photo` sends one re-encoded photo or a crop at its saved pixel resolution. Camera metadata, including GPS tags, is removed. Everything visible in the selected area can reach ChatGPT. The file on disk stays unchanged. A picture already compressed by WhatsApp cannot regain lost detail.

ChatGPT may resize images for analysis. For small print, ask for a close-up of just that area. Crop coordinates are percentages of the upright image, measured from the top left. Large results that exceed 32 megapixels or 3 MB encoded require a smaller crop. Source files must be supported raster images up to 80 megapixels and 96 MiB. Only the first frame of an animation is used.

**Keyphone** adds backup status and separately approved searches of SMS and file names. With both options on, a fourth phone tool can request a backup or cancel an SMS backup. File searches return names, sizes, dates and the backup source. Private file contents and preview-only photos stay outside MCP. Imported photos are already part of the Library.

Use **Edit access → Reconnect** to change permissions. Refresh the plugin’s tool list in ChatGPT after a change. The server enforces the current permissions even if an old tool list is cached. The encrypted connection resumes with the app. **Disconnect** stops it and removes the stored profile. Disconnect before uninstalling. Revoke the runtime key on OpenAI Platform if you no longer use it. Disconnecting does not undo actions, stop jobs already started or remove prior chat results.

## Tool reference

| Area | Tools |
| --- | --- |
| Find and read | `search`, `fetch`, `read_content`, `preview_media`, `inspect_photo`, `browse_library`, `archive_activity` |
| Conversations | `list_chats`, `search_contacts`, `search_messages`, `read_thread`, `message_context`, `awaiting_reply` |
| Organisation | `list_saved_views`, `set_favorites`, `save_view`, `delete_view`, `list_groups`, `manage_group`, `assign_group`, `list_topics`, `list_finals`, `choose_final`, `review_versions`, `export_local` |
| Indexing and analysis | `ai_status`, `run_ai`, `pause_ai`, `index_documents`, `ask_archive_ai` |
| App and sources | `app_overview`, `source_status`, `run_import`, `whatsapp_sync`, `preferences`, `update_preferences` |
| Copies and cleanup | `backup_status`, `run_backup`, `organize_cloud`, `cleanup_review`, `cleanup_scan`, `cleanup_files`, `archive_maintenance` |
| WhatsApp Status | `status_studio`, `queue_status`, `schedule_status`, `manage_status` |
| Private KP1 backups | `keyphone_status`, `keyphone_sms`, `keyphone_files`, `keyphone_backup` |

Exports save a ZIP or one conversation as JSON Lines under `%LOCALAPPDATA%\WhatsBackUp\data\exports`. Only the export name and counts are returned. The connector has no arbitrary file access, direct messaging, immediate posting, permanent purge, device pairing, account linking or permission changes. Sign-ins, provider keys and sharing settings stay on the PC.

## Troubleshooting

- **Missing tunnel** — Check that the correct workspace is associated and you have Tunnels Read and Use. Your workspace must allow custom MCP servers.
- **Reconnecting** — Verify the tunnel ID, runtime key permissions and outbound HTTPS access. Use Edit access to replace a key. Keep only one client running for that tunnel.
- **Missing actions** — Check the access switches, Windows prompts and ChatGPT workspace permissions. Review a failed or timed-out action in WhatsBackUp before trying again.
- **Developer checks** — Run `npm run test:mcp` for isolated API, storage and permission tests. On Windows, `npm run test:mcp:windows` stages the verified runtime, builds the phone host and runs the real tunnel client against a local mock, then exercises Electron, encrypted storage and the synthetic phone. These checks need no real keys, phone, ChatGPT account or live archive.

See OpenAI’s [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) and [custom MCP server instructions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).
