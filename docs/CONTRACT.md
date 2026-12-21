# Time Tracker — implementation contract

This file is the shared contract between the GNOME Shell extension and the background service.

## Names

- Extension UUID: `gnome-shell-time-tracker@local`
- D-Bus bus name: `dev.gnometracker.TimeTracker`
- D-Bus object path: `/dev/gnometracker/TimeTracker`
- D-Bus interface: `dev.gnometracker.TimeTracker`
- Package name: `gnome-time-tracker`
- Service command: `/usr/bin/gnome-time-tracker-service`
- Data directory: `$XDG_DATA_HOME/gnome-time-tracker` or `~/.local/share/gnome-time-tracker`
- State file: `data.json` inside the data directory (mode 0600, atomic replace)
- Service import root: `/usr/lib/gnome-time-tracker`, package `gnome_time_tracker`
- Development run: `PYTHONPATH=service python3 -m gnome_time_tracker`

## D-Bus methods

Every method returns one JSON string with signature `s`.
Mutations return `{"ok": true, "snapshot": <Snapshot>}` or `{"ok": false, "error": "<message>"}`.

| Method | Input signature | Arguments |
|---|---|---|
| `GetSnapshot` | `()` | none |
| `GetEntries` | `(s)` | project_id |
| `GetDashboard` | `(si)` | period (`day`/`week`/`month`/`year`), offset (0 = current, -1 = previous) |
| `StartTimer` | `(sssd)` | task_name, project_id, task_type_id, start_ts (0 means now) |
| `StopTimer` | `()` | none |
| `AddManualEntry` | `(sssdd)` | task_name, project_id, task_type_id, start_ts, end_ts |
| `UpdateEntry` | `(ssssdd)` | entry_id, task_name, project_id, task_type_id, start_ts, end_ts |
| `DeleteEntry` | `(s)` | entry_id |
| `AddProject` | `(s)` | name |
| `RenameProject` | `(ss)` | project_id, name |
| `DeleteProject` | `(s)` | project_id |
| `AddTaskType` | `(ss)` | project_id, name |
| `RenameTaskType` | `(ss)` | task_type_id, name |
| `DeleteTaskType` | `(s)` | task_type_id |
| `StartGitHubLogin` | `(s)` | client_id (non-empty) |
| `CancelGitHubLogin` | `()` | none |
| `CreateOrConnectRepo` | `(s)` | repo_name |
| `SyncNow` | `()` | none |
| `DisconnectGitHub` | `()` | none |

Signal: `StateChanged()` with no arguments. Emit it after every data mutation and after any change in snapshot-visible sync/login/repo state. `StartGitHubLogin`, `CreateOrConnectRepo`, and `SyncNow` return quickly and do network work on a worker thread.

## Snapshot JSON

```json
{
  "version": 1,
  "now": 1734688000.0,
  "active": null,
  "projects": [
    {
      "id": "uuid",
      "name": "Thesis",
      "task_types": [{"id": "uuid", "name": "Writing"}]
    }
  ],
  "sync": {
    "state": "not_connected | pending | synced",
    "label": "Not connected | Sync pending | Synced",
    "detail": ""
  },
  "github": {
    "connected": false,
    "login": "",
    "login_status": "idle | starting | awaiting | connected | error",
    "user_code": "",
    "verification_uri": "https://github.com/login/device",
    "login_error": "",
    "repo": null,
    "repo_setup_status": "idle | working | error",
    "repo_setup_error": "",
    "client_id": "",
    "default_client_id": ""
  },
  "settings": {}
}
```

- `active`: `null` or `{"project_id": "...", "task_type_id": "...", "task_name": "...", "start_ts": 1734680000.0}`.
- `projects`: active projects only, sorted by name (case-insensitive), each with active task types sorted by name.
- `github.repo`: `null` or `{"owner": "...", "name": "...", "full_name": "owner/name", "branch": "main"}`.
- `github.client_id`: saved client id; `default_client_id`: optional value from `/etc/gnome-time-tracker/github-client-id` or `GNOME_TIME_TRACKER_GITHUB_CLIENT_ID`.
- `sync.state`: `not_connected` when GitHub login is missing or no repo is connected. `pending` while changes wait for upload, while syncing, or after a failed upload (footer still says "Sync pending"). `synced` only after a successful upload with no newer local changes. `sync.detail` holds the last error, if any.
- `login_status`: `connected` when credentials exist. On startup with an unrecoverable token, `error` with a useful `login_error`.
- After a successful login and before a repo is connected, `connected` is true and `login_status` is `connected`; sync stays `not_connected`.

## Entries JSON (`GetEntries`)

```json
{
  "ok": true,
  "entries": [
    {
      "id": "uuid",
      "project_id": "uuid",
      "project_name": "Thesis",
      "task_type_id": "uuid",
      "task_type_name": "Writing",
      "task_name": "Chapter 2",
      "start_ts": 1734680000.0,
      "end_ts": 1734683600.0,
      "duration": 3600.0,
      "source": "timer | manual"
    }
  ]
}
```

