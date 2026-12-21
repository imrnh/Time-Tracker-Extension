# GNOME Time Tracker

A small time tracker that lives in the GNOME top bar next to the system status icons. Clicking the sand-timer icon opens a fixed popup panel attached to the icon, like the Quick Settings panel.

The popup contains tabs for tracking, manual entries, reports, projects, and settings. Sessions are saved locally first and backed up to a private GitHub data repository.

Built for Ubuntu 26.04 LTS with GNOME Shell 50 and Wayland.

## What is in the package

One `.deb` package installs both parts:

- **GNOME Shell extension** — top-bar icon, attached popup panel, all pages and controls.
- **Background service** — timer state, local data, reports, GitHub sign-in, backup worker. It has no window. It starts at login as the systemd user service `gnome-time-tracker.service`.

Install output:

```
dist/gnome-time-tracker_0.1.1_all.deb
dist/gnome-shell-time-tracker@local.shell-extension.zip   (optional manual extension artifact)
```

## Install (one click)

1. Double-click `dist/gnome-time-tracker_0.1.1_all.deb` and install it in App Center. Or run:
   ```bash
   sudo apt install ./dist/gnome-time-tracker_0.1.1_all.deb
   ```
2. Log out and log back in once. Use the system menu (top-right) → **Power** icon → **Log Out**, or reboot. Locking the screen or closing the Extensions window does not reload GNOME Shell. GNOME 50 on Wayland reads the extension list only at login.
3. Wait about 10 seconds. At login, systemd starts the background service, and the service enables the extension. Time Tracker then shows in the Extensions app under **System Extensions**.
4. Click the sand-timer icon in the top bar, just left of the Wi-Fi/status group.

If the icon is missing after a real logout and login, run these two commands in a terminal:

```bash
systemctl --user status gnome-time-tracker.service
gnome-extensions info gnome-shell-time-tracker@local
```

The first must show `active (running)`. The second must show `State: ACTIVE`. If the service is not active, check `journalctl --user -u gnome-time-tracker.service -b`.

No terminal or second install is needed after this. To remove both parts, remove `gnome-time-tracker` in App Center or with `sudo apt remove gnome-time-tracker`.

Local data stays at `~/.local/share/gnome-time-tracker/data.json` after removal. Delete that folder yourself if you also want to remove local data.

## GitHub setup (once)

The app signs in through the browser, with no password or access key typed into the app. It uses a GitHub App and GitHub's device flow. You must register the GitHub App once and paste its public **Client ID** into Settings. The Client ID is not a secret. Never put a Client Secret into this app.

1. On GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**.
   Documentation: <https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app>
2. Set any name. For the homepage URL use `https://github.com/`. Set the callback URL to `https://github.com/login/device` if GitHub asks for one. Turn **Webhook → Active** off.
3. Enable **Device Flow**. Copy the **Client ID**. Ignore the Client Secret; the app never uses it.
4. Under **Repository permissions**, set:
   - **Contents**: Read and write
   - **Metadata**: Read-only (already required by GitHub)
   - **Repository creation**: Read and write (if this permission is listed)
5. Choose **Only on this account** and create the app.

Then in Time Tracker:

1. Open the top-bar panel → **Settings**.
2. Paste the Client ID and click **Connect GitHub**.
3. The code is copied to your clipboard and your browser opens at `github.com/login/device`. Sign in, enter the code, and approve.
4. Return to the panel. **Settings** now shows `Connected as @you`.
5. Enter a repository name (default `gnome-time-tracker-data`) and click **Create private repo**.

The app asks GitHub to create a new private data repository under your account, separate from the code repository. If a repository with that name already exists and the app can access it, it connects to it instead, which is how you restore an earlier backup created by this app.

If GitHub does not allow the app to create a personal repository, create a private empty data repository yourself, install the GitHub App on that repository in its GitHub settings, then enter the same repository name in Settings.

You can bake the Client ID into the package so users do not need to paste it:

```bash
GITHUB_CLIENT_ID=Ov23li... make deb
# or put the ID in config/github-client-id before building
```

The default Client ID is stored in `/etc/gnome-time-tracker/github-client-id` inside the package. The service also reads `GNOME_TIME_TRACKER_GITHUB_CLIENT_ID` in development.

## Using the panel

The panel is fixed at 900 × 640 pixels. It is attached below the timer icon, cannot be moved or resized, and closes when you click outside it or press Escape. Tabs stay at the top; the sync state stays at the bottom right.

