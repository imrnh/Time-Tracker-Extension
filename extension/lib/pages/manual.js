import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {
    epochFromLocalFields,
    isFutureEpoch,
    nowLocalParts,
    parseDurationMinutes,
    todayLocalYMD,
} from '../datetime.js';
import {
    button,
    createDropdownButton,
    entryField,
    hbox,
    label,
    setEnabled,
    setFieldInvalid,
    showMessage,
    spacer,
    vbox,
    wrapLabel,
} from '../widgets.js';

const NOTE_PROJECTS = 'To create or edit projects, go to Projects.';
const NOTE_TYPES = 'To create or edit task types, go to Projects.';

function formatError(res, fallback) {
    return res && typeof res.error === 'string' && res.error ? res.error : fallback;
}

function fieldGroup(title, entry) {
    return vbox('tt-col-tight', [
        label(title, 'tt-muted tt-small'),
        entry,
    ]);
}

export class ManualEntryPage {
    constructor(ctx) {
        this.ctx = ctx;
        this.root = vbox('tt-page tt-manual-page', [], {
            x_expand: true,
            y_expand: true,
        });

        this._destroyed = false;
        this._snapshot = null;
        this._projects = [];
        this._projectId = '';
        this._typeId = '';
        this._mode = 'range';
        this._busy = false;

        this._build();
    }

    _build() {
        this.taskEntry = entryField({
            hint: 'Task name',
            accessibleName: 'Task name',
            onChanged: () => this._clearFeedback(),
            onActivate: () => {
                if (!this._busy)
                    this._onSaveClicked();
            },
        });

        this.projectDd = createDropdownButton({
            accessibleName: 'Project',
            onClick: anchor => this._openProjectDropdown(anchor),
        });
        this.typeDd = createDropdownButton({
            accessibleName: 'Task type',
            onClick: anchor => this._openTypeDropdown(anchor),
        });

        const dropdownRow = hbox(
            'tt-row',
            [this.projectDd.button, this.typeDd.button],
            {x_expand: true}
        );

        this.rangeModeBtn = button('Start & end', {
            styleClass: 'tt-toggle',
            onClicked: () => this._setMode('range'),
        });
        this.durationModeBtn = button('Duration', {
            styleClass: 'tt-toggle',
            onClicked: () => this._setMode('duration'),
        });
        const modeRow = hbox('tt-row-tight', [this.rangeModeBtn, this.durationModeBtn], {
            x_expand: true,
        });

        this.dateEntry = entryField({
            hint: 'YYYY-MM-DD',
            width: 132,
            xExpand: false,
            accessibleName: 'Start date',
            onChanged: () => this._clearFeedback(),
        });
        this.startEntry = entryField({
            hint: 'HH:MM',
            width: 92,
            xExpand: false,
            accessibleName: 'Start time',
            onChanged: () => this._clearFeedback(),
        });
        this.endEntry = entryField({
            hint: 'HH:MM',
            width: 92,
            xExpand: false,
            accessibleName: 'End time',
            onChanged: () => this._clearFeedback(),
        });
        this.rangeBox = hbox('tt-row', [
            fieldGroup('Date', this.dateEntry),
            fieldGroup('Start', this.startEntry),
            fieldGroup('End', this.endEntry),
            label('Local time', 'tt-muted tt-small tt-baseline-note'),
        ], {x_expand: true});

        this.durDateEntry = entryField({
            hint: 'YYYY-MM-DD',
            width: 132,
            xExpand: false,
            accessibleName: 'Start date',
            onChanged: () => this._clearFeedback(),
        });
        this.durStartEntry = entryField({
            hint: 'HH:MM',
            width: 92,
            xExpand: false,
            accessibleName: 'Start time',
            onChanged: () => this._clearFeedback(),
        });
        this.minutesEntry = entryField({
            hint: 'Minutes',
            width: 120,
            xExpand: false,
            accessibleName: 'Duration in minutes',
            onChanged: () => this._clearFeedback(),
            onActivate: () => {
                if (!this._busy)
                    this._onSaveClicked();
            },
        });
        this.durationBox = hbox('tt-row', [
            fieldGroup('Date', this.durDateEntry),
            fieldGroup('Start', this.durStartEntry),
            fieldGroup('Minutes', this.minutesEntry),
            label('Local time', 'tt-muted tt-small tt-baseline-note'),
        ], {x_expand: true});
        this.durationBox.hide();

        this.errorLabel = wrapLabel('', 'tt-error', 780);
        this.errorLabel.hide();

        this.saveBtn = button('Add entry', {
            styleClass: 'tt-btn tt-primary',
            onClicked: () => this._onSaveClicked(),
        });

        const actions = hbox('tt-dialog-actions', [spacer(true), this.saveBtn], {
            x_expand: true,
        });

        const intro = wrapLabel(
            'Add a finished session. Use start and end time, or enter a duration in minutes.',
            'tt-muted',
            780
        );

        this.root.add_child(label('Manual entry', 'tt-section-title'));
        this.root.add_child(intro);
        this.root.add_child(this.taskEntry);
        this.root.add_child(dropdownRow);
        this.root.add_child(modeRow);
        this.root.add_child(this.rangeBox);
        this.root.add_child(this.durationBox);
        this.root.add_child(this.errorLabel);
        this.root.add_child(actions);

        this._applyModeStyles();
        this._updateDropdowns();
    }