Only non-deleted entries for the project, newest first (end_ts desc, then start_ts desc). Include entries whose project or task type was archived later. Unknown names fall back to "Unknown project" / "Unknown task type".

## Dashboard JSON (`GetDashboard`)

```json
{
  "ok": true,
  "report": {
    "period": "week",
    "offset": 0,
    "label": "Dec 14 – Dec 20, 2026",
    "range_start": 1734134400.0,
    "range_end": 1734739200.0,
    "total_seconds": 5400,
    "by_project": [{"project_id": "uuid", "name": "Thesis", "seconds": 3600}],
    "by_type": [
      {"project_id": "uuid", "project_name": "Thesis", "task_type_id": "uuid", "task_type_name": "Writing", "seconds": 1800}
    ]
  }
}
```

- Periods use local time. Day = local midnight to next midnight. Week = Monday 00:00 to next Monday. Month/year = calendar boundaries.
- `offset` shifts the period by whole calendar periods (0 = current). Negative = older, positive = newer.
- Sessions that cross a boundary count only the seconds inside the period. Longer entries can cross days, weeks, months, or years.
- Group seconds by intersection, round totals to whole seconds. Sort `by_project` descending by seconds. Sort `by_type` by project name then seconds descending.
- `label`: day `"Sun, Dec 20, 2026"`; week `"Dec 14 – Dec 20, 2026"` or `"Dec 29, 2025 – Jan 4, 2026"`; month `"December 2026"`; year `"2026"`.

## Data rules

- Project = category. Task type always belongs to exactly one project. Task name is free text.
- Trim names. Reject empty names and names over 120 characters. Duplicate active project names are rejected case-insensitively. Duplicate active task type names inside one project are rejected case-insensitively. Same name in different projects is allowed.
- Records have `id` (UUID4 string), `created_at`, `updated_at` (epoch seconds float) and optional `deleted` boolean (tombstone). Projects, task types, and entries are never physically removed.
- Deleting a project also tombstones its active task types. Reject deleting a project or task type that the running timer uses.
- StartTimer: reject if a timer is already running. `start_ts` defaults to now when 0; reject future starts (allow 2 seconds of clock slack). Timer session ends at Stop with `end_ts = max(now, start_ts + 1)`.
- Manual/Update entries: task name, project, task type (must be active and belong to the project), start < end, end no later than now + 2 seconds.
- UpdateEntry keeps `source`; DeleteEntry tombstones the entry.
- Active timer is stored in local state but is not exported until it stops.
- All active-task lookups in pickers use active records. Archived records stay available for old entries and reports.

## Backup and merging

- Backup document (exported per device):
  ```json
  {
    "schema": 1,
    "device_id": "uuid",
    "generated_at": 1734688000.0,
    "projects": [],
    "task_types": [],
    "entries": []
  }
  ```
  Arrays include tombstones. `active` is never exported.
- Remote path: `data/devices/<device_id>.json` on the repo default branch. Each device writes only its own file.
- Pull all other device files, merge records by `id`, newest `updated_at` wins (ties keep local). Merge also removes no records. A merge that changes local state sets sync pending and triggers a push of the merged snapshot.
- Local state persists: schema, device_id, projects, task_types, entries, active, github (client_id, login, repo), sync_pending, last_sync_ts, last_sync_error, extension_enabled_attempted.
- Tokens live only in GNOME Keyring (libsecret), never in `data.json` or backups.

## GitHub sign-in and repository

- GitHub App + OAuth device flow. Public client ID only; no client secret and no backend server.
- Start: POST `https://github.com/login/device/code` with `client_id`; response has `device_code`, `user_code`, `verification_uri`, `expires_in`, `interval`.
- Poll: POST `https://github.com/login/oauth/access_token` form fields `client_id`, `device_code`, `grant_type=urn:ietf:params:oauth:grant-type:device_code`. Handle `authorization_pending`, `slow_down`, `expired_token`/`token_expired`, `access_denied`, `device_flow_disabled`, `incorrect_client_credentials`.
- On success store `access_token`, `refresh_token`, `expires_at`, `refresh_expires_at` in keyring; fetch `GET /user` for login. Refresh via `grant_type=refresh_token` with client_id and refresh_token only (allowed for device-flow tokens).
- Browser opens `verification_uri`; user enters code and approves. The panel shows the code and a working "Open browser" button.
- Create or connect repo: `POST /user/repos` JSON `{"name": repo_name, "private": true, "auto_init": true, "description": "Time Tracker backup data"}`. On 422 (name exists), try `GET /repos/{login}/{repo_name}` and connect it if accessible. Other errors show a useful message.
- Permissions requested by the GitHub App: Contents read/write, Metadata read, Repository creation write. The app needs no other permissions.
- Sync worker: one background thread performs all network calls. On sync: refresh token if needed, pull other device files, merge, push when pending, update state. Retry failed uploads with backoff (15s doubling to 300s max). Never force push. A mutation wakes the worker; only one sync runs at a time. `SyncNow` resets retry delay. `DisconnectGitHub` clears keyring tokens and repo/login state, keeps local data and client_id.
- `CreateOrConnectRepo` and `StartGitHubLogin` report progress through `login_status`, `repo_setup_status`, and `StateChanged`.
- The service tries once after login (with retries for a short time) to enable the extension through `org.gnome.Shell.Extensions.EnableExtension`; it remembers success in `extension_enabled_attempted` and does not force it on again later.

