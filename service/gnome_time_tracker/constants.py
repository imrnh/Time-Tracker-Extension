"""Shared names and constants for the Time Tracker service."""

APP_NAME = "gnome-time-tracker"
BUS_NAME = "dev.gnometracker.TimeTracker"
OBJECT_PATH = "/dev/gnometracker/TimeTracker"
INTERFACE = "dev.gnometracker.TimeTracker"
EXTENSION_UUID = "gnome-shell-time-tracker@local"
KEYRING_LABEL = "GNOME Time Tracker GitHub tokens"
KEYRING_KIND = "github-tokens"
DEFAULT_GITHUB_CLIENT_ID_FILE = "/etc/gnome-time-tracker/github-client-id"
GITHUB_CLIENT_ID_ENV = "GNOME_TIME_TRACKER_GITHUB_CLIENT_ID"
DATA_DIR_ENV = "GNOME_TIME_TRACKER_DATA_DIR"

DEFAULT_VERIFICATION_URI = "https://github.com/login/device"
GITHUB_API_BASE = "https://api.github.com"
GITHUB_OAUTH_BASE = "https://github.com"
GITHUB_API_VERSION = "2026-03-10"
BACKUP_PATH_PREFIX = "data/devices"
DEFAULT_REPO_NAME = "gnome-time-tracker-data"

SCHEMA_VERSION = 1
MAX_NAME_LENGTH = 120