    _selectedProject() {
        return this._projects.find(project => project.id === this._projectId) || null;
    }

    _selectedType() {
        const project = this._selectedProject();
        if (!project)
            return null;
        return project.task_types.find(type => type.id === this._typeId) || null;
    }

    setSnapshot(snapshot) {
        if (this._destroyed)
            return;
        this._snapshot = snapshot || null;

        const projects = Array.isArray(snapshot?.projects) ? snapshot.projects : [];
        this._projects = projects.map(project => ({
            id: project.id,
            name: project.name,
            task_types: Array.isArray(project.task_types)
                ? project.task_types.map(type => ({id: type.id, name: type.name}))
                : [],
        }));

        const project = this._projects.find(item => item.id === this._projectId);
        if (!project) {
            this._projectId = '';
            this._typeId = '';
        } else if (this._typeId && !project.task_types.some(type => type.id === this._typeId)) {
            this._typeId = '';
        }

        this._updateDropdowns();
    }

    _updateDropdowns() {
        const project = this._selectedProject();
        this.projectDd.setText(project ? project.name : 'Project', !project);

        if (!project) {
            this.typeDd.setText('Task Type', true);
            this.typeDd.setEnabled(false);
        } else {
            this.typeDd.setEnabled(true);
            const type = project.task_types.find(item => item.id === this._typeId);
            this.typeDd.setText(type ? type.name : 'Task Type', !type);
        }
    }

    _openProjectDropdown(anchor) {
        if (this._destroyed)
            return;
        const items = this._projects.map(project => ({
            label: project.name,
            selected: project.id === this._projectId,
            onActivate: () => {
                if (this._destroyed)
                    return;
                if (this._projectId !== project.id) {
                    this._projectId = project.id;
                    this._typeId = '';
                    this._clearFeedback();
                    this._updateDropdowns();
                }
            },
        }));
        this.ctx.overlay.openDropdown({
            anchor,
            items,
            emptyText: 'No projects yet.',
            note: NOTE_PROJECTS,
        });
    }

    _openTypeDropdown(anchor) {
        if (this._destroyed)
            return;
        const project = this._selectedProject();
        if (!project)
            return;
        const items = project.task_types.map(type => ({
            label: type.name,
            selected: type.id === this._typeId,
            onActivate: () => {
                if (this._destroyed)
                    return;
                this._typeId = type.id;
                this._clearFeedback();
                this._updateDropdowns();
            },
        }));
        this.ctx.overlay.openDropdown({
            anchor,
            items,
            emptyText: 'No task types in this project yet.',
            note: NOTE_TYPES,
        });
    }

    _clearFeedback() {
        if (this._destroyed)
            return;
        showMessage(this.errorLabel, '');
        [this.taskEntry, this.dateEntry, this.startEntry, this.endEntry,
            this.durDateEntry, this.durStartEntry, this.minutesEntry]
            .forEach(entry => setFieldInvalid(entry, false));
    }

    _setMode(mode) {
        if (this._destroyed || this._busy)
            return;
        this._mode = mode === 'duration' ? 'duration' : 'range';
        this._applyModeStyles();
        this._clearFeedback();
    }

    _applyModeStyles() {
        const active = 'tt-toggle tt-toggle-active';
        const idle = 'tt-toggle';
        this.rangeModeBtn.style_class = this._mode === 'range' ? active : idle;
        this.durationModeBtn.style_class = this._mode === 'duration' ? active : idle;

        if (this._mode === 'range') {
            this.rangeBox.show();
            this.durationBox.hide();
        } else {
            this.rangeBox.hide();
            this.durationBox.show();
        }
    }

