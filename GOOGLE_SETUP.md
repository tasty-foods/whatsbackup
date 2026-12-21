# Connect Gmail, Google Photos and Google Contacts

One Google Desktop OAuth client can serve all three connections. Each source asks for
its own permission and stores separate encrypted authorization in Windows.

1. Create or select a project in [Google Cloud](https://console.cloud.google.com/).
   Enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com), [Google Photos Picker API](https://console.cloud.google.com/apis/library/photospicker.googleapis.com)
   and [People API](https://console.cloud.google.com/apis/library/people.googleapis.com) for contacts
   as needed.
2. Configure the Google OAuth consent screen. If the project is in Testing,
   add your Google account as a test user. Google or your organization may need
   to approve the requested scopes; a shared public client can require verification.
3. Create an OAuth client of type **Desktop app**. In WhatsBackUp, open
   **Settings → Sources → Google connection setup**, paste its client ID and
   optional client secret, and choose **Save Google client**. Credentials are
   encrypted with Windows secure storage and omitted from HTTP settings and diagnostics.
4. Choose **Connect Gmail** or **Connect Google Photos**. Complete sign-in in
   your normal browser. The app receives authorization through a local callback;
   it does not receive your Google password.
5. For Gmail, choose **Import attachments**, with an optional Gmail search and
   schedule. For Photos, choose **Choose photos**, finish selecting items in
   Google, then **Import selection**.

Gmail uses read-only permission. It copies file attachments and embedded media
parts, including documents, photos, videos and other files. It does not modify
mail, follow external image trackers, or download files merely linked from an email.
Completed attachments remain saved when an import is stopped; later passes skip
verified duplicates and retain their message provenance.

Google Photos Picker grants access only to the selected items, with up to 2,000
items per selection. Google's photo downloads omit location metadata; video
downloads are high-quality transcodes. For original files or a whole-library
archive, use [Google Takeout](https://takeout.google.com/), extract all ZIP parts,
then choose **Import an exported Google Photos folder** in Sources. That path
needs no OAuth client. Neither connection deletes originals from Google.

Official references: [Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app),
[Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes),
[Photos API overview](https://developers.google.com/photos/overview/about),
[Photos downloads](https://developers.google.com/photos/picker/guides/media-items),
[Takeout guide](https://support.google.com/accounts/answer/3024190).

## Google Contacts

Open **Contacts → Accounts** in the Windows app. For a shared Google desktop client, enable the **People API** for the project above. Choose **Add Google account** and allow Contacts access in your browser. Repeat for each account. This permission is separate from Gmail and Photos. **Include Gmail suggestions** adds read-only access to Google's Other contacts. Suggestions stay out of the copy selection.

If Google reports **403 org_internal**, your work project only accepts accounts from that organisation. Sign into the personal account in [Google’s personal setup](https://console.cloud.google.com/auth/overview/personal). Choose **Desktop app**, download the JSON and enable the [People API](https://console.cloud.google.com/apis/library/people.googleapis.com) in that project. In **Accounts**, expand the personal Gmail option and choose **Use desktop JSON**. Keep the file private. WhatsBackUp saves the connection using Windows secure storage.

- Choose **Make main** on a verified Google account to prefer its names and use it as the destination. The combined list stays on this PC. Connecting accounts leaves the originals in place.
- Search by name, number or email. Open a person to see each source. **Review** helps compare matching details. Use **Google Merge & fix** in the correct Google account to review any actual merges.
- Choose **Copy to Google** to see eligible missing contacts. Select up to 50, check the details and destination, then confirm. Only displayed names, numbers and email addresses are copied. The app skips conflicting or already saved contacts.
- **Read phonebook** requests Bluetooth contact access. Optional automatic copying starts with the current phonebook and checks for new numbers every 15 minutes while the app runs. It leaves ambiguous or cross-account matches for review.
- Choose **Missing on phone** and **Send to phone** to offer an individual Bluetooth card. Accept it on a handset that supports Object Push and read the phonebook again to check it. WhatsApp contacts are read-only.
- To remove an account, turn off automatic copying to that address and choose **Disconnect**. Contacts already saved stay in Google.
