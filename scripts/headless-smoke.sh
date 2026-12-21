#!/usr/bin/env bash
# Headless GNOME Shell 50 smoke test. It runs a private Wayland compositor,
# private session bus, private XDG folders, and in-memory GSettings.
# Nothing appears on the real desktop and the real session is not changed.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UUID="gnome-shell-time-tracker@local"
ZIP="${1:-$ROOT/dist/$UUID.shell-extension.zip}"

if [[ "${TT_SMOKE_INNER:-0}" != "1" ]]; then
    RT="$(mktemp -d /tmp/tt-smoke.XXXXXX)" || exit 1
    chmod 700 "$RT"
    mkdir -p "$RT/run" "$RT/home" "$RT/data/gnome-shell/extensions/$UUID" "$RT/config" "$RT/cache" \
             "$RT/state" "$RT/screens" "$RT/tracker-data"
    unzip -q "$ZIP" -d "$RT/data/gnome-shell/extensions/$UUID" || { echo "Cannot unpack $ZIP" >&2; rm -rf "$RT"; exit 1; }
    chmod 700 "$RT/run"
    HOME="$RT/home" \
    XDG_RUNTIME_DIR="$RT/run" \
    XDG_DATA_HOME="$RT/data" \
    XDG_CONFIG_HOME="$RT/config" \
    XDG_CACHE_HOME="$RT/cache" \
    XDG_STATE_HOME="$RT/state" \
    GSETTINGS_BACKEND=memory \
    TT_SMOKE_INNER=1 \
    TT_SMOKE_RT="$RT" \
    TT_SMOKE_ROOT="$ROOT" \
    TT_SMOKE_CAPTURE="${TT_SMOKE_CAPTURE:-1}" \
    G_MESSAGES_DEBUG= \
    dbus-run-session -- bash "$0" 2>"$RT/dbus.log"
    status=$?
    echo "Smoke artifacts: $RT"
    exit "$status"
fi

RT="$TT_SMOKE_RT"
ROOT="$TT_SMOKE_ROOT"
SHELL_LOG="$RT/shell.log"
SERVICE_LOG="$RT/service.log"
FAIL=0

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAIL=$((FAIL + 1)); }
check() { # label expected actual
    if [[ "$2" == "$3" ]]; then pass "$1 ($3)"; else fail "$1: expected [$2], got [$3]"; fi
}

export WAYLAND_DISPLAY=tt-smoke
export GDK_BACKEND=wayland
unset DISPLAY

# A private PipeWire server in the private runtime directory enables the
# headless session's screen cast / screenshot services.
pipewire >"$RT/pipewire.log" 2>&1 &
PIPEWIRE_PID=$!
for _ in $(seq 1 40); do [[ -S "$RT/run/pipewire-0" ]] && break; sleep 0.1; done
wireplumber >"$RT/wireplumber.log" 2>&1 &
WIREPLUMBER_PID=$!
sleep 0.8

gnome-shell --headless --no-x11 --virtual-monitor 1920x1080 --wayland \
    --wayland-display="$WAYLAND_DISPLAY" --unsafe-mode >"$SHELL_LOG" 2>&1 &
SHELL_PID=$!
SERVICE_PID=""

cleanup() {
    [[ -n "$SERVICE_PID" ]] && kill "$SERVICE_PID" 2>/dev/null || true
    kill "$SHELL_PID" 2>/dev/null || true
    sleep 0.3
    [[ -n "$SERVICE_PID" ]] && kill -9 "$SERVICE_PID" 2>/dev/null || true
    kill -9 "$SHELL_PID" 2>/dev/null || true
    [[ -n "${WIREPLUMBER_PID:-}" ]] && kill "$WIREPLUMBER_PID" 2>/dev/null || true
    [[ -n "${PIPEWIRE_PID:-}" ]] && kill "$PIPEWIRE_PID" 2>/dev/null || true
}
trap cleanup EXIT

for _ in $(seq 1 60); do
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1 && break
    sleep 0.5
done
if ! gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1; then
    echo "Headless GNOME Shell did not start. Log:" >&2
    tail -60 "$SHELL_LOG" >&2
    exit 1
fi

