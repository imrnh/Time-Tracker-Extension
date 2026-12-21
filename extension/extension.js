import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {TimeTrackerPanel} from './lib/app.js';
import {formatClock} from './lib/format.js';
import {ServiceClient} from './lib/service.js';

const TICK_INTERVAL_MS = 250;

/**
 * The whole interface is a single non-activating menu item. It must not react
 * to hover or activation, or the main popup would close when inner controls
 * are used.
 */
const ContentItem = GObject.registerClass(
class ContentItem extends PopupMenu.PopupBaseMenuItem {
    _init(root) {
        super._init({
            reactive: false,
            can_focus: false,
            activate: false,
            style_class: 'tt-menu-item',
        });
        this.add_child(root);
    }
});

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extension) {
        super._init(1.0, 'Time Tracker', false);

        this._extension = extension;
        this._destroyed = false;
        this._actorDestroyed = false;
        this._snapshot = null;
        this._tickId = 0;
        this._menuOpenId = 0;

        this._box = new St.BoxLayout({
            style_class: 'tt-panel-button',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._icon = new St.Icon({
            gicon: Gio.icon_new_for_string(`${extension.path}/icons/sand-timer-symbolic.svg`),
            icon_size: 16,
            style_class: 'system-status-icon tt-panel-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._timeLabel = new St.Label({
            text: '00:00',
            style_class: 'tt-panel-time',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._box.add_child(this._icon);
        this._box.add_child(this._timeLabel);
        this.add_child(this._box);

        // Remove the default popup padding so the fixed 900×640 content
        // defines the menu surface. The native popup keeps its background,
        // rounded corners, shadow and arrow.
        this.menu.box.add_style_class_name('tt-panel-menu');

        this._service = new ServiceClient();
        this._panel = new TimeTrackerPanel({
            service: this._service,
            onSnapshot: snapshot => this._onSnapshot(snapshot),
            closePanel: () => {
                if (!this._destroyed && this.menu?.isOpen)
                    this.menu.close();
            },
        });

        const item = new ContentItem(this._panel.root);
        this.menu.addMenuItem(item);

        this._menuOpenId = this.menu.connect('open-state-changed', (menu, isOpen) => {
            if (this._destroyed || !this._panel)
                return;
            if (isOpen)
                this._panel.onOpen();
            else
                this._panel.onClosed();
        });

        // During a session shutdown the panel can be disposed from C before
        // the extension is disabled. Stop the tick timeout then, so it cannot
        // touch disposed actors.
        this.connect('destroy', () => {
            this._actorDestroyed = true;
            if (this._tickId) {
                GLib.source_remove(this._tickId);
                this._tickId = 0;
            }
        });

        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_INTERVAL_MS, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });

        this._panel.start();
    }

    _onSnapshot(snapshot) {
        if (this._destroyed)
            return;
        this._snapshot = snapshot || null;
        this._tick();
    }

    _tick() {
        if (this._destroyed || this._actorDestroyed)
            return;

        const active = this._snapshot?.active || null;
        const running = !!active && Number.isFinite(Number(active.start_ts));

        if (running) {
            const elapsed = Math.max(
                0,
                Math.floor(Date.now() / 1000 - Number(active.start_ts))
            );
            const text = formatClock(elapsed);
            if (this._icon.visible)
                this._icon.hide();
            if (!this._timeLabel.visible)
                this._timeLabel.show();
            if (this._timeLabel.text !== text)
                this._timeLabel.text = text;
        } else {
            if (this._timeLabel.visible)
                this._timeLabel.hide();
            if (!this._icon.visible)
                this._icon.show();
        }

        if (this._panel)
            this._panel.tick();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._menuOpenId && this.menu) {
            this.menu.disconnect(this._menuOpenId);
            this._menuOpenId = 0;
        }

        const panel = this._panel;
        this._panel = null;
        if (panel)
            panel.destroy();
        this._service = null;
        this._snapshot = null;

        super.destroy();
    }
});

export default class TimeTrackerExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
