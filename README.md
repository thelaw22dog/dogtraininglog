# Dog Relationship Tracker

A local app for recording interactions involving up to four dogs and keeping training records and reports.

## Run it

1. Open a terminal in this folder.
2. Run `python server.py`.
3. Open `http://127.0.0.1:8765` in your browser. Use the **Reports** page for daily reports and exports.

The app and database are available only on this computer by default. Keep the terminal open while using the app; press `Ctrl+C` to stop it.

On first use, create a local username and password. Existing PC records are assigned to the first regular account; later accounts start with separate, empty records. Passwords are stored as salted hashes, but the local database itself is not encrypted. Accounts do not sync between devices, and there is no offline password reset.

### Administrator account management

Create an administrator from a terminal on the computer that runs the Python app:

1. Run `python server.py --create-admin` from this folder and follow the prompts. The command creates the account in the local database and exits; the password is entered privately and is not stored in the command history.
2. Sign in with that administrator account. If the app is already running, it can remain open.

Administrators can view usernames and account creation dates, disable sign-in, and re-enable accounts from the **Accounts** page. Disabling an account keeps its dog records and immediately signs it out. Administrators cannot disable their own account or another administrator; create another administrator from the local command if needed. The first regular account, not the administrator, claims any existing unassigned PC records. Account management is available only through the local Python app, not the standalone PWA.

## Test from an iPhone on home Wi-Fi

The server is local-only by default. Optional LAN mode uses an unencrypted HTTP connection; do not use it to enter account passwords or on Public Wi-Fi.

1. Connect the computer and iPhone to the same trusted Wi-Fi network.
2. In PowerShell, run `$env:DOG_TRACKER_LAN = "1"` and then `python server.py`.
3. If Windows Firewall prompts, allow Python on **Private networks only**. Do not allow Public networks or set up port forwarding.
4. On the iPhone, open the network address printed by the server, such as `http://192.168.1.25:8765`.
5. At the browser login prompt, enter username `dog` and the PIN printed in the PowerShell window.

The PIN changes each time the server starts. The computer's loopback address remains accessible without a LAN PIN; a local app account is still required. Other devices need both the LAN PIN and a local account. Since account passwords travel over unencrypted HTTP in LAN mode, use the app locally instead. Do not use Public Wi-Fi or port forwarding. Stop the server with `Ctrl+C` when finished. To return to local-only mode in the same PowerShell window, run `Remove-Item Env:DOG_TRACKER_LAN` before starting `python server.py`.

## Use it

- Choose which dog was involved and select an interaction choice, then record whether the moment was friendly or aggressive.
- Aggressive interactions open a comment box; saved comments appear with the interaction.
- Use **Settings** to rename Dog A and Dog B, remove Dog B or any additional dog, add dogs up to four active total, manage interaction choices, and edit the training activity list. Removed dogs stay in past history.
- Each entry is timestamped automatically and shown in the interaction history.
- Interactions and dog names are saved as they are entered in `dogrelationships.sqlite3`.
- Today's overview counts interactions by behavior for the current local date.
- Separate marker rows at the top show each dog's interactions logged today: a star for friendly and a red X for aggressive. Removing an entry also removes its marker.
- Remove an entry if it was logged by mistake.

Use the **Training** page to record training sessions separately from interactions. Choose an activity configured in Settings or select **Other** to enter a custom one. Log who practiced, the outcome, duration, and optional notes; sessions are timestamped, saved in the same storage as interaction records, and can be removed from the training history.

The Training page shows a daily five-star goal: each saved session for the current local date earns one star, up to 100%. Removing a session updates the day's progress, and the daily training TXT report includes the star count and percentage.

The **Reports** page centralizes daily relationship and training text reports, the full training log export, and a combined daily email draft. Reports use your computer's local date and time. Email drafts open in your default email app and are not sent automatically.

## Install as an app on each device

The app includes a Progressive Web App (PWA) shell and stores local accounts and records in that device's browser storage. Accounts and records do not sync between devices; create a separate local account on each device. The app files must be served from an HTTPS static host for iPhone installation; the host serves the app code, not your dog records.

### Publish with GitHub Pages

1. Create a GitHub repository. Before uploading, make sure `dogrelationships.sqlite3` and any exported data backups are excluded; they contain your private records. The `.gitignore` in this folder excludes SQLite database files when using Git, but also check carefully if uploading files through GitHub's website.
2. Upload the static app files to the repository root: `index.html`, `training.html`, `training.js`, `settings.html`, `reports.html`, `login.html`, `create-account.html`, `storage.js`, `pwa-register.js`, `service-worker.js`, `manifest.webmanifest`, `icon.svg`, and `apple-touch-icon.png`. Do not upload `dogrelationships.sqlite3`.
3. In the repository, open **Settings > Pages**, choose **Deploy from a branch**, select the `main` branch and `/(root)` folder, then save.
4. Once GitHub Pages shows the site URL, open it in Safari on the iPhone, tap **Share**, then **Add to Home Screen**.
5. Open the installed app once while online. After the pages have loaded, the app shell can open offline. On each device, use its Reports page to download or restore a JSON backup.

To move the current PC database to the installed app, start the Python app locally, open its Reports page, and download **Data backup**. Open the hosted app on the target device, choose the backup file in **Import a PC backup**, and import it. Import merges records; it does not delete records already on that device.

The original Python app continues to use the SQLite database on the PC. The installed PWA uses separate browser storage on each device. The home-Wi-Fi Python mode is optional and is not required for the PWA.

The database stays in this folder and is not synced or backed up automatically. Keep a copy of the database and exported reports if you need a backup.