- **Top bar:** sand-timer icon when stopped; `MM:SS` while running. Minutes never wrap at 60, so 75 minutes shows `75:00`.
- **Timer:** enter a task name, choose a Project and a Task Type, choose `Start from: Now` or an earlier date and time, then press the round play button. Start closes the panel. Click the running time to reopen and stop it.
- **Previous entries:** below the form, a bordered panel with its own scrollbar lists entries for the selected project. Use the small row buttons to edit or delete an entry.
- **Manual Entry:** add a finished session with start and end time, or with start time and duration in minutes.
- **Dashboard:** Daily, Weekly, Monthly, and Yearly totals with previous/next navigation. Shows total time, time by project, and time by task type. Periods use local time, weeks start on Monday, and sessions crossing a boundary count only the seconds inside the period.
- **Projects:** create, select, rename, and remove Projects and their Task Types. A Task Type always belongs to one Project. Removing hides it from pickers but keeps past entries in reports. Projects and Task Types are created here, not in the Timer dropdowns.
- **Settings:** GitHub account, backup repository, sync status, error detail, and disconnect.

Dropdowns show a muted note at the bottom pointing back to Projects. Task Type lists update from the selected Project and clear when the Project changes.

## Backup details

- Local data is saved first in `~/.local/share/gnome-time-tracker/data.json` with owner-only permissions.
- Backups upload after Stop, manual entry, edit, or delete. They also upload after project and task type changes.
- The backup repository stores `data/devices/<device-id>.json` for each computer. Each computer only writes its own file. Other computers' files are downloaded and merged; newest `updated_at` wins for the same record. Deleted records stay as tombstones so deletions propagate.
- A failed upload stays in **Sync pending** and retries with backoff from 15 seconds up to 5 minutes. **Sync now** retries immediately. Failed uploads never block local tracking.
- GitHub access and refresh tokens are stored in GNOME Keyring, not in local data or backups. Access tokens expire; the service renews them automatically. If the refresh token is unused for six months, sign in through the browser again.
- The repository is private, but it is not end-to-end encrypted. GitHub can read the backup files. Do not use it for data that must be encrypted at rest.

## Development

Requirements: Python 3 with PyGObject (`python3-gi`, `gir1.2-secret-1`), GJS, GNOME Shell 50, Node.js for JS syntax checks, `dpkg-deb`, and `gnome-extensions`.

```bash
make test          # 47 service tests, 46 extension helper tests, JS syntax check
make deb           # build .deb and extension zip into dist/
TT_SMOKE_CAPTURE=0 bash scripts/headless-smoke.sh
bash scripts/headless-smoke.sh   # same test with captured screen frames
make clean
```

The headless smoke test runs its own private GNOME Shell 50, session bus, Wayland display, PipeWire and GSettings in `/tmp`. It does not touch the logged-in desktop. Screen-frame capture also needs `ffmpeg`.

Run the service from source:

```bash
GNOME_TIME_TRACKER_DATA_DIR=/tmp/time-tracker-data PYTHONPATH=service python3 -m gnome_time_tracker
```

The shared interface contract is in `docs/CONTRACT.md`.

```
extension/                 GNOME Shell 50 popup extension (GJS)
  extension.js             indicator, timer clock, popup lifecycle
  lib/app.js               tabs, footer, theme, service refresh
  lib/overlays.js          in-panel dropdowns and dialogs
  lib/pages/               Timer, Manual Entry, Dashboard, Projects, Settings
  stylesheet.css           dark/light styles and accent colours
service/gnome_time_tracker/
  store.py                 JSON store, validation, reports, merge
  github.py                device flow, token refresh, GitHub REST calls
  cloud.py                 single worker for login, repo setup, sync, retry
  tokens.py                GNOME Keyring wrapper
  service.py               D-Bus service and JSON dispatch
packaging/                 launch wrapper, D-Bus activation, systemd user service
scripts/build-deb.sh       package builder
scripts/headless-smoke.sh  private headless GNOME Shell 50 UI test
scripts/smoke_record.py    screen recorder helper for the smoke test
tests/                     service and extension helper tests
```

D-Bus names: bus `dev.gnometracker.TimeTracker`, path `/dev/gnometracker/TimeTracker`, interface `dev.gnometracker.TimeTracker`, signal `StateChanged`.

### Known limits

- GNOME 50 is the only supported Shell version. A newer Ubuntu/GNOME release may need extension porting.
- The timer lives in local state only while running. It appears in backups after Stop.
- The active timer cannot be moved to another computer while it is running.
- GitHub sign-in and repository creation depend on the registered GitHub App and its permissions. The live GitHub flow could not be tested in the build environment; it needs a real Client ID and GitHub account.
- The popup UI is built from GNOME Shell's own widget toolkit, not a normal app window. It was exercised in a private headless GNOME Shell 50.1 session: top-bar states, attached panel size and position, tabs, dropdown notes, start/stop, manual entry, dashboard periods, projects and task types, edit/delete dialogs, settings validation, theme and accent changes. Dark-theme frames were reviewed; the real logged-in session and light theme still need a quick visual check after first login.