    onShow() {
        if (this._destroyed)
            return;
        if (!this.dateEntry.text.trim() && !this.durDateEntry.text.trim()) {
            const today = todayLocalYMD();
            this.dateEntry.text = today;
            this.durDateEntry.text = today;
        } else if (!this.dateEntry.text.trim()) {
            this.dateEntry.text = this.durDateEntry.text.trim() || todayLocalYMD();
        } else if (!this.durDateEntry.text.trim()) {
            this.durDateEntry.text = this.dateEntry.text.trim();
        }
    }

    focusInput() {
        if (!this._destroyed)
            this.taskEntry.grab_key_focus();
    }

    _validate() {
        [this.taskEntry, this.dateEntry, this.startEntry, this.endEntry,
            this.durDateEntry, this.durStartEntry, this.minutesEntry]
            .forEach(entry => setFieldInvalid(entry, false));

        const taskName = this.taskEntry.text.trim();
        if (!taskName) {
            setFieldInvalid(this.taskEntry, true);
            return {error: 'Enter a task name.'};
        }
        if (!this._projectId || !this._selectedProject()) {
            return {error: 'Choose a project.'};
        }
        if (!this._typeId || !this._selectedType()) {
            return {error: 'Choose a task type.'};
        }

        let startTs = null;
        let endTs = null;

        if (this._mode === 'range') {
            startTs = epochFromLocalFields(this.dateEntry.text, this.startEntry.text);
            endTs = epochFromLocalFields(this.dateEntry.text, this.endEntry.text);
            if (startTs === null) {
                setFieldInvalid(this.dateEntry, true);
                setFieldInvalid(this.startEntry, true);
            }
            if (endTs === null) {
                setFieldInvalid(this.dateEntry, true);
                setFieldInvalid(this.endEntry, true);
            }
            if (startTs === null || endTs === null)
                return {error: 'Enter a valid date (YYYY-MM-DD) and times (HH:MM, 24-hour).'};
            if (endTs <= startTs) {
                setFieldInvalid(this.endEntry, true);
                return {error: 'End time must be after the start time. For an overnight entry, use Duration.'};
            }
        } else {
            startTs = epochFromLocalFields(this.durDateEntry.text, this.durStartEntry.text);
            const seconds = parseDurationMinutes(this.minutesEntry.text);
            if (startTs === null) {
                setFieldInvalid(this.durDateEntry, true);
                setFieldInvalid(this.durStartEntry, true);
            }
            if (seconds === null)
                setFieldInvalid(this.minutesEntry, true);
            if (startTs === null || seconds === null)
                return {error: 'Enter a valid date, start time (HH:MM), and positive duration in minutes.'};
            endTs = startTs + seconds;
        }

        if (isFutureEpoch(endTs, Date.now() / 1000, 2)) {
            if (this._mode === 'range') {
                setFieldInvalid(this.dateEntry, true);
                setFieldInvalid(this.endEntry, true);
            } else {
                setFieldInvalid(this.minutesEntry, true);
            }
            return {error: 'A manual entry cannot end in the future.'};
        }

        return {taskName, startTs, endTs};
    }

    async _onSaveClicked() {
        if (this._destroyed || this._busy)
            return;
        showMessage(this.errorLabel, '');
        const checked = this._validate();
        if (checked.error) {
            showMessage(this.errorLabel, checked.error);
            return;
        }

        this._busy = true;
        setEnabled(this.saveBtn, false);
        let res = null;
        try {
            res = await this.ctx.mutate('AddManualEntry', new GLib.Variant('(sssdd)', [
                checked.taskName,
                this._projectId,
                this._typeId,
                checked.startTs,
                checked.endTs,
            ]));
        } catch (error) {
            res = null;
        }
        this._busy = false;
        if (this._destroyed)
            return;

        if (!res || !res.ok) {
            setEnabled(this.saveBtn, true);
            showMessage(this.errorLabel, formatError(res, 'Could not add this entry.'));
            return;
        }

        this._resetForm();
        this.ctx.closePanel();
    }

    _resetForm() {
        this.taskEntry.text = '';
        this._projectId = '';
        this._typeId = '';
        this.dateEntry.text = '';
        this.startEntry.text = '';
        this.endEntry.text = '';
        this.durDateEntry.text = '';
        this.durStartEntry.text = '';
        this.minutesEntry.text = '';
        this._mode = 'range';
        this._applyModeStyles();
        this._clearFeedback();
        this._updateDropdowns();
        setEnabled(this.saveBtn, true);
    }

    refresh() {
        // Data is sent on save; no separate fetch is required for this page.
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._projects = [];
        this._snapshot = null;
        this.ctx = null;
    }
}
