import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {
    button,
    clearChildren,
    ellipsize,
    entryField,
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

function formatError(res, fallback) {
    return res && typeof res.error === 'string' && res.error ? res.error : fallback;
}

export class ProjectsPage {
    constructor(ctx) {
        this.ctx = ctx;
        this.root = hbox('tt-projects-page', [], {
            x_expand: true,
            y_expand: true,
        });

        this._destroyed = false;
        this._snapshot = null;
        this._projects = [];
        this._selectedProjectId = '';
        this._editingProjectId = null;
        this._editingTypeId = null;
        this._deleteToken = 0;

        this._build();
        this._renderAll();
    }

    _build() {
        // Left column: projects.
        this.projectError = wrapLabel('', 'tt-error', 370);
        this.projectError.hide();

        this.projectAddEntry = entryField({
            hint: 'New project name',
            accessibleName: 'New project name',
            onChanged: () => showMessage(this.projectError, ''),
            onActivate: () => this._addProject(),
        });

        this.projectAddBtn = iconButton('list-add-symbolic', {
            styleClass: 'tt-btn tt-primary tt-add-btn',
            iconSize: 16,
            iconClass: 'tt-icon tt-icon-light',
            accessibleName: 'Add project',
            onClicked: () => this._addProject(),
        });

        const projectAddRow = hbox('tt-row-tight', [
            this.projectAddEntry,
            this.projectAddBtn,
        ], {x_expand: true});

        this.projectList = vbox('tt-list');
        const projectScroll = makeScroll(this.projectList, {
            styleClass: 'tt-list-scroll',
            xExpand: true,
            yExpand: true,
            vPolicy: St.PolicyType.AUTOMATIC,
        });
        const projectPanel = vbox('tt-list-panel', [projectScroll], {
            x_expand: true,
            y_expand: true,
        });

        const left = vbox('tt-proj-col', [
            label('Projects', 'tt-section-title'),
            projectAddRow,
            this.projectError,
            projectPanel,
        ], {x_expand: true, y_expand: true});

        // Right column: task types under the selected project.
        this.typeTitle = label('Task Types', 'tt-section-title', {x_expand: true});
        ellipsize(this.typeTitle);

        this.typeError = wrapLabel('', 'tt-error', 370);
        this.typeError.hide();

        this.typeAddEntry = entryField({
            hint: 'New task type name',
            accessibleName: 'New task type name',
            onChanged: () => showMessage(this.typeError, ''),
            onActivate: () => this._addTaskType(),
        });

        this.typeAddBtn = iconButton('list-add-symbolic', {
            styleClass: 'tt-btn tt-primary tt-add-btn',
            iconSize: 16,
            iconClass: 'tt-icon tt-icon-light',
            accessibleName: 'Add task type',
            onClicked: () => this._addTaskType(),
        });

        this.typeAddRow = hbox('tt-row-tight', [
            this.typeAddEntry,
            this.typeAddBtn,
        ], {x_expand: true});

        this.typeList = vbox('tt-list');
        const typeScroll = makeScroll(this.typeList, {
            styleClass: 'tt-list-scroll',
            xExpand: true,
            yExpand: true,
            vPolicy: St.PolicyType.AUTOMATIC,
        });
        const typePanel = vbox('tt-list-panel', [typeScroll], {
            x_expand: true,
            y_expand: true,
        });

        const right = vbox('tt-proj-col', [
            this.typeTitle,
            this.typeAddRow,
            this.typeError,
            typePanel,
        ], {x_expand: true, y_expand: true});

        this.root.add_child(left);
        this.root.add_child(right);
    }

    _selectedProject() {
        return this._projects.find(project => project.id === this._selectedProjectId) || null;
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

        if (!this._projects.some(project => project.id === this._selectedProjectId))
            this._selectedProjectId = this._projects.length > 0 ? this._projects[0].id : '';

        if (this._editingProjectId &&
            !this._projects.some(project => project.id === this._editingProjectId))
            this._editingProjectId = null;

        const selected = this._selectedProject();
        if (this._editingTypeId &&
            (!selected || !selected.task_types.some(type => type.id === this._editingTypeId)))
            this._editingTypeId = null;

        this._renderAll();
    }

    _renderAll() {
        this._renderProjects();
        this._renderTypes();
    }

    _renderProjects() {
        clearChildren(this.projectList);

        if (this._projects.length === 0) {
            this.projectList.add_child(wrapLabel(
                'No projects yet. Create one above.',
                'tt-empty tt-list-empty',
                350
            ));
            return;
        }

        for (const project of this._projects) {
            if (project.id === this._editingProjectId) {
                this.projectList.add_child(this._makeProjectEditRow(project));
                continue;
            }

            const nameLabel = label(project.name, 'tt-list-item-label', {
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            ellipsize(nameLabel);

            const itemBtn = new St.Button({
                style_class: project.id === this._selectedProjectId
                    ? 'tt-list-item tt-selected'
                    : 'tt-list-item',
                can_focus: true,
                reactive: true,
                x_expand: true,
                child: nameLabel,
                accessible_name: `Select project ${project.name}`,
            });
            itemBtn.connect('clicked', () => this._selectProject(project.id));

            const editBtn = iconButton('document-edit-symbolic', {
                styleClass: 'tt-icon-btn tt-row-action',
                iconSize: 14,
                accessibleName: `Rename project ${project.name}`,
                onClicked: () => this._startEditProject(project.id),
            });
            const deleteBtn = iconButton('user-trash-symbolic', {
                styleClass: 'tt-icon-btn tt-row-action',
                iconSize: 14,
                accessibleName: `Remove project ${project.name}`,
                onClicked: () => this._confirmDeleteProject(project),
            });

            this.projectList.add_child(hbox('tt-list-row', [
                itemBtn,
                editBtn,
                deleteBtn,
            ], {x_expand: true}));
        }
    }

    _makeProjectEditRow(project) {
        const entry = entryField({
            hint: 'Project name',
            text: project.name,
            accessibleName: 'Project name',
            onChanged: () => showMessage(this.projectError, ''),
            onActivate: () => this._saveProjectEdit(project.id, entry),
        });

        const saveBtn = iconButton('object-select-symbolic', {
            styleClass: 'tt-btn tt-primary tt-add-btn',
            iconSize: 16,
            iconClass: 'tt-icon tt-icon-light',
            accessibleName: 'Save project name',
            onClicked: () => this._saveProjectEdit(project.id, entry),
        });
        const cancelBtn = iconButton('window-close-symbolic', {
            styleClass: 'tt-icon-btn tt-row-action',
            iconSize: 14,
            accessibleName: 'Cancel project rename',
            onClicked: () => this._cancelEditProject(),
        });

        this._focusLater(entry, project.id, 'project');
        return hbox('tt-list-row tt-list-edit-row', [entry, saveBtn, cancelBtn], {
            x_expand: true,
        });
    }

    _renderTypes() {
        clearChildren(this.typeList);

        const project = this._selectedProject();
        this.typeTitle.text = project ? `Task Types — ${project.name}` : 'Task Types';
        this._setTypeAddEnabled(!!project);

        if (!project) {
            this.typeList.add_child(wrapLabel(
                'Select a project first.',
                'tt-empty tt-list-empty',
                350
            ));
            return;
        }

        if (project.task_types.length === 0) {
            this.typeList.add_child(wrapLabel(
                'No task types yet for this project.',
                'tt-empty tt-list-empty',
                350
            ));
            return;
        }

        for (const type of project.task_types) {
            if (type.id === this._editingTypeId) {
                this.typeList.add_child(this._makeTypeEditRow(project, type));
                continue;
            }

            const nameLabel = label(type.name, 'tt-list-item-label', {
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            ellipsize(nameLabel);

            const itemBtn = new St.Button({
                style_class: 'tt-list-item tt-static-item',
                can_focus: false,
                reactive: false,
                x_expand: true,
                child: nameLabel,
                accessible_name: type.name,
            });

            const editBtn = iconButton('document-edit-symbolic', {
                styleClass: 'tt-icon-btn tt-row-action',
                iconSize: 14,
                accessibleName: `Rename task type ${type.name}`,
                onClicked: () => this._startEditType(type.id),
            });
            const deleteBtn = iconButton('user-trash-symbolic', {
                styleClass: 'tt-icon-btn tt-row-action',
                iconSize: 14,
                accessibleName: `Remove task type ${type.name}`,
                onClicked: () => this._confirmDeleteType(project, type),
            });

            this.typeList.add_child(hbox('tt-list-row', [
                itemBtn,
                editBtn,
                deleteBtn,
            ], {x_expand: true}));
        }
    }

    _makeTypeEditRow(project, type) {
        const entry = entryField({
            hint: 'Task type name',
            text: type.name,
            accessibleName: 'Task type name',
            onChanged: () => showMessage(this.typeError, ''),
            onActivate: () => this._saveTypeEdit(type.id, entry),
        });

        const saveBtn = iconButton('object-select-symbolic', {
            styleClass: 'tt-btn tt-primary tt-add-btn',
            iconSize: 16,
            iconClass: 'tt-icon tt-icon-light',
            accessibleName: 'Save task type name',
            onClicked: () => this._saveTypeEdit(type.id, entry),
        });
        const cancelBtn = iconButton('window-close-symbolic', {
            styleClass: 'tt-icon-btn tt-row-action',
            iconSize: 14,
            accessibleName: 'Cancel task type rename',
            onClicked: () => this._cancelEditType(),
        });

        this._focusLater(entry, type.id, 'type');
        return hbox('tt-list-row tt-list-edit-row', [entry, saveBtn, cancelBtn], {
            x_expand: true,
        });
    }

    _setTypeAddEnabled(enabled) {
        setEnabled(this.typeAddBtn, enabled);
        this.typeAddEntry.reactive = enabled;
        this.typeAddEntry.can_focus = enabled;
        this.typeAddEntry.opacity = enabled ? 255 : 120;
        if (!enabled)
            showMessage(this.typeError, '');
    }

    _selectProject(id) {
        if (this._destroyed || !this._projects.some(project => project.id === id))
            return;
        if (this._selectedProjectId === id)
            return;
        this._selectedProjectId = id;
        this._editingTypeId = null;
        showMessage(this.typeError, '');
        this._renderAll();
    }

    _startEditProject(id) {
        if (this._destroyed)
            return;
        this._editingProjectId = id;
        showMessage(this.projectError, '');
        this._renderProjects();
    }

    _cancelEditProject() {
        if (this._destroyed)
            return;
        this._editingProjectId = null;
        showMessage(this.projectError, '');
        this._renderProjects();
    }

    async _addProject() {
        if (this._destroyed)
            return;
        showMessage(this.projectError, '');
        const name = this.projectAddEntry.text.trim();
        if (!name) {
            showMessage(this.projectError, 'Enter a project name.');
            return;
        }

        const beforeIds = new Set(this._projects.map(project => project.id));
        setEnabled(this.projectAddBtn, false);
        let res = null;
        try {
            res = await this.ctx.mutate('AddProject', new GLib.Variant('(s)', [name]));
        } catch (error) {
            res = null;
        }
        if (this._destroyed)
            return;
        setEnabled(this.projectAddBtn, true);

        if (!res || !res.ok) {
            showMessage(this.projectError, formatError(res, 'Could not add this project.'));
            return;
        }

        this.projectAddEntry.text = '';
        showMessage(this.projectError, '');
        const after = Array.isArray(res.snapshot?.projects) ? res.snapshot.projects : this._projects;
        const created = after.find(project => !beforeIds.has(project.id));
        if (created) {
            this._selectedProjectId = created.id;
            this._editingTypeId = null;
            this._renderAll();
        }
    }

    async _saveProjectEdit(projectId, entry) {
        if (this._destroyed)
            return;
        showMessage(this.projectError, '');
        const name = entry.text.trim();
        if (!name) {
            showMessage(this.projectError, 'Enter a project name.');
            return;
        }

        let res = null;
        try {
            res = await this.ctx.mutate('RenameProject', new GLib.Variant('(ss)', [projectId, name]));
        } catch (error) {
            res = null;
        }
        if (this._destroyed)
            return;
        if (!res || !res.ok) {
            showMessage(this.projectError, formatError(res, 'Could not rename this project.'));
            return;
        }

        this._editingProjectId = null;
        showMessage(this.projectError, '');
        this._renderAll();
    }

    _startEditType(id) {
        if (this._destroyed)
            return;
        this._editingTypeId = id;
        showMessage(this.typeError, '');
        this._renderTypes();
    }

    _cancelEditType() {
        if (this._destroyed)
            return;
        this._editingTypeId = null;
        showMessage(this.typeError, '');
        this._renderTypes();
    }

    async _addTaskType() {
        if (this._destroyed)
            return;
        const project = this._selectedProject();
        if (!project) {
            showMessage(this.typeError, 'Select a project first.');
            return;
        }

        showMessage(this.typeError, '');
        const name = this.typeAddEntry.text.trim();
        if (!name) {
            showMessage(this.typeError, 'Enter a task type name.');
            return;
        }

        setEnabled(this.typeAddBtn, false);
        let res = null;
        try {
            res = await this.ctx.mutate('AddTaskType', new GLib.Variant('(ss)', [project.id, name]));
        } catch (error) {
            res = null;
        }
        if (this._destroyed)
            return;
        setEnabled(this.typeAddBtn, true);

        if (!res || !res.ok) {
            showMessage(this.typeError, formatError(res, 'Could not add this task type.'));
            return;
        }

        this.typeAddEntry.text = '';
        showMessage(this.typeError, '');
        this._renderTypes();
    }

    async _saveTypeEdit(typeId, entry) {
        if (this._destroyed)
            return;
        showMessage(this.typeError, '');
        const name = entry.text.trim();
        if (!name) {
            showMessage(this.typeError, 'Enter a task type name.');
            return;
        }

        let res = null;
        try {
            res = await this.ctx.mutate('RenameTaskType', new GLib.Variant('(ss)', [typeId, name]));
        } catch (error) {
            res = null;
        }
        if (this._destroyed)
            return;
        if (!res || !res.ok) {
            showMessage(this.typeError, formatError(res, 'Could not rename this task type.'));
            return;
        }

        this._editingTypeId = null;
        showMessage(this.typeError, '');
        this._renderTypes();
    }

    _confirmDeleteProject(project) {
        if (this._destroyed)
            return;
        const token = ++this._deleteToken;
        const errorLabel = wrapLabel('', 'tt-error', 400);
        errorLabel.hide();

        const text = wrapLabel(
            `Remove project “${project.name}”? Its task types will be hidden from pickers. Past entries stay in reports.`,
            'tt-body',
            400
        );

        const cancelBtn = button('Cancel', {
            onClicked: () => {
                if (this._deleteToken === token) {
                    this._deleteToken++;
                    this.ctx.overlay.closeDialog(false);
                }
            },
        });

        const removeBtn = button('Remove', {
            styleClass: 'tt-btn tt-danger',
            onClicked: async () => {
                if (this._destroyed || this._deleteToken !== token)
                    return;
                showMessage(errorLabel, '');
                setEnabled(removeBtn, false);
                let res = null;
                try {
                    res = await this.ctx.mutate('DeleteProject', new GLib.Variant('(s)', [project.id]));
                } catch (error) {
                    res = null;
                }
                if (this._destroyed || this._deleteToken !== token)
                    return;
                if (!res || !res.ok) {
                    setEnabled(removeBtn, true);
                    showMessage(errorLabel, formatError(res, 'Could not remove this project.'));
                    return;
                }
                this._deleteToken++;
                this.ctx.overlay.closeDialog(false);
            },
        });

        const actions = hbox('tt-dialog-actions', [spacer(true), cancelBtn, removeBtn], {
            x_expand: true,
        });
        const card = vbox('tt-dialog', [
            label('Remove project?', 'tt-dialog-title'),
            text,
            errorLabel,
            actions,
        ], {width: 440});

        this.ctx.overlay.openDialog(card, {
            onClose: () => {
                this._deleteToken++;
            },
        });
    }

    _confirmDeleteType(project, type) {
        if (this._destroyed)
            return;
        const token = ++this._deleteToken;
        const errorLabel = wrapLabel('', 'tt-error', 400);
        errorLabel.hide();

        const text = wrapLabel(
            `Remove task type “${type.name}” from “${project.name}”? Past entries stay in reports.`,
            'tt-body',
            400
        );

        const cancelBtn = button('Cancel', {
            onClicked: () => {
                if (this._deleteToken === token) {
                    this._deleteToken++;
                    this.ctx.overlay.closeDialog(false);
                }
            },
        });

        const removeBtn = button('Remove', {
            styleClass: 'tt-btn tt-danger',
            onClicked: async () => {
                if (this._destroyed || this._deleteToken !== token)
                    return;
                showMessage(errorLabel, '');
                setEnabled(removeBtn, false);
                let res = null;
                try {
                    res = await this.ctx.mutate('DeleteTaskType', new GLib.Variant('(s)', [type.id]));
                } catch (error) {
                    res = null;
                }
                if (this._destroyed || this._deleteToken !== token)
                    return;
                if (!res || !res.ok) {
                    setEnabled(removeBtn, true);
                    showMessage(errorLabel, formatError(res, 'Could not remove this task type.'));
                    return;
                }
                this._deleteToken++;
                this.ctx.overlay.closeDialog(false);
            },
        });

        const actions = hbox('tt-dialog-actions', [spacer(true), cancelBtn, removeBtn], {
            x_expand: true,
        });
        const card = vbox('tt-dialog', [
            label('Remove task type?', 'tt-dialog-title'),
            text,
            errorLabel,
            actions,
        ], {width: 440});

        this.ctx.overlay.openDialog(card, {
            onClose: () => {
                this._deleteToken++;
            },
        });
    }

    _focusLater(actor, id, kind) {
        if (this._destroyed || !actor)
            return;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            const expected = kind === 'project' ? this._editingProjectId : this._editingTypeId;
            if (expected !== id)
                return GLib.SOURCE_REMOVE;
            try {
                if (actor.get_stage())
                    actor.grab_key_focus();
            } catch (error) {
                // Row may have been rebuilt by a snapshot update.
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    refresh() {
        // Mutations update the snapshot and rebuild both columns.
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._deleteToken++;
        this._projects = [];
        this._snapshot = null;
        this.ctx = null;
    }
}
