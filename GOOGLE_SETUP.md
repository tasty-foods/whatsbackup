# Connect Gmail, Photos, Drive, Dropbox and pCloud

One Google Desktop OAuth client can serve all Google connections. Each source asks for
its own permission and stores separate encrypted authorization in Windows.

1. Create or select a project in [Google Cloud](https://console.cloud.google.com/).
   Enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com), [Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com), [Google Photos Picker API](https://console.cloud.google.com/apis/library/photospicker.googleapis.com)
   and [People API](https://console.cloud.google.com/apis/library/people.googleapis.com) for contacts
   as needed.
2. Configure the Google OAuth consent screen. If the project is in Testing,
   add your Google account as a test user. External apps in Testing get
   [seven-day refresh tokens](https://developers.google.com/identity/protocols/oauth2)
   for these permissions. Check **Audience** if sign-in recurs weekly.
   Google or your organization may need to approve the requested scopes.
3. Create an OAuth client of type **Desktop app**. In WhatsBackUp, open
   **Settings → Sources → Google connection setup**, paste its client ID and
   optional client secret, and choose **Save Google client**. Credentials are
   encrypted with Windows secure storage and omitted from HTTP settings and diagnostics.
4. Choose **Connect Gmail**, **Connect Google Drive** or **Connect Picker**. Complete sign-in in
   your normal browser. The local callback returns authorization without your password.
5. For Gmail, choose a frequency under **Check for new mail**. A new sign-in
   then starts a scan automatically. Use **Import attachments** for a manual run.
   The default search is `has:attachment`. Enter `*` to check every regular
   email for inline-only images too. This can take much longer. Gmail excludes
   spam and trash by default. Check the attachment size limit in Sources.
6. For Google Photos, expand **Choose photos manually with Google Picker**,
   finish selecting items in Google, then choose **Import selection**.

Gmail uses read-only permission. It copies file attachments and embedded media
parts, including documents, photos, videos and other files. It does not modify
mail, follow external image trackers, or download files merely linked from an email.
Completed attachments remain saved when an import is stopped. Later passes skip
verified duplicates and retain their message provenance.

### Review imports

Turn on **Clean up → Review imports → Check before importing** for automatic screening.
The first pass learns from recurring Gmail graphics on this PC. Some small inline
trackers and recognized signature graphics can be skipped before fetching their bytes.
When an email already includes the image, those bytes arrive with the message.
Other new files need a temporary copy for deduplication and inspection.

Automatic image analysis can send a resized preview to your provider under the existing
AI settings and monthly cap, including for a file that later gets skipped. Supported
document checks run locally. When AI is unavailable the app uses local evidence.
It keeps routine files, skips obvious junk and holds uncertain candidates for review.
Files you select explicitly with Picker bypass screening.

**Skipped imports** lets you keep a staged copy or queue the original from its source.
The source must still be connected and have the same item. Skipped and pending files
stay out of the Library and its cloud backup. Turning off screening keeps prior decisions.

With screening off, use **Clean up → Review imports** to check new Gmail decorations, old signatures,
newsletters, flyers and offers. Tiny tracking images and obvious inline logos
can be held locally before cloud backup and AI analysis. Turn this off in the
same view. Older files remain in the Library until you choose **Set aside**.
Suggestions use existing AI descriptions, locally indexed text and file details.
The regular image analysis can suggest a category in the same request.
Preview a file by clicking its thumbnail. **Keep in Library** releases held
items and remembers your choice. **Set aside** is reversible. The original
email and files in the source folders are untouched.

Google Photos Picker grants access only to the selected items, with up to 2,000
items per selection. Google's photo downloads omit location metadata; video
downloads are high-quality transcodes. For original files or a whole-library
archive, use [Google Takeout](https://takeout.google.com/), extract all ZIP parts,
then expand **Import a whole-library export with Google Takeout** in Sources. That path
needs no OAuth client. Neither connection deletes originals from Google.

Official references: [Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app),
[Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes),
[Photos API overview](https://developers.google.com/photos/overview/about),
[Photos downloads](https://developers.google.com/photos/picker/guides/media-items),
[Takeout guide](https://support.google.com/accounts/answer/3024190).

### Automatic photo imports

The [official Google Photos APIs](https://developers.google.com/photos/support/updates)
do not grant continuous access to your entire existing library. In **Sources → Google Photos**,
the experimental timeline importer uses a separate signed-in browser. Choose
**Sign in to timeline** and enable its schedule. It checks the main timeline while the app
runs. Website changes, sign-in challenges or an unreadable timeline can interrupt
scans. Check **Connections** for failures, even if the Picker works.

For a folder already populated by camera sync or an extracted export, use
**Photo folder**. New photos and videos in its subfolders appear under Google
Photos. A folder needs its own sync or export process to get new photos from Google.

## Connected drives

Open **Sources & imports**. Direct connections grant read access to the files
available to the account. Connecting with automatic checks enabled starts an
import. To limit the import to a particular synced folder, use the folder
option instead. The default interval is 15 minutes. WhatsBackUp needs to be
running and the folder needs to be mounted.

- **pCloud**. Choose your mounted pCloud Drive, such as `P:\`. The importer skips
  the app's current and remembered backup folders, the local Library and links
  to other directories. Files imported from pCloud stay on this PC and do not
  get written back to the output folder. Other Library sources still use your
  regular backup settings. Sharing links use a separate pCloud sign-in.
- **Google Drive**. Enable the [Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com)
  on the same Google project. Connect Google Drive and allow read-only access
  (`drive.readonly`). Downloadable shared files are included. Docs, Sheets,
  Slides and Drawings are exported as DOCX, XLSX, PPTX and PNG. Provider export
  limits and file permissions still apply.
- **Dropbox**. Create a Full Dropbox app in the [App Console](https://www.dropbox.com/developers/apps).
  Allow public clients, add the redirect URI `http://localhost:53683/oauth2callback`,
  and enable `account_info.read`, `files.metadata.read` and `files.content.read`.
  Save the app key in Sources, then connect. Never enter an app secret here.

Identical files share an entry in the Library. Use the source filter to find
matches, including files saved first from another account. A different version
of a file is kept separately. Disconnecting leaves imported copies intact.
Text from supported documents can be read on the PC under **AI & search**.
Visual descriptions and OCR use the current AI settings and budget.

In **AI & search → Run**, choose **New Gmail, Photos and drive imports only**
to analyze new photos and videos from these sources within the monthly limit.
This mode leaves WhatsApp conversations and the existing collection alone.
With document text sharing off, imported documents use the local reader and
scanned pages need a separate OCR pass.

## Google Contacts

Open **Contacts → Accounts** in the Windows app. For a shared Google desktop client, enable the **People API** for the project above. Choose **Add Google account** and allow Contacts access in your browser. Repeat for each account. This permission is separate from Gmail and Photos. **Include Gmail suggestions** adds read-only access to Google's Other contacts. Suggestions stay out of the copy selection.

If Google reports **403 org_internal**, your work project only accepts accounts from that organisation. Sign into the personal account in [Google’s personal setup](https://console.cloud.google.com/auth/overview/personal). Choose **Desktop app**, download the JSON and enable the [People API](https://console.cloud.google.com/apis/library/people.googleapis.com) in that project. In **Accounts**, expand the personal Gmail option and choose **Use desktop JSON**. Keep the file private. WhatsBackUp saves the connection using Windows secure storage.

- Choose **Make main** on a verified Google account. It supplies preferred names, the default destination and the destination for optional automatic Keyphone copies. Each source owns its original cards. Choosing a main account transfers nothing.
- Search by name, number or email. Open a contact to see every source, copy it to another account or add a missing number or email. **Compare & sync** compares all saved sources with the Google account under **Save to**. Changing that destination clears the selection and leaves your main account unchanged.
- Select up to 50 contacts, review exactly what will be added and confirm. Check who has access before copying personal details into a work account. Repeat for the second account if needed. Existing names, notes and labels stay in place. Suggestions, duplicates and ambiguous matches stay out of bulk changes.
- In **Review**, open a match and choose **Compare**. Select 2 to 10 records for one person. **Merge on this PC** groups their cards in Contacts. **Separate on this PC** undoes that choice. A changed source can split a local group for review. Local groups do not authorize Google updates or change SMS recipients.
- If all selected cards share a number or email and a single saved destination is clear, **Merge details into** lets you review additions to that Google card. A name alone is insufficient. For duplicates within one account, choose its **Merge & fix** button under **Accounts** and verify the account in Google. Refresh afterwards.
- **Read phonebook** requests Bluetooth contact access. Optional automatic copying starts with the current phonebook and checks for new numbers every 15 minutes while the app runs. It leaves ambiguous or cross-account matches for review.
- Choose **Missing on Keyphone** and **Send to phone** to offer an individual Bluetooth card. Accept it on a handset that supports Object Push and read the phonebook again to check it. WhatsApp contacts are read-only.
- To remove an account, turn off automatic copying to that address and choose **Disconnect**. Contacts already saved stay in Google.
