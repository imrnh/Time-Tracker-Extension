import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {OverlayHost, PANEL_HEIGHT, PANEL_WIDTH} from './overlays.js';
import {DashboardPage} from './pages/dashboard.js';
import {ManualEntryPage} from './pages/manual.js';
import {ProjectsPage} from './pages/projects.js';
import {SettingsPage} from './pages/settings.js';
import {TimerPage} from './pages/timer.js';
import {
    hbox,
    icon,
    label,
    spacer,
    vbox,
    wrapLabel,
} from './widgets.js';

const TABS = [
    {id: 'timer', label: 'Timer', Page: TimerPage},
    {id: 'manual', label: 'Manual Entry', Page: ManualEntryPage},
    {id: 'dashboard', label: 'Dashboard', Page: DashboardPage},
    {id: 'projects', label: 'Projects', Page: ProjectsPage},
    {id: 'settings', label: 'Settings', Page: SettingsPage},
];

const KNOWN_ACCENTS = new Set([
    'blue', 'teal', 'green', 'yellow', 'orange', 'red', 'pink', 'purple', 'slate',
]);

export class TimeTrackerPanel {
    constructor({service, onSnapshot = null, closePanel = null}) {
        this._service = service;
        this._onSnapshot = onSnapshot;
        this._closePanel = closePanel;

        this._destroyed = false;
        this._snapshot = null;
        this._isOpen = false;
        this._activeTab = 'timer';
        this._serviceUnavailable = false;
        this._refreshSeq = 0;
        this._refreshTimeoutId = 0;
        this._retryId = 0;
        this._pages = new Map();
        this._tabButtons = new Map();
        this._settings = null;
        this._schemeHandlerId = 0;
        this._accentHandlerId = 0;
        this._schemeClass = '';
        this._accentClass = '';

        this.root = new St.Widget({
            width: PANEL_WIDTH,
            height: PANEL_HEIGHT,
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            style_class: 'tt-root',
        });

        this._setupTheme();
        this._buildShell();

        this.overlay = new OverlayHost(this.root);
        this._updateTabStyles();

        const app = this;
        this._ctx = {
            overlay: this.overlay,
            call: (method, variant) => app.call(method, variant),
            mutate: (method, variant) => app.mutate(method, variant),
            closePanel: () => app._closePanelNow(),
            setTab: id => app.setTab(id),
            refresh: () => app.refresh(),
        };

        // Pages need the context during construction, so build them after the
        // context object exists. The shell and overlay are already in place.
        this._createPages();

        this._applyTheme();
        this._service.subscribe(() => this.onServiceSignal());
    }

    _setupTheme() {
        try {
            this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            this._schemeHandlerId = this._settings.connect(
                'changed::color-scheme',
                () => this._applyTheme()
            );
            try {
                this._accentHandlerId = this._settings.connect(
                    'changed::accent-color',
                    () => this._applyTheme()
                );
            } catch (error) {
                this._accentHandlerId = 0;
            }
        } catch (error) {
            this._settings = null;
        }
    }

    _applyTheme() {
        if (this._destroyed || !this.root)
            return;

        let scheme = 'light';
        let accent = 'blue';
        if (this._settings) {
            try {
                const rawScheme = this._settings.get_string('color-scheme');
                scheme = rawScheme === 'prefer-dark' ? 'dark' : 'light';
            } catch (error) {
                scheme = 'light';
            }
            try {
                const rawAccent = this._settings.get_string('accent-color');
                if (KNOWN_ACCENTS.has(rawAccent))
                    accent = rawAccent;
            } catch (error) {
                accent = 'blue';
            }
        }

        const schemeClass = `tt-${scheme}`;
        if (this._schemeClass !== schemeClass) {
            if (this._schemeClass)
                this.root.remove_style_class_name(this._schemeClass);
            this.root.add_style_class_name(schemeClass);
            this._schemeClass = schemeClass;
        }

        const accentClass = `tt-accent-${accent}`;
        if (this._accentClass !== accentClass) {
            if (this._accentClass)
                this.root.remove_style_class_name(this._accentClass);
            this.root.add_style_class_name(accentClass);
            this._accentClass = accentClass;
        }
    }

