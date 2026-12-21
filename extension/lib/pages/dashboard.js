import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {formatDuration} from '../format.js';
import {
    clearChildren,
    ellipsize,
    hbox,
    iconButton,
    label,
    makeScroll,
    setEnabled,
    showMessage,
    spacer,
    vbox,
    wrapLabel,
} from '../widgets.js';

const PERIODS = [
    {id: 'day', label: 'Daily'},
    {id: 'week', label: 'Weekly'},
    {id: 'month', label: 'Monthly'},
    {id: 'year', label: 'Yearly'},
];

const BAR_TRACK_WIDTH = 430;

function formatError(res, fallback) {
    return res && typeof res.error === 'string' && res.error ? res.error : fallback;
}

export class DashboardPage {
    constructor(ctx) {
        this.ctx = ctx;
        this.root = vbox('tt-page tt-dash-page', [], {
            x_expand: true,
            y_expand: true,
        });

        this._destroyed = false;
        this._period = 'week';
        this._offset = 0;
        this._loadSeq = 0;
        this._loadedOnce = false;
        this._lastReport = null;
        this._periodButtons = new Map();

        this._build();
        this._updatePeriodStyles();
        this._updateNextButton();
    }

    _build() {
        const periodRow = hbox('tt-row-tight', []);
        for (const period of PERIODS) {
            const btn = new St.Button({
                style_class: 'tt-toggle tt-period-tab',
                can_focus: true,
                reactive: true,
                child: label(period.label, 'tt-period-label'),
                accessible_name: period.label,
            });
            btn.connect('clicked', () => this._setPeriod(period.id));
            this._periodButtons.set(period.id, btn);
            periodRow.add_child(btn);
        }

        this.prevBtn = iconButton('go-previous-symbolic', {
            styleClass: 'tt-btn tt-icon-btn',
            iconSize: 15,
            accessibleName: 'Previous period',
            onClicked: () => this._shift(-1),
        });
        this.nextBtn = iconButton('go-next-symbolic', {
            styleClass: 'tt-btn tt-icon-btn',
            iconSize: 15,
            accessibleName: 'Next period',
            onClicked: () => this._shift(1),
        });

        const topRow = hbox(
            'tt-row',
            [periodRow, spacer(true), this.prevBtn, this.nextBtn],
            {x_expand: true}
        );

        this.periodLabel = label('', 'tt-section-title', {
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        ellipsize(this.periodLabel);

        this.totalLabel = label('', 'tt-total', {
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const summaryRow = hbox(
            'tt-row',
            [this.periodLabel, this.totalLabel],
            {x_expand: true}
        );

        this.errorLabel = wrapLabel('', 'tt-error', 780);
        this.errorLabel.hide();

        this.content = vbox('tt-dash-content');
        this.scroll = makeScroll(this.content, {
            styleClass: 'tt-dash-scroll',
            xExpand: true,
            yExpand: true,
            vPolicy: St.PolicyType.AUTOMATIC,
        });

        this.root.add_child(topRow);
        this.root.add_child(summaryRow);
        this.root.add_child(this.errorLabel);
        this.root.add_child(this.scroll);
    }

    _updatePeriodStyles() {
        for (const [id, btn] of this._periodButtons) {
            btn.style_class = id === this._period
                ? 'tt-toggle tt-period-tab tt-toggle-active'
                : 'tt-toggle tt-period-tab';
        }
    }

    _updateNextButton() {
        setEnabled(this.nextBtn, this._offset < 0);
    }

    _setPeriod(period) {
        if (this._destroyed || this._period === period)
            return;
        this._period = period;
        this._offset = 0;
        this._updatePeriodStyles();
        this._updateNextButton();
        this.refresh();
    }

    _shift(delta) {
        if (this._destroyed)
            return;
        if (delta > 0 && this._offset >= 0)
            return;
        this._offset += delta;
        this._updateNextButton();
        this.refresh();
    }

    setSnapshot(snapshot) {
        // Dashboard data is fetched with GetDashboard when the page is visible
        // and whenever App reports a state change; no direct state is needed.
        this._snapshot = snapshot || null;
    }

    onShow() {
        this._updateNextButton();
    }

    refresh() {
        if (this._destroyed)
            return;
        const seq = ++this._loadSeq;
        const period = this._period;
        const offset = this._offset;
        showMessage(this.errorLabel, '');

        if (!this._loadedOnce) {
            clearChildren(this.content);
            this.content.add_child(wrapLabel('Loading report…', 'tt-empty', 760));
            this.periodLabel.text = 'Loading…';
        }

        this.ctx.call('GetDashboard', new GLib.Variant('(si)', [period, offset])).then(res => {
            if (this._destroyed || seq !== this._loadSeq)
                return;
            if (!res || !res.ok || !res.report) {
                showMessage(this.errorLabel, formatError(res, 'Could not load the report.'));
                if (!this._loadedOnce) {
                    this.periodLabel.text = '';
                    clearChildren(this.content);
                    this.content.add_child(wrapLabel('Report unavailable.', 'tt-empty', 760));
                }
                return;
            }
            this._loadedOnce = true;
            this._lastReport = res.report;
            this._renderReport(res.report);
        });
    }

    _renderReport(report) {
        this.periodLabel.text = report.label || '';
        const total = Number(report.total_seconds) || 0;
        this.totalLabel.text = `Total  ${formatDuration(total)}`;

        clearChildren(this.content);

        const byProject = Array.isArray(report.by_project) ? report.by_project : [];
        const byType = Array.isArray(report.by_type) ? report.by_type : [];

        if (total <= 0 || (byProject.length === 0 && byType.length === 0)) {
            this.content.add_child(wrapLabel(
                'No tracked time in this period.',
                'tt-empty',
                760
            ));
            return;
        }

        if (byProject.length > 0) {
            const maxProject = Math.max(...byProject.map(row => Number(row.seconds) || 0), 1);
            const section = vbox('tt-bar-section', [
                label('By project', 'tt-muted tt-small tt-section-caption'),
            ]);
            for (const row of byProject) {
                section.add_child(this._makeBarRow(
                    row.name || 'Unknown project',
                    Number(row.seconds) || 0,
                    maxProject
                ));
            }
            this.content.add_child(section);
        }

        if (byType.length > 0) {
            const maxType = Math.max(...byType.map(row => Number(row.seconds) || 0), 1);
            const section = vbox('tt-bar-section', [
                label('By task type', 'tt-muted tt-small tt-section-caption'),
            ]);
            for (const row of byType) {
                const projectName = row.project_name || 'Unknown project';
                const typeName = row.task_type_name || 'Unknown task type';
                section.add_child(this._makeBarRow(
                    `${projectName} · ${typeName}`,
                    Number(row.seconds) || 0,
                    maxType
                ));
            }
            this.content.add_child(section);
        }
    }

    _makeBarRow(labelText, seconds, maxSeconds) {
        const name = label(labelText, 'tt-bar-label', {
            width: 210,
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        ellipsize(name);

        const fraction = maxSeconds > 0 ? Math.max(0, Math.min(1, seconds / maxSeconds)) : 0;
        const fillWidth = seconds > 0 ? Math.max(4, Math.round(BAR_TRACK_WIDTH * fraction)) : 0;

        const fill = new St.Widget({
            style_class: 'tt-bar-fill',
            width: fillWidth,
            height: 10,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const track = hbox('tt-bar-track', [fill], {
            width: BAR_TRACK_WIDTH,
            height: 10,
            x_expand: false,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const value = label(formatDuration(seconds), 'tt-bar-value', {
            width: 78,
            x_expand: false,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        return hbox('tt-bar-row', [name, track, value], {x_expand: true});
    }

    tick() {
        // No live clock on this page.
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._loadSeq++;
        this._periodButtons.clear();
        this._lastReport = null;
        this._snapshot = null;
        this.ctx = null;
    }
}
