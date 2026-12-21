#!/usr/bin/env bash
# Build the single .deb package that contains both the GNOME Shell extension
# and the background service. Optionally builds a standalone extension zip.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="${VERSION:-0.1.1}"
ARCH="all"
PKG="gnome-time-tracker"
UUID="gnome-shell-time-tracker@local"
OUT="$ROOT/dist"
BUILD="$ROOT/build/deb"
STAGE="$BUILD/${PKG}_${VERSION}_${ARCH}"
DEB="$OUT/${PKG}_${VERSION}_${ARCH}.deb"
MAINTAINER="${MAINTAINER:-Time Tracker <noreply@localhost>}"

for required in extension/extension.js extension/metadata.json extension/stylesheet.css \
                extension/lib/app.js extension/icons/sand-timer-symbolic.svg \
                service/gnome_time_tracker/__main__.py README.md; do
    if [[ ! -f "$required" ]]; then
        echo "Missing required file: $required" >&2
        exit 1
    fi
done

rm -rf "$STAGE"
mkdir -p "$STAGE/DEBIAN" \
         "$STAGE/usr/bin" \
         "$STAGE/usr/lib/gnome-time-tracker" \
         "$STAGE/usr/share/gnome-shell/extensions/$UUID" \
         "$STAGE/usr/share/dbus-1/services" \
         "$STAGE/usr/lib/systemd/user" \
         "$STAGE/etc/systemd/user/default.target.wants" \
         "$STAGE/usr/share/doc/$PKG"

# ---- Background service ----
cp -a service/gnome_time_tracker "$STAGE/usr/lib/gnome-time-tracker/"
find "$STAGE/usr/lib/gnome-time-tracker" -type d -name '__pycache__' -prune -exec rm -rf {} +
find "$STAGE/usr/lib/gnome-time-tracker" -type f -name '*.py[co]' -delete
install -m 755 packaging/gnome-time-tracker-service \
    "$STAGE/usr/bin/gnome-time-tracker-service"
install -m 644 packaging/dev.gnometracker.TimeTracker.service \
    "$STAGE/usr/share/dbus-1/services/dev.gnometracker.TimeTracker.service"
install -m 644 packaging/gnome-time-tracker.service \
    "$STAGE/usr/lib/systemd/user/gnome-time-tracker.service"
# Same link that `systemctl --global enable gnome-time-tracker.service` makes:
# start the service at login for every user. Users can still stop or disable it.
ln -s /usr/lib/systemd/user/gnome-time-tracker.service \
    "$STAGE/etc/systemd/user/default.target.wants/gnome-time-tracker.service"

# ---- GNOME Shell extension ----
EXT_DIR="$STAGE/usr/share/gnome-shell/extensions/$UUID"
install -m 644 extension/metadata.json extension/extension.js extension/stylesheet.css "$EXT_DIR/"
cp -a extension/lib "$EXT_DIR/lib"
cp -a extension/icons "$EXT_DIR/icons"
mkdir -p "$EXT_DIR/lib"
find "$EXT_DIR" -type d -name '__pycache__' -prune -exec rm -rf {} +

# ---- Documentation ----
install -m 644 README.md "$STAGE/usr/share/doc/$PKG/README.md"

# ---- Optional default GitHub App Client ID (public, not a secret) ----
CLIENT_ID="${GITHUB_CLIENT_ID:-}"
if [[ -z "$CLIENT_ID" && -f "$ROOT/config/github-client-id" ]]; then
    CLIENT_ID="$(head -n 1 "$ROOT/config/github-client-id" | tr -d '\r\n')"
fi
if [[ -n "$CLIENT_ID" ]]; then
    install -d "$STAGE/etc/gnome-time-tracker"
    printf '%s\n' "$CLIENT_ID" > "$STAGE/etc/gnome-time-tracker/github-client-id"
    chmod 644 "$STAGE/etc/gnome-time-tracker/github-client-id"
fi

# ---- Debian metadata ----
INSTALLED_SIZE="$(du -sk "$STAGE" | cut -f1)"
cat > "$STAGE/DEBIAN/control" <<EOF
Package: $PKG
Version: $VERSION
Section: utils
Priority: optional
Architecture: $ARCH
Depends: python3 (>= 3.10), python3-gi, gir1.2-glib-2.0, gir1.2-secret-1, gnome-shell (>= 50)
Installed-Size: $INSTALLED_SIZE
Maintainer: $MAINTAINER
Description: top-bar time tracker with GitHub backup
 A GNOME Shell 50 popup time tracker with projects, task types, manual
 entries, daily/weekly/monthly/yearly reports, and automatic backup to a
 private GitHub repository. The popup is attached to the top-bar timer icon.
EOF
chmod 644 "$STAGE/DEBIAN/control"
chmod 755 "$STAGE/DEBIAN"
# Normalize modes: files are readable by all, executables stay executable,
# and nothing in the package is group/world writable.
chmod -R u=rwX,go=rX "$STAGE"
(cd "$STAGE" && find usr etc -type f -print0 | sort -z | xargs -0 md5sum > DEBIAN/md5sums)
chmod 644 "$STAGE/DEBIAN/md5sums"

mkdir -p "$OUT"
rm -f "$DEB"
dpkg-deb --build --root-owner-group "$STAGE" "$DEB" >/dev/null

# ---- Standalone extension zip (optional developer artifact) ----
if command -v gnome-extensions >/dev/null 2>&1; then
    rm -f "$OUT/${UUID}.shell-extension.zip"
    gnome-extensions pack extension \
        --force \
        --extra-source=lib \
        --extra-source=icons \
        --out-dir "$OUT" >/dev/null
fi

echo "Built: $DEB"
if [[ -f "$OUT/${UUID}.shell-extension.zip" ]]; then
    echo "Built: $OUT/${UUID}.shell-extension.zip"
fi