ev_raw() {
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.gnome.Shell.Eval "$1" 2>&1
}
ev() {
    ev_raw "$1" | sed -e "s/^(true, '//" -e "s/')$//" -e 's/^"//' -e 's/"$//'
}
call() {
    gdbus call --session --dest dev.gnometracker.TimeTracker \
        --object-path /dev/gnometracker/TimeTracker \
        --method "dev.gnometracker.TimeTracker.$1" "${@:2}" 2>&1
}
call_json() {
    call "$@" | python3 -c 'import ast,json,sys; raw=sys.stdin.read().strip(); print(json.dumps(json.loads(ast.literal_eval(raw)[0])))'
}
CAPTURE_ENABLED="${TT_SMOKE_CAPTURE:-1}"
capture() { # name [seconds]
    local name="$1" secs="${2:-1.2}"
    local base="$RT/screens/$name" png="$RT/screens/$name.png" rec="" out rc
    [[ "$CAPTURE_ENABLED" == "1" ]] || return 1
    rm -f "$base"*.mp4 "$base"*.webm "$png"
    out="$(timeout 20 python3 "$ROOT/scripts/smoke_record.py" "$base" "$secs" 2>&1)"
    rc=$?
    if [[ $rc -ne 0 ]]; then
        echo "INFO  capture $name: recorder failed ($rc): ${out:0:240}"
        CAPTURE_ENABLED=0
        return 1
    fi
    rec="${out##*$'\n'}"
    for _ in $(seq 1 25); do [[ -s "$rec" ]] && break; sleep 0.2; done
    sleep 0.5
    ffmpeg -loglevel error -y -i "$rec" -ss 0.3 -frames:v 1 -update 1 "$png" >/dev/null 2>&1 || true
    if [[ ! -s "$png" ]]; then
        ffmpeg -loglevel error -y -i "$rec" -frames:v 1 -update 1 "$png" >/dev/null 2>&1 || true
    fi
    if [[ -s "$png" ]]; then
        echo "INFO  captured $png"
        rm -f "$rec"
        return 0
    fi
    echo "INFO  capture $name: ffmpeg produced no PNG (rec=$rec, $(du -h "$rec" 2>/dev/null | cut -f1))"
    return 1
}

# Start the tracker service on the private session bus.
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$ROOT/service" \
    GNOME_TIME_TRACKER_DATA_DIR="$RT/tracker-data" \
    python3 -m gnome_time_tracker >"$SERVICE_LOG" 2>&1 &
SERVICE_PID=$!

for _ in $(seq 1 40); do
    call GetSnapshot >/dev/null 2>&1 && break
    sleep 0.25
done
if ! call GetSnapshot >/dev/null 2>&1; then
    echo "Tracker service did not start. Log:" >&2
    tail -80 "$SERVICE_LOG" >&2
    exit 1
fi
pass "background service is on the private session bus"

# Enable the extension through the headless Shell.
gnome-extensions enable "$UUID" >/dev/null 2>&1 || true
STATE=""
for _ in $(seq 1 30); do
    STATE="$(gnome-extensions info "$UUID" 2>/dev/null | sed -n 's/.*: *\(ACTIVE\|ERROR\|INACTIVE\|OUT OF DATE\).*/\1/p' | head -1)"
    [[ "$STATE" == "ACTIVE" ]] && break
    sleep 0.5
done
check "extension state" "ACTIVE" "$STATE"

IND="Main.panel.statusArea['$UUID']"
for _ in $(seq 1 30); do
    [[ "$(ev "!!$IND")" == "true" ]] && break
    sleep 0.25
done
check "indicator is in the top bar" "true" "$(ev "!!$IND")"

for _ in $(seq 1 30); do
    [[ "$(ev "$IND._panel._snapshot !== null")" == "true" ]] && break
    sleep 0.25
done
check "panel received a snapshot from the service" "true" "$(ev "$IND._panel._snapshot !== null")"
check "top bar shows the sand timer when stopped" "true false" \
    "$(ev "const i = $IND; i._icon.visible + ' ' + i._timeLabel.visible")"

# Open the attached panel.
ev "$IND.menu.open(false); 'opened'" >/dev/null
sleep 0.8
check "popup menu is open" "true" "$(ev "$IND.menu.isOpen")"
check "fixed panel size" "900x640" \
    "$(ev "const r = $IND._panel.root; Math.round(r.width) + 'x' + Math.round(r.height)")"

