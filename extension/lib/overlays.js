import Clutter from 'gi://Clutter';
import St from 'gi://St';

import {
    clearChildren,
    divider,
    ellipsize,
    hbox,
    icon,
    label,
    makeScroll,
    vbox,
    wrapLabel,
} from './widgets.js';

export const PANEL_WIDTH = 900;
export const PANEL_HEIGHT = 640;

/**
 * Owns the in-panel overlay layers:
 *   - modalLayer: centered dialogs above the page content
 *   - anchorLayer: dropdown popovers above both the page and dialogs
 *
 * The layers are children of the fixed-size panel root. No nested GNOME
 * PopupMenu grabs are used, so the main attached menu stays open.
 */
export class OverlayHost {
    constructor(root) {
        this.root = root;
        this._menu = null;
        this._dialog = null;
        this._destroyed = false;

        this.modalLayer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            reactive: false,
            visible: false,
            x_expand: true,
            y_expand: true,
        });

        this.anchorLayer = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            reactive: false,
            visible: false,
            x_expand: true,
            y_expand: true,
        });

        root.add_child(this.modalLayer);
        root.add_child(this.anchorLayer);
    }

    get menuOpen() {
        return !!this._menu;
    }

    get dialogOpen() {
        return !!this._dialog;
    }

    /**
     * Open an anchored dropdown list. Items: [{label, selected, onActivate}].
     * `note` is a non-selectable muted note below a divider.
     */
    openDropdown({anchor, items = [], note = '', emptyText = 'No options', width = 344}) {
        if (this._destroyed || !anchor)
            return;

        this.closeMenu();

        const popup = vbox('tt-popover', [], {
            width,
            reactive: true,
        });

        const listBox = vbox('tt-popover-list');
        const count = items.length;

        if (count === 0) {
            const empty = wrapLabel(emptyText, 'tt-popover-empty', width - 44);
            listBox.add_child(empty);
        } else {
            for (const item of items) {
                const mark = icon('object-select-symbolic', {
                    size: 14,
                    styleClass: 'tt-icon tt-selected-mark',
                });
                mark.visible = !!item.selected;

                const text = label(item.label, 'tt-popover-item-label', {
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                ellipsize(text);

                const inner = hbox('tt-popover-item-box', [mark, text], {
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });

                const btn = new St.Button({
                    style_class: item.selected
                        ? 'tt-popover-item tt-selected'
                        : 'tt-popover-item',
                    can_focus: true,
                    reactive: true,
                    x_expand: true,
                    child: inner,
                    accessible_name: item.label,
                });
                btn.connect('clicked', () => {
                    if (this._destroyed)
                        return;
                    this.closeMenu();
                    if (item.onActivate)
                        item.onActivate();
                });
                listBox.add_child(btn);
            }
        }

        const rowHeight = 36;
        const maxVisible = 6;
        const scrollHeight = count === 0
            ? 58
            : Math.min(count, maxVisible) * rowHeight + 6;

        const scroll = makeScroll(listBox, {
            styleClass: 'tt-popover-scroll',
            height: scrollHeight,
            xExpand: true,
            yExpand: false,
            vPolicy: count > maxVisible
                ? St.PolicyType.AUTOMATIC
                : St.PolicyType.NEVER,
            overlay: true,
        });
        popup.add_child(scroll);

        if (note) {
            popup.add_child(divider());
            const noteLabel = wrapLabel(note, 'tt-note tt-popover-note', width - 44);
            const wrap = vbox('tt-popover-note-wrap', [noteLabel], {
                x_expand: true,
            });
            popup.add_child(wrap);
        }

        const scrim = new St.Button({
            style_class: 'tt-scrim tt-scrim-menu',
            reactive: true,
            can_focus: false,
            width: PANEL_WIDTH,
            height: PANEL_HEIGHT,
        });
        scrim.set_position(0, 0);
        scrim.connect('clicked', () => {
            if (!this._destroyed)
                this.closeMenu();
        });

        this.anchorLayer.add_child(scrim);
        this.anchorLayer.add_child(popup);
        this.anchorLayer.show();

        // Position after the popup has been added so preferred sizes resolve.
        let popupWidth = width;
        let popupHeight = 0;
        try {
            const [minW, natW] = popup.get_preferred_width(-1);
            const [minH, natH] = popup.get_preferred_height(Math.max(minW, natW));
            popupWidth = Math.max(width, minW, natW);
            popupHeight = Math.max(minH, natH);
        } catch (error) {
            popupHeight = scrollHeight + (note ? 68 : 0) + 14;
        }

        let ax = 0;
        let ay = 0;
        let rx = 0;
        let ry = 0;
        try {
            [ax, ay] = anchor.get_transformed_position();
            [rx, ry] = this.root.get_transformed_position();
        } catch (error) {
            // Keep default positions; the popup still opens inside the panel.
        }

        const anchorW = Number(anchor.width) || 0;
        const anchorH = Number(anchor.height) || 34;
        const anchorX = ax - rx;
        const anchorY = ay - ry;

        let x = Math.round(anchorX);
        if (x + popupWidth > PANEL_WIDTH - 8)
            x = Math.round(anchorX + anchorW - popupWidth);
        x = Math.max(8, Math.min(x, PANEL_WIDTH - popupWidth - 8));

        let y = Math.round(anchorY + anchorH + 6);
        if (popupHeight > 0 && y + popupHeight > PANEL_HEIGHT - 8)
            y = Math.max(8, Math.round(anchorY - popupHeight - 6));

        popup.set_position(x, y);
        scrim.grab_key_focus();

        this._menu = {scrim, popup};
    }

    closeMenu() {
        const menu = this._menu;
        if (!menu)
            return;
        this._menu = null;
        if (menu.scrim)
            menu.scrim.destroy();
        if (menu.popup)
            menu.popup.destroy();
        this.anchorLayer?.hide();
    }

    /**
     * Open a centered dialog. The caller keeps ownership of updating widgets
     * while it is open; the card is destroyed when the dialog closes.
     */
    openDialog(card, {onClose = null} = {}) {
        if (this._destroyed || !card)
            return;

        this.closeMenu();
        this.closeDialog(false);

        const scrim = new St.Button({
            style_class: 'tt-scrim',
            reactive: true,
            can_focus: false,
            x_expand: true,
            y_expand: true,
        });

        card.reactive = true;
        card.x_expand = false;
        card.y_expand = false;
        card.x_align = Clutter.ActorAlign.CENTER;
        card.y_align = Clutter.ActorAlign.CENTER;

        this.modalLayer.add_child(scrim);
        this.modalLayer.add_child(card);
        this.modalLayer.show();

        scrim.connect('clicked', () => {
            if (!this._destroyed)
                this.closeDialog(true);
        });

        this._dialog = {scrim, card, onClose};
        scrim.grab_key_focus();
    }

    closeDialog(notify = true) {
        const dialog = this._dialog;
        if (!dialog)
            return;
        this._dialog = null;

        if (dialog.scrim)
            dialog.scrim.destroy();
        if (dialog.card)
            dialog.card.destroy();
        this.modalLayer?.hide();
        clearChildren(this.modalLayer);

        if (notify && dialog.onClose)
            dialog.onClose();
    }

    closeAll(notify = false) {
        this.closeMenu();
        this.closeDialog(notify);
    }

    destroy() {
        if (this._destroyed)
            return;
        this.closeAll(false);
        this._destroyed = true;
        if (this.modalLayer) {
            this.modalLayer.destroy();
            this.modalLayer = null;
        }
        if (this.anchorLayer) {
            this.anchorLayer.destroy();
            this.anchorLayer = null;
        }
        this.root = null;
    }
}