    _buildShell() {
        this.tabbar = hbox('tt-tabbar', [], {x_expand: true});
        for (const tab of TABS) {
            const textLabel = label(tab.label, 'tt-tab-label');
            const btn = new St.Button({
                style_class: 'tt-tab',
                can_focus: true,
                reactive: true,
                x_align: Clutter.ActorAlign.START,
                child: textLabel,
                accessible_name: tab.label,
            });
            btn.connect('clicked', () => this.setTab(tab.id));
            this._tabButtons.set(tab.id, btn);
            this.tabbar.add_child(btn);
        }
        this.tabbar.add_child(spacer(true));

        this.banner = hbox('tt-banner', [
            icon('dialog-warning-symbolic', {size: 16, styleClass: 'tt-icon tt-banner-icon'}),
            wrapLabel('Background service is not running. Retrying…', 'tt-banner-text', 760),
        ], {x_expand: true});
        this.banner.hide();

        this.stack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        this.card = vbox('tt-card', [this.stack], {
            x_expand: true,
            y_expand: true,
        });

        this.syncDot = new St.Widget({
            style_class: 'tt-dot tt-dot-not-connected',
            width: 8,
            height: 8,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.syncLabel = label('Not connected', 'tt-sync-label');
        this.footer = hbox('tt-footer', [spacer(true), this.syncDot, this.syncLabel], {
            x_expand: true,
        });

        this.shell = vbox('tt-shell', [
            this.tabbar,
            this.banner,
            this.card,
            this.footer,
        ], {x_expand: true, y_expand: true});

        this.root.add_child(this.shell);
    }

    _createPages() {
        for (const tab of TABS) {
            const page = new tab.Page(this._ctx);
            this._pages.set(tab.id, page);
            this.stack.add_child(page.root);
            page.root.hide();
        }

        const first = this._pages.get(this._activeTab);
        if (first)
            first.root.show();
    }

    _updateTabStyles() {
        for (const [id, btn] of this._tabButtons) {
            btn.style_class = id === this._activeTab ? 'tt-tab tt-active' : 'tt-tab';
        }
    }

    setTab(id) {
        if (this._destroyed || !this._pages.has(id))
            return;
        if (id === this._activeTab) {
            const current = this._pages.get(id);
            if (this._isOpen && this._snapshot)
                current?.refresh?.();
            return;
        }

        this.overlay.closeAll(true);
        const previous = this._pages.get(this._activeTab);
        if (previous)
            previous.root.hide();

        this._activeTab = id;
        this._updateTabStyles();

        const page = this._pages.get(id);
        if (page) {
            page.root.show();
            if (page.onShow)
                page.onShow();
            if (this._snapshot)
                page.refresh?.();
        }

        this._focusActivePageLater();
    }

    _setServiceUnavailable() {
        if (this._destroyed)
            return;
        this._serviceUnavailable = true;
        this.banner.show();

        this.syncLabel.text = 'Not connected';
        this.syncDot.style_class = 'tt-dot tt-dot-not-connected';

        if (this._onSnapshot)
            this._onSnapshot(null);

        if (!this._retryId) {
            this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                this._retryId = 0;
                if (!this._destroyed)
                    this.refresh();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _setServiceAvailable() {
        if (this._destroyed)
            return;
        this._serviceUnavailable = false;
        this.banner.hide();
        if (this._retryId) {
            GLib.source_remove(this._retryId);
            this._retryId = 0;
        }
    }

    call(method, variant = null) {
        if (this._destroyed)
            return Promise.resolve({ok: false, error: 'Closed'});

        return this._service.call(method, variant).then(res => {
            if (this._destroyed)
                return {ok: false, error: 'Closed'};
            this._setServiceAvailable();
            return res;
        }).catch(() => {
            if (!this._destroyed)
                this._setServiceUnavailable();
            return {ok: false, error: 'Background service is not available.'};
        });
    }

    _scheduleRefresh(delayMs = 60) {
        if (this._destroyed || this._refreshTimeoutId)
            return;
        this._refreshTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._refreshTimeoutId = 0;
            if (!this._destroyed)
                this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    onServiceSignal() {
        if (this._destroyed)
            return;
        this._scheduleRefresh(60);
    }

    refresh() {
        if (this._destroyed)
            return;

        const seq = ++this._refreshSeq;
        let request;
        try {
            request = this._service.call('GetSnapshot');
        } catch (error) {
            this._setServiceUnavailable();
            return;
        }

        request.then(snapshot => {
            if (this._destroyed || seq !== this._refreshSeq)
                return;
            if (!snapshot || typeof snapshot !== 'object' || snapshot.version === undefined) {
                this._setServiceUnavailable();
                return;
            }
            this._setServiceAvailable();
            this._applySnapshot(snapshot);
            if (this._isOpen)
                this._refreshActivePage();
        }).catch(() => {
            if (this._destroyed || seq !== this._refreshSeq)
                return;
            this._setServiceUnavailable();
        });
    }

    _applySnapshot(snapshot) {
        if (this._destroyed)
            return;
        this._snapshot = snapshot;
        for (const page of this._pages.values())
            page.setSnapshot(snapshot);

        const sync = snapshot?.sync || {};
        const syncState = sync.state || 'not_connected';
        const dotClass = String(syncState).replace(/_/g, '-');
        const safeDot = ['synced', 'pending', 'not-connected'].includes(dotClass)
            ? dotClass
            : 'not-connected';
        this.syncLabel.text = sync.label || 'Not connected';
        this.syncDot.style_class = `tt-dot tt-dot-${safeDot}`;

        if (this._onSnapshot)
            this._onSnapshot(snapshot);
    }

    async mutate(method, variant = null) {
        const result = await this.call(method, variant);
        if (this._destroyed)
            return {ok: false, error: 'Closed'};

        if (result && result.ok) {
            if (result.snapshot && typeof result.snapshot === 'object') {
                this._applySnapshot(result.snapshot);
                if (this._isOpen)
                    this._refreshActivePage();
            } else {
                this._scheduleRefresh(20);
            }
        }
        return result;
    }

    _refreshActivePage() {
        if (this._destroyed)
            return;
        const page = this._pages.get(this._activeTab);
        if (page && typeof page.refresh === 'function')
            page.refresh();
    }

    _focusActivePageLater() {
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._destroyed || !this._isOpen || this.overlay.menuOpen || this.overlay.dialogOpen)
                return GLib.SOURCE_REMOVE;
            const page = this._pages.get(this._activeTab);
            if (page && typeof page.focusInput === 'function') {
                try {
                    page.focusInput();
                } catch (error) {
                    // Focus is best-effort only.
                }
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    onOpen() {
        if (this._destroyed)
            return;
        this._isOpen = true;
        this.overlay.closeAll(true);
        const page = this._pages.get(this._activeTab);
        if (page && typeof page.onShow === 'function')
            page.onShow();
        this.refresh();
        this._focusActivePageLater();
    }

    onClosed() {
        if (this._destroyed)
            return;
        this._isOpen = false;
        this.overlay.closeAll(true);
    }

    tick() {
        if (this._destroyed)
            return;
        const page = this._pages.get(this._activeTab);
        if (page && typeof page.tick === 'function')
            page.tick();
    }

    start() {
        if (!this._destroyed)
            this.refresh();
    }

    _closePanelNow() {
        if (this._closePanel && !this._destroyed)
            this._closePanel();
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._refreshTimeoutId) {
            GLib.source_remove(this._refreshTimeoutId);
            this._refreshTimeoutId = 0;
        }
        if (this._retryId) {
            GLib.source_remove(this._retryId);
            this._retryId = 0;
        }

        if (this._settings) {
            try {
                if (this._schemeHandlerId)
                    this._settings.disconnect(this._schemeHandlerId);
                if (this._accentHandlerId)
                    this._settings.disconnect(this._accentHandlerId);
            } catch (error) {
                // Settings may already be gone during session shutdown.
            }
            this._settings = null;
            this._schemeHandlerId = 0;
            this._accentHandlerId = 0;
        }

        for (const page of this._pages.values()) {
            try {
                page.destroy();
            } catch (error) {
                // Continue cleaning other pages.
            }
        }
        this._pages.clear();
        this._tabButtons.clear();

        if (this.overlay) {
            this.overlay.destroy();
            this.overlay = null;
        }
        if (this._service) {
            this._service.destroy();
            this._service = null;
        }

        this._ctx = null;
        this._snapshot = null;
        this._onSnapshot = null;
        this._closePanel = null;
    }
}