MENU_RECT="$(ev "const a = $IND.menu.actor; [Math.round(a.x), Math.round(a.y), Math.round(a.width), Math.round(a.height)].join(',')")"
echo "INFO  popup actor rect (x,y,w,h): $MENU_RECT"
check "popup is attached below the top bar" "true" \
    "$(ev "const a = $IND.menu.actor; a.visible && a.y >= 24 && a.x >= 0 && a.x + a.width <= 1920 && a.y + a.height <= 1080")"
check "popup is anchored near the right status icons" "true" \
    "$(ev "const a = $IND.menu.actor; a.x > 600 && a.x + a.width > 1700")"

# Dark style and blue accent inside the headless shell, matching the host.
echo "INFO  accent class before theme switch: $(ev "$IND._panel._accentClass")"
ev "const s = new imports.gi.Gio.Settings({schema_id: 'org.gnome.desktop.interface'}); s.set_string('color-scheme', 'prefer-dark'); s.set_string('accent-color', 'blue'); 'set'" >/dev/null
sleep 0.4
check "dark theme class applied" "true" "$(ev "$IND._panel.root.has_style_class_name('tt-dark')")"
check "blue accent class applied after GSettings change" "true" \
    "$(ev "$IND._panel.root.has_style_class_name('tt-accent-blue')")"

# --- Create data through the real D-Bus API, then drive the UI ---
SNAP="$(call_json AddProject "'Thesis'")"
PROJECT_ID="$(python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["snapshot"]["projects"][0]["id"])' <<< "$SNAP")"
SNAP="$(call_json AddTaskType "'$PROJECT_ID'" "'Writing'")"
TYPE_ID="$(python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["snapshot"]["projects"][0]["task_types"][0]["id"])' <<< "$SNAP")"
echo "INFO  project=$PROJECT_ID type=$TYPE_ID"
sleep 0.7

# Project and Task Type dropdowns and their notes.
check "project dropdown opens inside the panel" "true" \
    "$(ev "const p = $IND._panel; const page = p._pages.get('timer'); p.setTab('timer'); page._openProjectDropdown(page.projectDd.button); p.overlay.menuOpen")"
popup_labels() {
    ev "const p = $IND._panel; const pop = p.overlay._menu.popup; const texts = []; const walk = a => { const sc = a.get_style_class_name ? a.get_style_class_name() : \"\"; if (typeof a.text === 'string' && a.text && sc.includes('tt-popover')) texts.push(a.text); const kids = a.get_children ? a.get_children() : []; kids.forEach(walk); }; walk(pop); texts.join(' | ')"
}
echo "INFO  project dropdown labels: $(popup_labels)"
capture project-dropdown 1.0 || true
ev "const p = $IND._panel; p.overlay.closeMenu(); p.setTab('projects'); 'projects'" >/dev/null
sleep 0.6
capture projects-before 1.0 || true
ev "const p = $IND._panel; p.setTab('timer'); 'timer'" >/dev/null
sleep 0.4

# Fill the Timer form, check the task type dropdown, start, and verify the top bar clock.
check "timer form becomes valid" "true" \
    "$(ev "const p = $IND._panel; const page = p._pages.get('timer'); page.taskEntry.text = 'Write chapter'; page._selectProject('$PROJECT_ID'); page._selectType('$TYPE_ID'); page._validStart")"
ev "const p = $IND._panel; const page = p._pages.get('timer'); page._openTypeDropdown(page.typeDd.button); 'open-type'" >/dev/null
sleep 0.3
check "task type dropdown opens for selected project" "true" "$(ev "$IND._panel.overlay.menuOpen")"
echo "INFO  task type dropdown labels: $(popup_labels)"
capture type-dropdown 1.0 || true
ev "const p = $IND._panel; p.overlay.closeMenu(); 'closed'" >/dev/null
ev "const p = $IND._panel; p._pages.get('timer')._onStartClicked(); 'start-called'" >/dev/null
sleep 2.2
SNAP="$(call_json GetSnapshot)"
check "timer is active in the service" "true" \
    "$(python3 -c 'import json,sys; d=json.load(sys.stdin); print("true" if d["active"] else "false")' <<< "$SNAP")"
