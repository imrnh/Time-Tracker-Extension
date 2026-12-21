"""Command line entry point for the background service."""

from __future__ import annotations

import argparse
import logging
import os
import sys

from .constants import DATA_DIR_ENV


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="gnome-time-tracker-service")
    parser.add_argument("--data-dir", help="Override the local data directory (development/tests).")
    parser.add_argument(
        "--no-extension-enable",
        action="store_true",
        help="Do not try to enable the GNOME Shell extension at startup.",
    )
    parser.add_argument(
        "--log-level",
        default=os.environ.get("GNOME_TIME_TRACKER_LOG_LEVEL", "INFO"),
        help="Logging level (DEBUG, INFO, WARNING, ERROR).",
    )
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=getattr(logging, str(args.log_level).upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    if args.data_dir:
        os.environ[DATA_DIR_ENV] = os.path.abspath(os.path.expanduser(args.data_dir))

    from .service import TimeTrackerService

    service = TimeTrackerService(enable_extension=not args.no_extension_enable)
    return service.run()


if __name__ == "__main__":
    sys.exit(main())
