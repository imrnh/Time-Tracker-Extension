#!/usr/bin/env python3
"""Tiny helper for the headless smoke test.

Starts a GNOME Shell screencast, keeps the D-Bus connection alive while the
recording runs, stops it, and prints the filename that GNOME Shell used.
"""
import sys
import time

import gi

gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib  # noqa: E402

DEST = 'org.gnome.Shell.Screencast'
PATH = '/org/gnome/Shell/Screencast'
IFACE = 'org.gnome.Shell.Screencast'


def main():
    if len(sys.argv) < 2:
        print('usage: smoke_record.py FILENAME_WITHOUT_EXT [SECONDS]', file=sys.stderr)
        return 2
    base = sys.argv[1]
    seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 1.2

    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        options = {'draw-cursor': GLib.Variant('b', False)}
        reply = bus.call_sync(
            DEST,
            PATH,
            IFACE,
            'Screencast',
            GLib.Variant('(sa{sv})', (base, options)),
            GLib.VariantType('(bs)'),
            Gio.DBusCallFlags.NONE,
            10000,
            None,
        )
        ok, filename = reply.unpack()
        if not ok or not filename:
            print('Screencast returned no recording', file=sys.stderr)
            return 3
        time.sleep(seconds)
        bus.call_sync(
            DEST,
            PATH,
            IFACE,
            'StopScreencast',
            None,
            GLib.VariantType('(b)'),
            Gio.DBusCallFlags.NONE,
            8000,
            None,
        )
        print(filename)
        return 0
    except Exception as error:  # noqa: BLE001 - helper reports all errors
        print(f'Screencast failed: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