check "menu closed after Start" "false" "$(ev "$IND.menu.isOpen")"
check "top bar swaps icon for MM:SS" "true false true" \
    "$(ev "const i = $IND; i._timeLabel.visible + ' ' + i._icon.visible + ' ' + /^[0-9]{2,}:[0-9]{2}$/.test(i._timeLabel.text)")"
CLOCK="$(ev "const i = $IND; i._timeLabel.text")"
echo "INFO  top-bar clock after 2s: $CLOCK"
check "running clock reads at least 00:02" "true" \
    "$(python3 -c 'import sys; t=sys.argv[1]; m,s=map(int,t.split(":")); print("true" if m*60+s >= 2 else "false")' "$CLOCK")"

# Reopen the panel, verify the running card, then stop.
ev "$IND.menu.open(false); 'opened'" >/dev/null
sleep 0.7
check "running state shown on Timer page" "true true Write chapter" \
    "$(ev "const page = $IND._panel._pages.get('timer'); (!page.formBox.visible) + ' ' + page.runningArea.visible + ' ' + page.runningTask.text")"
capture timer-running 1.0 || true
ev "const p = $IND._panel; p._pages.get('timer')._onStopClicked(); 'stop-called'" >/dev/null
sleep 1.0
SNAP="$(call_json GetSnapshot)"
check "timer stopped in the service" "true" \
    "$(python3 -c 'import json,sys; d=json.load(sys.stdin); print("true" if d["active"] is None else "false")' <<< "$SNAP")"
check "top bar returns to sand timer" "true false" \
    "$(ev "const i = $IND; i._icon.visible + ' ' + i._timeLabel.visible")"
sleep 0.4
EVENTS="$(call_json GetEntries "'$PROJECT_ID'")"
check "stopped session appears in project entries" "1" \
    "$(python3 -c 'import json,sys; print(len(json.load(sys.stdin)["entries"]))' <<< "$EVENTS")"
check "entries panel shows one row" "1" \
    "$(ev "const page = $IND._panel._pages.get('timer'); page.entriesList.get_children().length")"
capture timer-idle 1.0 || true

# Edit the tracked entry through the real edit dialog.
ev "const p = $IND._panel; const page = p._pages.get('timer'); const row = page.entriesList.get_children()[0]; const btn = row.get_last_child().get_first_child(); btn.emit('clicked', btn); 'edit-clicked'" >/dev/null
sleep 0.5
check "edit entry dialog opens" "true" "$(ev "$IND._panel.overlay.dialogOpen")"
capture edit-entry 1.0 || true
ev "const p = $IND._panel; const card = p.overlay._dialog.card; const find = (a, pred) => { if (pred(a)) return a; const kids = a.get_children ? a.get_children() : []; for (const k of kids) { const r = find(k, pred); if (r) return r; } return null; }; const entry = find(card, a => a instanceof imports.gi.St.Entry && a.text === 'Write chapter'); entry.text = 'Edited chapter'; const btn = find(card, a => a instanceof imports.gi.St.Button && !!find(a, x => x instanceof imports.gi.St.Label && x.text === 'Save changes')); btn.emit('clicked', btn); 'save-clicked'" >/dev/null
sleep 1.1
check "edit entry dialog closes after save" "false" "$(ev "$IND._panel.overlay.dialogOpen")"
EVENTS="$(call_json GetEntries "'$PROJECT_ID'")"
check "edited task name is saved and one entry remains" "1:Edited chapter" \
    "$(python3 -c 'import json,sys; es=json.load(sys.stdin)["entries"]; print(str(len(es)) + ":" + es[0]["task_name"])' <<< "$EVENTS")"
check "entries panel shows edited task" "Edited chapter" \
    "$(ev "$IND._panel._pages.get('timer').entriesList.get_children()[0].get_children()[1].text")"

