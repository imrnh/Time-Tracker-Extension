import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {
    earlierDefault,
    epochFromLocalFields,
    isFutureEpoch,
    splitLocalEpoch,
} from '../datetime.js';
import {
    formatClock,
    formatDateYMD,
    formatDuration,
    formatTimeRange,
} from '../format.js';
import {
    button,
    clearChildren,
    createDropdownButton,
    divider,
    ellipsize,
    entryField,
    hbox,
    icon,
    iconButton,
    label,
    makeScroll,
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

export class TimerPage {
    constructor(ctx) {
        this.ctx = ctx;
        this.root = vbox('tt-page tt-timer-page', [], {
            x_expand: true,
            y_expand: true,
        });

        this._destroyed = false;
        this._snapshot = null;
        this._projects = [];
        this._projectId = '';
        this._typeId = '';
        this._active = null;
        this._startMode = 'now';
        this._validStart = false;
        this._startTs = 0;
        this._startBusy = false;
        this._stopBusy = false;
        this._loadSeq = 0;
        this._editToken = 0;
        this._deleteToken = 0;
        this._entriesProjectId = null;

        this._buildForm();
        this._buildRunningArea();
        this._buildEntriesPanel();

        this.root.add_child(this.formBox);
        this.root.add_child(this.runningArea);
        this.root.add_child(divider());
        this.root.add_child(this.entriesTitle);
        this.root.add_child(this.entriesPanel);

        this.runningArea.hide();
        this.customBox.hide();
        this.formError.hide();
        this.runningError.hide();

        this._updateDropdowns();
        this._updateStartState();
        this._renderEntries(null, 'noproject');
    }

    _buildForm() {
        this.taskEntry = entryField({
            hint: 'Task name',
            accessibleName: 'Task name',
            onChanged: () => this._onFormChanged(),
            onActivate: () => {
                if (this._validStart)
                    this._onStartClicked();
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

        this.startFromDd = createDropdownButton({
            accessibleName: 'Start from',
            onClick: anchor => this._openStartFromDropdown(anchor),
        });
        this.startFromDd.setText('Start from: Now');
        this.startFromDd.button.x_expand = false;
        this.startFromDd.button.add_style_class_name('tt-startfrom-btn');

        this.startHint = label('', 'tt-hint', {
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        ellipsize(this.startHint);

        this.startIcon = icon('media-playback-start-symbolic', {
            size: 18,
            styleClass: 'tt-icon tt-icon-light',
        });
        this.startIcon.x_align = Clutter.ActorAlign.CENTER;

        this.startBtn = new St.Button({
            style_class: 'tt-start-btn',
            can_focus: true,
            reactive: true,
            width: 44,
            height: 44,
            y_align: Clutter.ActorAlign.CENTER,
            child: this.startIcon,
            accessible_name: 'Start',
        });
        this.startBtn.connect('clicked', () => this._onStartClicked());

        const startRow = hbox(
            'tt-row',
            [
                this.startFromDd.button,
                this.startHint,
                spacer(true),
                this.startBtn,
            ],
            {x_expand: true}
        );

        this.customDate = entryField({
            hint: 'YYYY-MM-DD',
            width: 118,
            xExpand: false,
            accessibleName: 'Earlier start date',
            onChanged: () => this._onFormChanged(),
        });
        this.customTime = entryField({
            hint: 'HH:MM',
            width: 78,
            xExpand: false,
            accessibleName: 'Earlier start time',
            onChanged: () => this._onFormChanged(),
        });
        this.customBox = hbox(
            'tt-row',
            [
                label('Earlier start', 'tt-muted'),
                this.customDate,
                this.customTime,
                label('local time', 'tt-muted'),
            ],
            {x_expand: true}
        );

        this.formError = wrapLabel('', 'tt-error', 780);

        this.formBox = vbox(
            'tt-form',
            [this.taskEntry, dropdownRow, startRow, this.customBox, this.formError],
            {x_expand: true}
        );
    }

    _buildRunningArea() {
        this.runningTask = label('', 'tt-section-title', {x_expand: true});
        ellipsize(this.runningTask);
        this.runningMeta = label('', 'tt-muted', {x_expand: true});
        ellipsize(this.runningMeta);

        const info = vbox(
            'tt-running-info',
            [
                label('Tracking now', 'tt-muted'),
                this.runningTask,
                this.runningMeta,
            ],
            {x_expand: true}
        );

        this.runningTime = label('00:00', 'tt-h1 tt-running-time');

        this.stopIcon = icon('media-playback-stop-symbolic', {
            size: 18,
            styleClass: 'tt-icon tt-icon-light',
        });
        this.stopIcon.x_align = Clutter.ActorAlign.CENTER;
        this.stopBtn = new St.Button({
            style_class: 'tt-start-btn tt-stop-btn',
            can_focus: true,
            reactive: true,
            width: 44,
            height: 44,
            y_align: Clutter.ActorAlign.CENTER,
            child: this.stopIcon,
            accessible_name: 'Stop timer',
        });
        this.stopBtn.connect('clicked', () => this._onStopClicked());

        const runningCard = hbox(
            'tt-running-card',
            [info, this.runningTime, this.stopBtn],
            {x_expand: true}
        );

        this.runningError = wrapLabel('', 'tt-error', 780);

        this.runningArea = vbox(
            'tt-form',
            [runningCard, this.runningError],
            {x_expand: true}
        );
    }

    _buildEntriesPanel() {
        this.entriesTitle = label('Previous entries', 'tt-section-title', {x_expand: true});

        const header = hbox('tt-entry-cols tt-entry-head', [
            label('Date', 'tt-entry-head-cell', {width: 84, x_expand: false}),
            label('Task', 'tt-entry-head-cell', {x_expand: true}),
            label('Task type', 'tt-entry-head-cell', {width: 118, x_expand: false}),
            label('Time', 'tt-entry-head-cell', {width: 108, x_expand: false}),
            label('Duration', 'tt-entry-head-cell', {
                width: 74,
                x_expand: false,
                x_align: Clutter.ActorAlign.END,
            }),
            label('', 'tt-entry-head-cell', {width: 64, x_expand: false}),
        ], {x_expand: true});

        this.entriesList = vbox('tt-entries-list');
        const scroll = makeScroll(this.entriesList, {
            styleClass: 'tt-entries-scroll',
            xExpand: true,
            yExpand: true,
            vPolicy: St.PolicyType.AUTOMATIC,
        });

        this.entriesPanel = vbox('tt-entries-panel', [
            header,
            divider(),
            scroll,
        ], {x_expand: true, y_expand: true});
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

        let project = this._projects.find(item => item.id === this._projectId);
        if (!project) {
            this._projectId = '';
            this._typeId = '';
        } else if (this._typeId && !project.task_types.some(type => type.id === this._typeId)) {
            this._typeId = '';
        }

        const active = snapshot?.active || null;
        if (active) {
            const activeProject = this._projects.find(item => item.id === active.project_id);
            if (activeProject) {
                this._projectId = activeProject.id;
                this._typeId = active.task_type_id;
            }
        }

        this._updateDropdowns();
        this._setActive(active);
        this._updateStartState();
        this._syncEntriesPlaceholder();
    }

    _syncEntriesPlaceholder() {
        const project = this._selectedProject();
        if (!project) {
            if (this._entriesProjectId !== null) {
                this._entriesProjectId = null;
                this._renderEntries(null, 'noproject');
            }
        } else if (this._entriesProjectId !== project.id) {
            this._entriesProjectId = project.id;
            this._renderEntries(null, 'loading');
        }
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

        this.entriesTitle.text = project
            ? `Previous entries — ${project.name}`
            : 'Previous entries';
    }

    _setActive(active) {
        this._active = active || null;
        if (this._active) {
            this.formBox.hide();
            this.runningArea.show();
            this.runningTask.text = this._active.task_name || 'Tracked task';
            const project = this._projects.find(item => item.id === this._active.project_id);
            const type = project?.task_types.find(item => item.id === this._active.task_type_id);
            this.runningMeta.text = `${project?.name || 'Unknown project'} · ${type?.name || 'Unknown task type'}`;
            this._tickRunning();
        } else {
            this.runningArea.hide();
            this.formBox.show();
            if (this.runningError.visible)
                this.runningError.hide();
        }
    }

    _tickRunning() {
        if (this._destroyed || !this._active)
            return;
        const elapsed = Math.max(0, Math.floor(Date.now() / 1000 - Number(this._active.start_ts || 0)));
        const text = formatClock(elapsed);
        if (this.runningTime.text !== text)
            this.runningTime.text = text;
    }

    tick() {
        this._tickRunning();
    }

    focusInput() {
        if (this._destroyed || this._active)
            return;
        this.taskEntry.grab_key_focus();
    }

    _onFormChanged() {
        if (this._destroyed)
            return;
        showMessage(this.formError, '');
        setFieldInvalid(this.taskEntry, false);
        setFieldInvalid(this.customDate, false);
        setFieldInvalid(this.customTime, false);
        this._updateStartState();
    }

    _updateStartState() {
        let hint = '';

        if (this._active) {
            setEnabled(this.startBtn, false);
            this._validStart = false;
            this.startHint.hide();
            return;
        }

        const task = this.taskEntry.text.trim();
        const project = this._selectedProject();
        const type = this._selectedType();
        let startTs = 0;

        if (!task)
            hint = 'Enter a task name.';
        else if (!project)
            hint = this._projects.length > 0 ? 'Choose a project.' : 'Create a project in Projects first.';
        else if (!type)
            hint = project.task_types.length > 0 ? 'Choose a task type.' : 'Create a task type in Projects first.';
        else if (this._startMode === 'earlier') {
            startTs = epochFromLocalFields(this.customDate.text, this.customTime.text);
            if (startTs === null)
                hint = 'Enter a valid earlier date and time.';
            else if (isFutureEpoch(startTs, Date.now() / 1000, 2))
                hint = 'Start time cannot be in the future.';
        }

        this._validStart = hint === '' && !!task && !!project && !!type;
        this._startTs = this._startMode === 'earlier' && startTs !== null ? startTs : 0;

        this.startHint.text = hint;
        if (hint)
            this.startHint.show();
        else
            this.startHint.hide();

        setEnabled(this.startBtn, this._validStart);
    }

    _openProjectDropdown(anchor) {
        if (this._destroyed)
            return;
        const items = this._projects.map(project => ({
            label: project.name,
            selected: project.id === this._projectId,
            onActivate: () => this._selectProject(project.id),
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
            onActivate: () => this._selectType(type.id),
        }));
        this.ctx.overlay.openDropdown({
            anchor,
            items,
            emptyText: 'No task types in this project yet.',
            note: NOTE_TYPES,
        });
    }

    _openStartFromDropdown(anchor) {
        if (this._destroyed)
            return;
        this.ctx.overlay.openDropdown({
            anchor,
            width: 320,
            items: [
                {
                    label: 'Now',
                    selected: this._startMode === 'now',
                    onActivate: () => this._setStartMode('now'),
                },
                {
                    label: 'Earlier date and time…',
                    selected: this._startMode === 'earlier',
                    onActivate: () => this._setStartMode('earlier'),
                },
            ],
            note: 'Earlier time uses your local date and time. Future times are not allowed.',
        });
    }

    _setStartMode(mode) {
        if (this._destroyed)
            return;
        this._startMode = mode === 'earlier' ? 'earlier' : 'now';

        if (this._startMode === 'earlier') {
            if (!this.customDate.text.trim() || !this.customTime.text.trim()) {
                const defaults = earlierDefault();
                this.customDate.text = defaults.date;
                this.customTime.text = defaults.time;
            }
            this.startFromDd.setText('Start from: Earlier');
            this.customBox.show();
        } else {
            this.startFromDd.setText('Start from: Now');
            this.customBox.hide();
        }

        showMessage(this.formError, '');
        setFieldInvalid(this.customDate, false);
        setFieldInvalid(this.customTime, false);
        this._updateStartState();
    }

    _selectProject(id) {
        if (this._destroyed || !this._projects.some(project => project.id === id))
            return;
        if (this._projectId !== id) {
            this._projectId = id;
            this._typeId = '';
        }
        showMessage(this.formError, '');
        this._updateDropdowns();
        this._updateStartState();
        this._entriesProjectId = null;
        this._renderEntries(null, 'loading');
        this.refresh();
    }

    _selectType(id) {
        if (this._destroyed)
            return;
        const project = this._selectedProject();
        if (!project || !project.task_types.some(type => type.id === id))
            return;
        this._typeId = id;
        showMessage(this.formError, '');
        this._updateDropdowns();
        this._updateStartState();
    }

    _resetStartForm() {
        this.taskEntry.text = '';
        this._startMode = 'now';
        this._startTs = 0;
        this.startFromDd.setText('Start from: Now');
        this.customBox.hide();
        this.customDate.text = '';
        this.customTime.text = '';
        showMessage(this.formError, '');
        setFieldInvalid(this.taskEntry, false);
        setFieldInvalid(this.customDate, false);
        setFieldInvalid(this.customTime, false);
        this._updateStartState();
    }

    async _onStartClicked() {
        if (this._destroyed || this._startBusy)
            return;
        this._updateStartState();
        if (!this._validStart)
            return;

        this._startBusy = true;
        setEnabled(this.startBtn, false);
        showMessage(this.formError, '');
        setFieldInvalid(this.customDate, false);
        setFieldInvalid(this.customTime, false);

        const startTs = this._startMode === 'now' ? 0 : this._startTs;
        const args = [
            this.taskEntry.text.trim(),
            this._projectId,
            this._typeId,
            startTs,
        ];

        let res;
        try {
            res = await this.ctx.mutate('StartTimer', new GLib.Variant('(sssd)', args));
        } finally {
            this._startBusy = false;
        }
        if (this._destroyed)
            return;

        if (!res || !res.ok) {
            if (this._startMode === 'earlier') {
                setFieldInvalid(this.customDate, true);
                setFieldInvalid(this.customTime, true);
            }
            showMessage(this.formError, formatError(res, 'Could not start the timer.'));
            this._updateStartState();
            return;
        }

        this._resetStartForm();
        this.ctx.closePanel();
    }

    async _onStopClicked() {
        if (this._destroyed || this._stopBusy)
            return;
        this._stopBusy = true;
        setEnabled(this.stopBtn, false);
        showMessage(this.runningError, '');

        let res;
        try {
            res = await this.ctx.mutate('StopTimer', null);
        } finally {
            this._stopBusy = false;
        }
        if (this._destroyed)
            return;

        if (!res || !res.ok) {
            setEnabled(this.stopBtn, true);
            showMessage(this.runningError, formatError(res, 'Could not stop the timer.'));
        }
    }

    refresh() {
        if (this._destroyed)
            return;
        const seq = ++this._loadSeq;
        const project = this._selectedProject();
        if (!project) {
            this._renderEntries(null, 'noproject');
            return;
        }

        this._entriesProjectId = project.id;
        this.ctx.call('GetEntries', new GLib.Variant('(s)', [project.id])).then(res => {
            if (this._destroyed || seq !== this._loadSeq)
                return;
            if (!res || !res.ok) {
                this._renderEntries(null, 'error', formatError(res, 'Could not load entries.'));
                return;
            }
            this._renderEntries(Array.isArray(res.entries) ? res.entries : [], 'ok');
        });
    }

    _renderEntries(entries, state, error = '') {
        if (this._destroyed)
            return;
        clearChildren(this.entriesList);

        if (state === 'noproject') {
            this.entriesList.add_child(wrapLabel(
                'Select a project to see its entries.',
                'tt-empty',
                760
            ));
            return;
        }
        if (state === 'loading') {
            this.entriesList.add_child(wrapLabel('Loading entries…', 'tt-empty', 760));
            return;
        }
        if (state === 'error') {
            this.entriesList.add_child(wrapLabel(error || 'Could not load entries.', 'tt-empty tt-error', 760));
            return;
        }
        if (!entries || entries.length === 0) {
            this.entriesList.add_child(wrapLabel(
                'No entries for this project yet.',
                'tt-empty',
                760
            ));
            return;
        }

        for (const entry of entries)
            this.entriesList.add_child(this._makeEntryRow(entry));
    }

    _makeEntryRow(entry) {
        const dateLabel = label(formatDateYMD(entry.start_ts), 'tt-entry-cell tt-entry-muted', {
            width: 84,
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const taskLabel = label(entry.task_name || '(no task name)', 'tt-entry-cell tt-entry-strong', {
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        ellipsize(taskLabel);

        const typeLabel = label(entry.task_type_name || 'Unknown task type', 'tt-entry-cell tt-entry-muted', {
            width: 118,
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        ellipsize(typeLabel);

        const timeLabel = label(formatTimeRange(entry.start_ts, entry.end_ts), 'tt-entry-cell tt-entry-muted', {
            width: 108,
            x_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const durationLabel = label(formatDuration(entry.duration), 'tt-entry-cell tt-entry-value', {
            width: 74,
            x_expand: false,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const editBtn = iconButton('document-edit-symbolic', {
            styleClass: 'tt-icon-btn tt-row-action',
            iconSize: 14,
            accessibleName: 'Edit entry',
            onClicked: () => this._openEditDialog(entry),
        });
        const deleteBtn = iconButton('user-trash-symbolic', {
            styleClass: 'tt-icon-btn tt-row-action',
            iconSize: 14,
            accessibleName: 'Delete entry',
            onClicked: () => this._confirmDelete(entry),
        });
        const actions = hbox('tt-row-tight', [editBtn, deleteBtn], {
            width: 64,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        return hbox(
            'tt-entry-cols tt-entry-row',
            [dateLabel, taskLabel, typeLabel, timeLabel, durationLabel, actions],
            {x_expand: true}
        );
    }

    _openEditDialog(entry) {
        if (this._destroyed)
            return;

        const token = ++this._editToken;
        const projects = this._projects;
        let projectId = projects.some(project => project.id === entry.project_id)
            ? entry.project_id
            : '';
        let project = projects.find(item => item.id === projectId) || null;
        let typeId = project && project.task_types.some(type => type.id === entry.task_type_id)
            ? entry.task_type_id
            : '';

        const startParts = splitLocalEpoch(entry.start_ts);
        const endParts = splitLocalEpoch(entry.end_ts);
        const originalStartDate = startParts?.date || '';
        const originalStartTime = startParts?.time || '';
        const originalEndDate = endParts?.date || '';
        const originalEndTime = endParts?.time || '';

        const errorLabel = wrapLabel('', 'tt-error', 430);
        errorLabel.hide();

        const warning = wrapLabel(
            'Choose an active project and task type before saving.',
            'tt-note',
            430
        );
        warning.hide();

        const taskEntry = entryField({
            hint: 'Task name',
            text: entry.task_name || '',
            accessibleName: 'Task name',
            onChanged: () => {
                showMessage(errorLabel, '');
                setFieldInvalid(taskEntry, false);
            },
        });

        const projectDd = createDropdownButton({
            accessibleName: 'Project',
            onClick: anchor => {
                const currentProjects = this._projects;
                this.ctx.overlay.openDropdown({
                    anchor,
                    items: currentProjects.map(item => ({
                        label: item.name,
                        selected: item.id === projectId,
                        onActivate: () => {
                            if (this._editToken !== token)
                                return;
                            projectId = item.id;
                            project = currentProjects.find(p => p.id === item.id) || null;
                            typeId = '';
                            showMessage(errorLabel, '');
                            updateEditDropdowns();
                        },
                    })),
                    emptyText: 'No projects yet.',
                    note: NOTE_PROJECTS,
                });
            },
        });

        const typeDd = createDropdownButton({
            accessibleName: 'Task type',
            onClick: anchor => {
                const currentProject = this._projects.find(item => item.id === projectId);
                if (!currentProject)
                    return;
                this.ctx.overlay.openDropdown({
                    anchor,
                    items: currentProject.task_types.map(type => ({
                        label: type.name,
                        selected: type.id === typeId,
                        onActivate: () => {
                            if (this._editToken !== token)
                                return;
                            typeId = type.id;
                            showMessage(errorLabel, '');
                            updateEditDropdowns();
                        },
                    })),
                    emptyText: 'No task types in this project yet.',
                    note: NOTE_TYPES,
                });
            },
        });

        const updateEditDropdowns = () => {
            const currentProject = this._projects.find(item => item.id === projectId) || null;
            let currentType = null;
            projectDd.setText(currentProject ? currentProject.name : 'Project', !currentProject);
            if (!currentProject) {
                typeDd.setText('Task Type', true);
                typeDd.setEnabled(false);
            } else {
                typeDd.setEnabled(true);
                currentType = currentProject.task_types.find(type => type.id === typeId) || null;
                typeDd.setText(currentType ? currentType.name : 'Task Type', !currentType);
            }
            warning.visible = !currentProject || !currentType;
        };
        updateEditDropdowns();

        const startDate = entryField({
            hint: 'YYYY-MM-DD',
            text: originalStartDate,
            width: 118,
            xExpand: false,
            accessibleName: 'Start date',
            onChanged: () => showMessage(errorLabel, ''),
        });
        const startTime = entryField({
            hint: 'HH:MM',
            text: originalStartTime,
            width: 78,
            xExpand: false,
            accessibleName: 'Start time',
            onChanged: () => showMessage(errorLabel, ''),
        });
        const endDate = entryField({
            hint: 'YYYY-MM-DD',
            text: originalEndDate,
            width: 118,
            xExpand: false,
            accessibleName: 'End date',
            onChanged: () => showMessage(errorLabel, ''),
        });
        const endTime = entryField({
            hint: 'HH:MM',
            text: originalEndTime,
            width: 78,
            xExpand: false,
            accessibleName: 'End time',
            onChanged: () => showMessage(errorLabel, ''),
        });

        const cancelBtn = button('Cancel', {
            onClicked: () => {
                if (this._editToken === token) {
                    this._editToken++;
                    this.ctx.overlay.closeDialog(false);
                }
            },
        });

        const saveBtn = button('Save changes', {
            styleClass: 'tt-btn tt-primary',
            onClicked: async () => {
                if (this._destroyed || this._editToken !== token)
                    return;
                showMessage(errorLabel, '');
                [taskEntry, startDate, startTime, endDate, endTime].forEach(e => setFieldInvalid(e, false));

                const taskName = taskEntry.text.trim();
                let startTs = epochFromLocalFields(startDate.text, startTime.text);
                let endTs = epochFromLocalFields(endDate.text, endTime.text);

                // The fields show local minutes only. Keep the stored seconds
                // for any timestamp the user did not change, so saving a short
                // tracked entry (start and end in the same minute) works and
                // a rename does not shift its exact times.
                if (startTs !== null && startDate.text === originalStartDate &&
                    startTime.text === originalStartTime &&
                    Number.isFinite(Number(entry.start_ts)))
                    startTs = Number(entry.start_ts);
                if (endTs !== null && endDate.text === originalEndDate &&
                    endTime.text === originalEndTime &&
                    Number.isFinite(Number(entry.end_ts)))
                    endTs = Number(entry.end_ts);

                let message = '';
                if (!taskName) {
                    setFieldInvalid(taskEntry, true);
                    message = 'Enter a task name.';
                } else if (!projectId || !typeId) {
                    message = 'Choose a project and task type.';
                } else if (startTs === null || endTs === null) {
                    if (startTs === null) {
                        setFieldInvalid(startDate, true);
                        setFieldInvalid(startTime, true);
                    }
                    if (endTs === null) {
                        setFieldInvalid(endDate, true);
                        setFieldInvalid(endTime, true);
                    }
                    message = 'Enter valid local dates (YYYY-MM-DD) and times (HH:MM).';
                } else if (endTs <= startTs) {
                    setFieldInvalid(endTime, true);
                    message = 'End time must be after start time.';
                } else if (isFutureEpoch(endTs, Date.now() / 1000, 2)) {
                    setFieldInvalid(endDate, true);
                    setFieldInvalid(endTime, true);
                    message = 'End time cannot be in the future.';
                }
                if (message) {
                    showMessage(errorLabel, message);
                    return;
                }

                setEnabled(saveBtn, false);
                let res = null;
                try {
                    res = await this.ctx.mutate('UpdateEntry', new GLib.Variant('(ssssdd)', [
                        entry.id,
                        taskName,
                        projectId,
                        typeId,
                        startTs,
                        endTs,
                    ]));
                } catch (error) {
                    res = null;
                }
                if (this._destroyed || this._editToken !== token)
                    return;
                setEnabled(saveBtn, true);
                if (!res || !res.ok) {
                    showMessage(errorLabel, formatError(res, 'Could not save this entry.'));
                    return;
                }
                this._editToken++;
                this.ctx.overlay.closeDialog(false);
            },
        });
        const actions = hbox('tt-dialog-actions', [spacer(true), cancelBtn, saveBtn], {
            x_expand: true,
        });

        const ddRow = hbox('tt-row', [projectDd.button, typeDd.button], {x_expand: true});

        const card = vbox('tt-dialog', [
            label('Edit entry', 'tt-dialog-title'),
            taskEntry,
            ddRow,
            hbox('tt-row', [
                label('Start', 'tt-muted tt-dialog-label'),
                startDate,
                startTime,
            ]),
            hbox('tt-row', [
                label('End', 'tt-muted tt-dialog-label'),
                endDate,
                endTime,
            ]),
            warning,
            errorLabel,
            actions,
        ], {width: 470});

        this.ctx.overlay.openDialog(card, {
            onClose: () => {
                this._editToken++;
            },
        });

        this._focusLater(taskEntry, token);
    }

    _confirmDelete(entry) {
        if (this._destroyed)
            return;

        const token = ++this._deleteToken;
        const errorLabel = wrapLabel('', 'tt-error', 410);
        errorLabel.hide();

        const text = wrapLabel(
            `Delete “${entry.task_name || 'this entry'}” (${formatDuration(entry.duration)})? It will be removed from reports and backups.`,
            'tt-body',
            410
        );

        const cancelBtn = button('Cancel', {
            onClicked: () => {
                if (this._deleteToken === token) {
                    this._deleteToken++;
                    this.ctx.overlay.closeDialog(false);
                }
            },
        });

        const deleteBtn = button('Delete', {
            styleClass: 'tt-btn tt-danger',
            onClicked: async () => {
                if (this._destroyed || this._deleteToken !== token)
                    return;
                showMessage(errorLabel, '');
                setEnabled(deleteBtn, false);
                let res = null;
                try {
                    res = await this.ctx.mutate('DeleteEntry', new GLib.Variant('(s)', [entry.id]));
                } catch (error) {
                    res = null;
                }
                if (this._destroyed || this._deleteToken !== token)
                    return;
                setEnabled(deleteBtn, true);
                if (!res || !res.ok) {
                    showMessage(errorLabel, formatError(res, 'Could not delete this entry.'));
                    return;
                }
                this._deleteToken++;
                this.ctx.overlay.closeDialog(false);
            },
        });

        const actions = hbox('tt-dialog-actions', [spacer(true), cancelBtn, deleteBtn], {
            x_expand: true,
        });

        const card = vbox('tt-dialog', [
            label('Delete entry?', 'tt-dialog-title'),
            text,
            errorLabel,
            actions,
        ], {width: 450});

        this.ctx.overlay.openDialog(card, {
            onClose: () => {
                this._deleteToken++;
            },
        });
    }

    _focusLater(actor, token) {
        if (this._destroyed || !actor)
            return;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._destroyed || this._editToken !== token)
                return GLib.SOURCE_REMOVE;
            try {
                if (actor.get_stage())
                    actor.grab_key_focus();
            } catch (error) {
                // The dialog may have closed before idle focus ran.
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._loadSeq++;
        this._editToken++;
        this._deleteToken++;
        this._projects = [];
        this._snapshot = null;
        this._active = null;
        this.ctx = null;
    }
}