## Extension UX

No normal application window. Everything lives in a `PanelMenu.Button` popup attached below the top-bar indicator near the system status area.

- Top bar: custom symbolic sand-timer icon when stopped. When running, replace it with `MM:SS` (minutes are not wrapped at 60; `75:00`, `125:09`). Clicking toggles the panel. Use a 250–500 ms timeout to update elapsed time from `active.start_ts`.
- Panel: fixed 900×640 px, no title bar, cannot move or resize, native popup menu background/arrow. Closes on outside click or Escape. Native Quick Settings look with rounded content card.
- Always-visible top tab bar: `Timer`, `Manual Entry`, `Dashboard`, `Projects`, `Settings`. Selected tab uses the accent color. Tabs switch pages within the same panel. No sidebar.
- Footer, bottom right: colored dot plus `Synced` / `Sync pending` / `Not connected`; darker detail appears in Settings.
- Timer page:
  - Idle: Task Name entry; Project and Task Type dropdowns side by side; `Start from: Now` selector; round 44px accent button with play icon and no text. Disabled until valid.
  - Project dropdown lists active projects; at the bottom, below a divider, a muted non-selectable note: `To create or edit projects, go to Projects.` Task Type dropdown lists only types under the selected project, then note `To create or edit task types, go to Projects.` Changing project clears task type. Empty states send the user to Projects.
  - Start from: `Now` or an earlier date/time. Custom date uses `YYYY-MM-DD` and time uses `HH:MM` (24h), validated, no future times. Resets to Now after a start.
  - Running: running card with project, task type, task name, live `MM:SS`, square stop icon button. Start form is hidden. Stopping refreshes entries and sync.
  - Previous entries panel below the form: bordered embedded card with fixed height. Header `Previous entries — <Project>`. Own scroll area, rows never resize the outer panel. Columns: date, task name, task type, start–end, duration, edit/delete menu. Newest first, selected project only (all task types, timer and manual). No project selected: prompt. No entries: empty message. Edit opens a small inline/overlay form reusing the fields and calls `UpdateEntry`. Delete asks for confirmation.
  - Dropdowns: in-panel anchored popup lists with divider + note, scrollable when long. Do not use nested `PopupMenu` grabs that close the parent panel.
- Manual Entry page: same task/project/type fields. Mode selector `Start & end` or `Duration`. Start & end: date, start time, end time. Duration: date, start time, minutes. Validate and call `AddManualEntry`. Clear form on success; show inline error on failure.
- Dashboard page: period tabs `Daily` / `Weekly` / `Monthly` / `Yearly`, previous/next arrows and label. `GetDashboard(period, offset)`. Show total time; horizontal bars for each project; horizontal bars for each task type grouped/labelled with project; accessible empty state. Fetch fresh data when opened or when data changes while visible.
- Projects page: two columns. Left: Projects list with new-project entry + button, select, rename, remove. Right: Task Types for selected project with new-type entry + button, rename, remove. Removing asks for confirmation. Removing hides from pickers, history stays. Refresh snapshot after each action.
- Settings page:
  - GitHub account section. If not connected: client ID entry (prefilled from saved or default), "Connect GitHub" button. When login awaiting: show code, "Copy code", "Open browser" buttons, waiting note, Cancel. When error: show error. When connected: show `@login` and reconnect/refresh path.
  - Backup repository section (only when connected): repo name entry (default `gnome-time-tracker-data`) + "Create private repo" button. Explain that using an existing app-created name restores it. Show working/error state. When repo exists: show `owner/name`; "Sync now" button; last sync info and error detail; "Disconnect GitHub" with confirmation.
  - Client ID is saved by `StartGitHubLogin`; never log tokens.
- Theme: detect `org.gnome.desktop.interface` `color-scheme` (prefer-dark) and `accent-color`; add CSS classes on the root widget. Update when settings change. Native menu surface supplies the base background/text; custom entries/cards/buttons adapt.
- Service unavailable: panel shows a clear inline error and retries; top-bar icon still shows and toggles.
- All async D-Bus callbacks check that the indicator still exists before touching widgets. Clean up every timeout, signal subscription, and widget in `destroy`/`disable`.