# Manual Entry page via its own controls.
ev "const p = $IND._panel; p.setTab('manual'); 'manual'" >/dev/null
sleep 0.5
ev "const p = $IND._panel; const page = p._pages.get('manual'); const d = new Date(Date.now() - 30*60*1000); const pad = n => String(n).padStart(2, '0'); const date = d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate()); const time = pad(d.getHours()) + ':' + pad(d.getMinutes()); page.taskEntry.text = 'Manual review'; page._projectId = '$PROJECT_ID'; page._typeId = '$TYPE_ID'; page._updateDropdowns(); page._setMode('duration'); page.durDateEntry.text = date; page.durStartEntry.text = time; page.minutesEntry.text = '1'; 'manual-filled'" >/dev/null
sleep 0.4
capture manual-entry 1.0 || true
ev "const p = $IND._panel; p._pages.get('manual')._onSaveClicked(); 'manual-save-called'" >/dev/null
sleep 1.2
SNAP="$(call_json GetSnapshot)"
check "menu closes after manual save" "false" "$(ev "$IND.menu.isOpen")"
EVENTS="$(call_json GetEntries "'$PROJECT_ID'")"
check "manual entry adds a 60s second project entry" "2:60" \
    "$(python3 -c 'import json,sys; es=json.load(sys.stdin)["entries"]; es.sort(key=lambda e: e["duration"]); print(str(len(es))+":"+str(round(es[-1]["duration"])))' <<< "$EVENTS")"

# Dashboard page and all periods.
ev "$IND.menu.open(false); 'opened'" >/dev/null
sleep 0.5
ev "const p = $IND._panel; p.setTab('dashboard'); 'dashboard'" >/dev/null
sleep 1.0
check "dashboard weekly report loaded" "true" \
    "$(ev "const page = $IND._panel._pages.get('dashboard'); !!page._lastReport && page._lastReport.total_seconds >= 60 && page._lastReport.by_project.length === 1")"
echo "INFO  dashboard week: $(ev "const r = $IND._panel._pages.get('dashboard')._lastReport; [r.label, r.total_seconds, r.by_project[0]?.name, r.by_type[0]?.task_type_name].join(' | ')")"
capture dashboard-week 1.0 || true
for PERIOD in day month year; do
    ev "const page = $IND._panel._pages.get('dashboard'); page._setPeriod('$PERIOD'); 'set'" >/dev/null
    sleep 0.7
    check "dashboard $PERIOD report loaded" "$PERIOD:true" \
        "$(ev "const page = $IND._panel._pages.get('dashboard'); page._lastReport.period + ':' + (!!page._lastReport.label)")"
done
check "dashboard previous-period arrow returns a report" "true" \
    "$(ev "const page = $IND._panel._pages.get('dashboard'); page._shift(-1); 'shifted'" >/dev/null; sleep 0.7; ev "const page = $IND._panel._pages.get('dashboard'); page._offset === -1 && !!page._lastReport && page._lastReport.offset === -1")"

# Projects page: create another project through the UI.
ev "const p = $IND._panel; p.setTab('projects'); 'projects'" >/dev/null
sleep 0.5
check "projects page lists the project and task type" "1:1" \
    "$(ev "const page = $IND._panel._pages.get('projects'); page._projects.length + ':' + page._projects[0].task_types.length")"
ev "const page = $IND._panel._pages.get('projects'); page.projectAddEntry.text = 'Reading'; page._addProject(); 'add-called'" >/dev/null
sleep 0.9
SNAP="$(call_json GetSnapshot)"
check "project created from Projects page" "2:Reading,Thesis" \
    "$(python3 -c 'import json,sys; ps=json.load(sys.stdin)["projects"]; ps.sort(key=lambda p: p["name"]); print(str(len(ps)) + ":" + ",".join(p["name"] for p in ps))' <<< "$SNAP")"
check "new project selected and empty task type column shown" "Reading:true:No task types yet for this project." \
    "$(ev "const page = $IND._panel._pages.get('projects'); page._selectedProject().name + ':' + page.typeAddEntry.reactive + ':' + page.typeList.get_children()[0].text")"
capture projects 1.0 || true

SNAP="$(call_json GetSnapshot)"
READING_ID="$(python3 -c 'import json,sys; ps=json.load(sys.stdin)["projects"]; print([p["id"] for p in ps if p["name"] == "Reading"][0])' <<< "$SNAP")"
ev "const page = $IND._panel._pages.get('projects'); page.typeAddEntry.text = 'Notes'; page._addTaskType(); 'add-type-called'" >/dev/null
sleep 0.9
SNAP="$(call_json GetSnapshot)"
check "task type created under the selected project" "Reading:Notes" \
    "$(python3 -c 'import json,sys; ps=json.load(sys.stdin)["projects"]; p=[x for x in ps if x["name"] == "Reading"][0]; print(p["name"] + ":" + ",".join(t["name"] for t in p["task_types"]))' <<< "$SNAP")"
TYPE2_ID="$(python3 -c 'import json,sys; ps=json.load(sys.stdin)["projects"]; p=[x for x in ps if x["name"] == "Reading"][0]; print(p["task_types"][0]["id"])' <<< "$SNAP")"

ev "const page = $IND._panel._pages.get('projects'); page._startEditProject('$READING_ID'); 'edit-project'" >/dev/null
sleep 0.4
capture projects-rename 1.0 || true
ev "const page = $IND._panel._pages.get('projects'); const find = (a, pred) => { if (pred(a)) return a; const kids = a.get_children ? a.get_children() : []; for (const k of kids) { const r = find(k, pred); if (r) return r; } return null; }; const entry = find(page.projectList, a => a instanceof imports.gi.St.Entry); entry.text = 'Reading list'; page._saveProjectEdit('$READING_ID', entry); 'rename-called'" >/dev/null
sleep 0.9
SNAP="$(call_json GetSnapshot)"
check "project rename saved" "Reading list:Notes" \
    "$(python3 -c 'import json,sys; ps=json.load(sys.stdin)["projects"]; p=[x for x in ps if x["name"] == "Reading list"][0]; print(p["name"] + ":" + ",".join(t["name"] for t in p["task_types"]))' <<< "$SNAP")"
capture projects-after 1.0 || true

# Timer task type follows and clears with the selected project.
ev "const p = $IND._panel; p.setTab('timer'); 'timer'" >/dev/null
sleep 0.6
check "timer kept its project and type while on other tabs" "Thesis:Writing" \
    "$(ev "const page = $IND._panel._pages.get('timer'); (page._selectedProject()?.name || '') + ':' + (page._selectedType()?.name || '')")"
check "switching project clears the task type" "Reading list:true:true:Task Type" \
    "$(ev "const page = $IND._panel._pages.get('timer'); page._selectProject('$READING_ID'); [page._selectedProject()?.name, page._typeId === '', page._selectedType() === null, page.typeDd.label.text].join(':')")"
ev "const page = $IND._panel._pages.get('timer'); page._openTypeDropdown(page.typeDd.button); 'open'" >/dev/null
sleep 0.3
check "task type dropdown follows the selected project" "Notes | To create or edit task types, go to Projects." "$(popup_labels)"
capture project-switch-type-dropdown 1.0 || true
ev "const p = $IND._panel; const page = p._pages.get('timer'); p.overlay.closeMenu(); page._selectType('$TYPE2_ID'); 'selected'" >/dev/null
check "task type selected under the new project" "Reading list:Notes:Notes" \
    "$(ev "const page = $IND._panel._pages.get('timer'); (page._selectedProject()?.name || '') + ':' + (page._selectedType()?.name || '') + ':' + page.typeDd.label.text")"
ev "const page = $IND._panel._pages.get('timer'); page._selectProject('$PROJECT_ID'); page._openTypeDropdown(page.typeDd.button); 'back'" >/dev/null
sleep 0.3
check "switching back clears the previous type" "Thesis:true" \
    "$(ev "const page = $IND._panel._pages.get('timer'); (page._selectedProject()?.name || '') + ':' + (page._typeId === '')")"
check "task type options return to the first project" "Writing | To create or edit task types, go to Projects." "$(popup_labels)"
ev "$IND._panel.overlay.closeMenu(); 'closed'" >/dev/null
sleep 0.5

# Delete the tracked entry through the real confirmation dialog.
check "previous entries show both entries" "2" \
    "$(ev "$IND._panel._pages.get('timer').entriesList.get_children().length")"
ev "const p = $IND._panel; const page = p._pages.get('timer'); const row = page.entriesList.get_children().find(r => r.get_children()[1].text === 'Edited chapter'); const btn = row.get_last_child().get_last_child(); btn.emit('clicked', btn); 'delete-clicked'" >/dev/null
sleep 0.5
check "delete entry dialog opens" "true" "$(ev "$IND._panel.overlay.dialogOpen")"
capture delete-entry 1.0 || true
ev "const p = $IND._panel; const card = p.overlay._dialog.card; const find = (a, pred) => { if (pred(a)) return a; const kids = a.get_children ? a.get_children() : []; for (const k of kids) { const r = find(k, pred); if (r) return r; } return null; }; const btn = find(card, a => a instanceof imports.gi.St.Button && !!find(a, x => x instanceof imports.gi.St.Label && x.text === 'Delete')); btn.emit('clicked', btn); 'delete-save'" >/dev/null
sleep 1.0
check "delete entry dialog closes" "false" "$(ev "$IND._panel.overlay.dialogOpen")"
EVENTS="$(call_json GetEntries "'$PROJECT_ID'")"
check "deleted entry is gone and the manual entry remains" "1:Manual review" \
    "$(python3 -c 'import json,sys; es=json.load(sys.stdin)["entries"]; print(str(len(es)) + ":" + es[0]["task_name"])' <<< "$EVENTS")"
check "entries panel shows one row after delete" "1:Manual review" \
    "$(ev "const page = $IND._panel._pages.get('timer'); const rows = page.entriesList.get_children(); rows.length + ':' + rows[0].get_children()[1].text")"

# Settings page renders and validates empty Client ID without network.
ev "const p = $IND._panel; p.setTab('settings'); 'settings'" >/dev/null
sleep 0.5
check "settings starts disconnected" "true:false" \
    "$(ev "const page = $IND._panel._pages.get('settings'); page.disconnectedBox.visible + ':' + page.connectedBox.visible")"
ev "const page = $IND._panel._pages.get('settings'); page.clientIdEntry.text = ''; page._onConnectClicked(); 'connect-called'" >/dev/null
sleep 0.4
check "empty client ID shows local validation" "true" \
    "$(ev "const page = $IND._panel._pages.get('settings'); page.clientError.visible && page.clientError.text.length > 0")"
check "backup card hidden while disconnected" "false" \
    "$(ev "$IND._panel._pages.get('settings').backupCard.visible")"
capture settings 1.0 || true

# Light theme parity check while the Timer tab is visible.
ev "new imports.gi.Gio.Settings({schema_id: 'org.gnome.desktop.interface'}).set_string('color-scheme', 'default'); 'light'" >/dev/null
sleep 0.4
check "light theme class applied" "true" "$(ev "$IND._panel.root.has_style_class_name('tt-light')")"
check "blue accent stays applied in light theme" "true" "$(ev "$IND._panel.root.has_style_class_name('tt-accent-blue')")"
ev "const p = $IND._panel; p.setTab('timer'); 'timer'" >/dev/null
sleep 0.5

# Close the panel and disable the extension cleanly.
ev "$IND.menu.close(); 'closed'" >/dev/null
sleep 0.5
gnome-extensions disable "$UUID" >/dev/null 2>&1 || true
sleep 0.7
STATE="$(gnome-extensions info "$UUID" 2>/dev/null | sed -n 's/.*: *\(ACTIVE\|ERROR\|INACTIVE\|OUT OF DATE\).*/\1/p' | head -1)"
check "extension disables cleanly" "INACTIVE" "$STATE"
check "indicator removed from the top bar" "false" "$(ev "!!$IND")"

CHECK_LOG="$RT/shell-check.log"
cp "$SHELL_LOG" "$CHECK_LOG"

echo "INFO  service log tail:"
tail -12 "$SERVICE_LOG" | sed 's/^/      /'
echo "INFO  shell log errors mentioning tracker:"
grep -iE "time tracker|time-tracker|gnome-shell-time-tracker|JS ERROR|Gjs-CRITICAL|tt-[a-z]" "$CHECK_LOG" | tail -30 | sed 's/^/      /' || true

if grep -q "JS ERROR" "$CHECK_LOG"; then
    fail "JS ERROR found in headless shell log"
fi
if grep -qE "Gjs-CRITICAL.*gnome-shell-time-tracker|gnome-shell-time-tracker.*Gjs-CRITICAL" "$CHECK_LOG"; then
    fail "Gjs-CRITICAL from the extension found in shell log"
fi

echo
if [[ "$FAIL" -eq 0 ]]; then echo "HEADLESS SMOKE PASSED"; else echo "$FAIL CHECK(S) FAILED"; fi
exit "$FAIL"
