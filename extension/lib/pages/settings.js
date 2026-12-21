import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {DEFAULT_REPO_NAME} from '../format.js';
import {
    button,
    ellipsize,
    entryField,
    hbox,
    icon,
    label,
    makeScroll,
    setEnabled,
    showMessage,
    spacer,
    vbox,
    wrapLabel,
} from '../widgets.js';

const VERIFY_URI = 'https://github.com/login/device';
const CONTENT_WIDTH = 740;

function formatError(res, fallback) {
    return res && typeof res.error === 'string' && res.error ? res.error : fallback;
}

function setEntryEnabled(entry, enabled) {
    entry.reactive = enabled;
    entry.can_focus = enabled;
    entry.opacity = enabled ? 255 : 120;
}

export class SettingsPage {
    constructor(ctx) {
        this.ctx = ctx;

        this._destroyed = false;
        this._snapshot = null;
        this._github = {};
        this._sync = {};
        this._settingText = false;
        this._clientIdTouched = false;
        this._repoNameTouched = false;
        this._loginActionPending = false;
        this._repoActionPending = false;
        this._lastOpenedCode = '';
        this._disconnectToken = 0;

        this.content = vbox('tt-settings', [], {x_expand: true});
        this.content.add_child(this._buildAccountCard());
        this.content.add_child(this._buildBackupCard());
        this.content.add_child(this._buildHelpCard());

        this.root = makeScroll(this.content, {
            styleClass: 'tt-settings-scroll',
            xExpand: true,
            yExpand: true,
            vPolicy: St.PolicyType.AUTOMATIC,
        });

        this._applyState();
    }

    _buildHelpCard() {
        const text = wrapLabel(
            'Time Tracker signs in with a GitHub App using the browser device flow. The app requests only repository creation, repository contents read/write, and metadata read. Access keys are kept in GNOME Keyring.',
            'tt-note',
            CONTENT_WIDTH
        );
        return vbox('tt-settings-card', [
            label('About GitHub access', 'tt-section-title'),
            text,
        ], {x_expand: true});
    }

    _buildAccountCard() {
        // Disconnected / signing-in view.
        this.clientIdEntry = entryField({
            hint: 'GitHub App Client ID',
            accessibleName: 'GitHub App Client ID',
            onChanged: () => {
                if (this._settingText)
                    return;
                this._clientIdTouched = true;
                showMessage(this.clientError, '');
            },
            onActivate: () => {
                if (!this._loginActionPending)
                    this._onConnectClicked();
            },
        });

        this.connectBtn = button('Connect GitHub', {
            styleClass: 'tt-btn tt-primary',
            onClicked: () => this._onConnectClicked(),
        });

        const clientRow = hbox('tt-row', [this.clientIdEntry, this.connectBtn], {
            x_expand: true,
        });

        this.clientError = wrapLabel('', 'tt-error', CONTENT_WIDTH);
        this.clientError.hide();
        this.loginErrorLabel = wrapLabel('', 'tt-error', CONTENT_WIDTH);
        this.loginErrorLabel.hide();
        this.startingLabel = label('Starting GitHub sign-in…', 'tt-muted');
        this.startingLabel.hide();

        this.clientEntryBox = vbox('tt-col', [
            label('GitHub App Client ID', 'tt-muted tt-small'),
            clientRow,
            wrapLabel(
                'Use the Client ID of the GitHub App registered for Time Tracker. Device Flow must be enabled on that app.',
                'tt-note',
                CONTENT_WIDTH
            ),
        ], {x_expand: true});

        // Awaiting approval in the browser.
        this.codeLabel = label('', 'tt-code tt-mono', {
            x_align: Clutter.ActorAlign.CENTER,
        });

        this.copyCodeBtn = button('Copy code', {
            onClicked: () => this._copyCode(this._github.user_code || ''),
        });
        this.openBrowserBtn = button('Open browser', {
            styleClass: 'tt-btn tt-primary',
            onClicked: () => this._openBrowser(),
        });
        this.cancelLoginBtn = button('Cancel', {
            onClicked: () => this._onCancelLogin(),
        });

        const codeActions = hbox('tt-row', [
            this.copyCodeBtn,
            this.openBrowserBtn,
            spacer(true),
            this.cancelLoginBtn,
        ], {x_expand: true});

        this.codeHint = wrapLabel('', 'tt-note', CONTENT_WIDTH);

        this.awaitingBox = vbox('tt-awaiting-card', [
            label('Approve in your browser', 'tt-section-title'),
            label('Enter this code on GitHub:', 'tt-muted'),
            this.codeLabel,
            this.codeHint,
            codeActions,
            label('Waiting for approval…', 'tt-muted'),
        ], {x_expand: true});
        this.awaitingBox.hide();

        this.disconnectedBox = vbox('tt-col', [
            wrapLabel(
                'Sign in with GitHub in your browser. No password or access key is typed here.',
                'tt-muted',
                CONTENT_WIDTH
            ),
            this.clientEntryBox,
            this.clientError,
            this.startingLabel,
            this.loginErrorLabel,
            this.awaitingBox,
        ], {x_expand: true});

        // Connected view.
        this.connectedLabel = label('Connected', 'tt-section-title', {
            x_expand: true,
        });
        ellipsize(this.connectedLabel);

        this.disconnectBtn = button('Disconnect GitHub', {
            onClicked: () => this._confirmDisconnect(),
        });

        const connectedRow = hbox('tt-row', [
            icon('object-select-symbolic', {size: 16, styleClass: 'tt-icon tt-icon-success'}),
            this.connectedLabel,
            this.disconnectBtn,
        ], {x_expand: true});

        this.connectedNote = wrapLabel(
            'Automatic backup starts after you connect a repository below.',
            'tt-note',
            CONTENT_WIDTH
        );

        this.connectedBox = vbox('tt-col', [connectedRow, this.connectedNote], {
            x_expand: true,
        });
        this.connectedBox.hide();

        this.accountCard = vbox('tt-settings-card', [
            label('GitHub account', 'tt-section-title'),
            this.disconnectedBox,
            this.connectedBox,
        ], {x_expand: true});

        return this.accountCard;
    }

    _buildBackupCard() {
        // No repository connected yet.
        this.repoNameEntry = entryField({
            hint: 'Repository name',
            text: DEFAULT_REPO_NAME,
            accessibleName: 'Repository name',
            onChanged: () => {
                if (this._settingText)
                    return;
                this._repoNameTouched = true;
                showMessage(this.repoLocalError, '');
            },
            onActivate: () => {
                if (!this._repoActionPending)
                    this._onCreateRepoClicked();
            },
        });

        this.createRepoBtn = button('Create private repo', {
            styleClass: 'tt-btn tt-primary',
            onClicked: () => this._onCreateRepoClicked(),
        });

        const repoRow = hbox('tt-row', [this.repoNameEntry, this.createRepoBtn], {
            x_expand: true,
        });

        this.repoWorkingLabel = label('Creating or connecting repository…', 'tt-muted');
        this.repoWorkingLabel.hide();
        this.repoSetupErrorLabel = wrapLabel('', 'tt-error', CONTENT_WIDTH);
        this.repoSetupErrorLabel.hide();
        this.repoLocalError = wrapLabel('', 'tt-error', CONTENT_WIDTH);
        this.repoLocalError.hide();

        this.repoSetupBox = vbox('tt-col', [
            wrapLabel(
                'Create a new private repository for your time data. To restore a backup made by this app, enter the same repository name.',
                'tt-muted',
                CONTENT_WIDTH
            ),
            label('Repository name', 'tt-muted tt-small'),
            repoRow,
            this.repoWorkingLabel,
            this.repoSetupErrorLabel,
        ], {x_expand: true});

        // Repository connected.
        this.repoNameLabel = label('', 'tt-section-title', {
            x_expand: true,
        });
        ellipsize(this.repoNameLabel);

        this.syncNowBtn = button('Sync now', {
            onClicked: () => this._onSyncNowClicked(),
        });

        this.repoBranchLabel = label('', 'tt-note');

        this.repoConnectedBox = vbox('tt-col', [
            hbox('tt-row', [
                icon('folder-symbolic', {size: 16, styleClass: 'tt-icon'}),
                this.repoNameLabel,
                this.syncNowBtn,
            ], {x_expand: true}),
            this.repoBranchLabel,
            this.syncStateLabel = label('', 'tt-body'),
            this.syncDetailLabel = wrapLabel('', 'tt-note', CONTENT_WIDTH),
        ], {x_expand: true});
        this.repoConnectedBox.hide();

        this.backupCard = vbox('tt-settings-card', [
            label('Backup repository', 'tt-section-title'),
            this.repoSetupBox,
            this.repoConnectedBox,
            this.repoLocalError,
        ], {x_expand: true});
        this.backupCard.hide();

        return this.backupCard;
    }

    setSnapshot(snapshot) {
        if (this._destroyed)
            return;
        this._snapshot = snapshot || null;
        this._github = snapshot?.github || {};
        this._sync = snapshot?.sync || {};

        const loginStatus = this._github.login_status || 'idle';
        if (loginStatus !== 'idle')
            this._loginActionPending = false;

        const repoStatus = this._github.repo_setup_status || 'idle';
        if (repoStatus !== 'idle' || this._github.repo)
            this._repoActionPending = false;

        this._prefillClientId();
        this._applyState();
    }

    _prefillClientId() {
        if (this._clientIdTouched)
            return;
        const value = this._github.client_id || this._github.default_client_id || '';
        if (value && this.clientIdEntry.text !== value) {
            this._settingText = true;
            this.clientIdEntry.text = value;
            this._settingText = false;
        }
    }

    _setRepoNameText(value) {
        this._settingText = true;
        this.repoNameEntry.text = value;
        this._settingText = false;
    }

    _applyState() {
        if (this._destroyed)
            return;

        const github = this._github || {};
        const connected = !!github.connected;
        const loginStatus = github.login_status || 'idle';
        const repo = github.repo || null;
        const repoStatus = github.repo_setup_status || 'idle';

        if (connected) {
            this.connectedBox.show();
            this.disconnectedBox.hide();
            this.connectedLabel.text = `Connected as @${github.login || 'github'}`;
            this.backupCard.show();
            this._lastOpenedCode = '';
        } else {
            this.connectedBox.hide();
            this.disconnectedBox.show();
            this.backupCard.hide();
            this.awaitingBox.hide();
            this.backupCard.hide();

            const awaiting = loginStatus === 'awaiting' && !!github.user_code;
            const starting = loginStatus === 'starting' || (this._loginActionPending && loginStatus === 'idle');

            if (awaiting) {
                this.clientEntryBox.hide();
                this.awaitingBox.show();
                this.startingLabel.hide();
                showMessage(this.loginErrorLabel, '');
                setEnabled(this.connectBtn, false);

                const code = github.user_code;
                if (this.codeLabel.text !== code) {
                    this.codeLabel.text = code;
                    this.codeHint.text = 'The code will be copied to your clipboard and your browser will open.';
                }
                if (this._lastOpenedCode !== code) {
                    this._lastOpenedCode = code;
                    this._copyAndOpenBrowser(code);
                }
            } else {
                this.awaitingBox.hide();
                this.clientEntryBox.show();
                this.codeLabel.text = '';
                this._lastOpenedCode = '';

                if (loginStatus === 'error') {
                    showMessage(
                        this.loginErrorLabel,
                        github.login_error || 'GitHub sign-in failed. Try again.'
                    );
                } else {
                    showMessage(this.loginErrorLabel, '');
                }

                if (starting)
                    this.startingLabel.show();
                else
                    this.startingLabel.hide();

                setEnabled(this.connectBtn, !starting);
                setEntryEnabled(this.clientIdEntry, !starting);
            }
        }

        if (connected) {
            if (repo) {
                this.repoSetupBox.hide();
                this.repoConnectedBox.show();

                this.repoNameLabel.text = repo.full_name ||
                    `${repo.owner || ''}/${repo.name || ''}`.replace(/^\/|\/$/g, '');
                this.repoBranchLabel.text = `Private backup repository · branch ${repo.branch || 'main'}`;

                const sync = this._sync || {};
                const syncState = sync.state || 'not_connected';
                if (syncState === 'synced') {
                    this.syncStateLabel.text = 'All changes are backed up.';
                    showMessage(this.syncDetailLabel, '');
                } else if (syncState === 'pending') {
                    this.syncStateLabel.text = 'Backup state: Sync pending';
                    showMessage(
                        this.syncDetailLabel,
                        sync.detail || 'Changes are waiting to be uploaded. Failed uploads retry automatically.'
                    );
                } else {
                    this.syncStateLabel.text = 'Backup state: Not connected';
                    showMessage(this.syncDetailLabel, sync.detail || '');
                }
            } else {
                this.repoConnectedBox.hide();
                this.repoSetupBox.show();

                const working = repoStatus === 'working' ||
                    (this._repoActionPending && repoStatus === 'idle');
                setEnabled(this.createRepoBtn, !working);
                setEntryEnabled(this.repoNameEntry, !working);
                if (this.createRepoBtn.textLabel)
                    this.createRepoBtn.textLabel.text = working ? 'Working…' : 'Create private repo';
                this.repoWorkingLabel.visible = working;
                showMessage(
                    this.repoSetupErrorLabel,
                    repoStatus === 'error' ? (github.repo_setup_error || 'Repository setup failed.') : ''
                );
            }
        } else {
            this.repoSetupBox.show();
            this.repoConnectedBox.hide();
            this.repoWorkingLabel.hide();
            setEnabled(this.createRepoBtn, false);
            showMessage(this.repoSetupErrorLabel, '');
        }
    }

    onShow() {
        if (this._destroyed)
            return;
        this._prefillClientId();
        this._applyState();
    }

    focusInput() {
        if (this._destroyed)
            return;
        if (!this._github.connected && this.clientEntryBox.visible)
            this.clientIdEntry.grab_key_focus();
    }

    refresh() {
        // Settings are driven entirely by snapshots and direct actions.
    }

    _copyCode(code) {
        if (!code)
            return false;
        try {
            const clipboard = St.Clipboard.get_default();
            clipboard.set_text(St.ClipboardType.CLIPBOARD, code);
            this.codeHint.text = 'Copied to clipboard. Enter it at github.com/login/device.';
            return true;
        } catch (error) {
            this.codeHint.text = 'Select the code and copy it, then enter it at github.com/login/device.';
            return false;
        }
    }

    _openBrowser() {
        let opened = false;
        try {
            opened = Gio.AppInfo.launch_default_for_uri(this._github.verification_uri || VERIFY_URI, null);
        } catch (error) {
            opened = false;
        }
        if (!opened) {
            this.codeHint.text = 'Could not open the browser. Open https://github.com/login/device and enter the code.';
            return;
        }
        try {
            const clipboard = St.Clipboard.get_default();
            clipboard.set_text(St.ClipboardType.CLIPBOARD, this._github.user_code || '');
            this.codeHint.text = 'Code copied to clipboard. Enter it in your browser to approve access.';
        } catch (error) {
            this.codeHint.text = 'Enter the code in your browser to approve access.';
        }
    }

    _copyAndOpenBrowser(code) {
        this._copyCode(code);
        let opened = false;
        try {
            opened = Gio.AppInfo.launch_default_for_uri(this._github.verification_uri || VERIFY_URI, null);
        } catch (error) {
            opened = false;
        }
        if (!opened) {
            this.codeHint.text = 'Could not open the browser. Open https://github.com/login/device and enter the code.';
            return;
        }
        this.codeHint.text = 'Code copied to clipboard. Enter it in your browser to approve access.';
    }

    async _onConnectClicked() {
        if (this._destroyed)
            return;
        showMessage(this.clientError, '');
        showMessage(this.loginErrorLabel, '');

        const clientId = this.clientIdEntry.text.trim();
        if (!clientId) {
            showMessage(this.clientError, 'Enter your GitHub App Client ID.');
            return;
        }

        this._loginActionPending = true;
        this._lastOpenedCode = '';
        this._applyState();

        let res = null;
        try {
            res = await this.ctx.mutate('StartGitHubLogin', new GLib.Variant('(s)', [clientId]));
        } catch (error) {
            res = null;
        }
        if (this._destroyed)
            return;

        if (!res || !res.ok) {
            this._loginActionPending = false;
            this._applyState();
            showMessage(this.clientError, formatError(res, 'Could not start GitHub sign-in.'));
            return;
        }

        // A snapshot normally arrives through mutate() or StateChanged. If the
        // service returned only ok, keep showing the starting state until then.
        this._applyState();
    }

    async _onCancelLogin() {
        if (this._destroyed)
            return;
        showMessage(this.loginErrorLabel, '');
        setEnabled(this.cancelLoginBtn, false);
        let res = null;
        try {
            res = await this.ctx.mutate('CancelGitHubLogin', null);
        } catch (error) {
            res = null;
        }
        if (this._destroyed)
            return;
        setEnabled(this.cancelLoginBtn, true);
        if (!res || !res.ok) {
            showMessage(this.loginErrorLabel, formatError(res, 'Could not cancel GitHub sign-in.'));
            return;
        }
        this._lastOpenedCode = '';
        this._applyState();
    }

    async _onCreateRepoClicked() {
        if (this._destroyed)
            return;
        showMessage(this.repoLocalError, '');
        const name = this.repoNameEntry.text.trim();
        if (!name) {
            showMessage(this.repoLocalError, 'Enter a repository name.');
            return;
        }

        this._repoActionPending = true;
        this._applyState();

        let res = null;
        try {
            res = await this.ctx.mutate('CreateOrConnectRepo', new GLib.Variant('(s)', [name]));
        } catch (error) {
            res = null;
        }
        if (this._destroyed)
            return;

        if (!res || !res.ok) {
            this._repoActionPending = false;
            this._applyState();
            showMessage(this.repoLocalError, formatError(res, 'Could not create or connect this repository.'));
            return;
        }
        this._applyState();
    }

    async _onSyncNowClicked() {
        if (this._destroyed)
            return;
        showMessage(this.repoLocalError, '');
        setEnabled(this.syncNowBtn, false);

        let res = null;
        try {
            res = await this.ctx.mutate('SyncNow', null);
        } catch (error) {
            res = null;
        }
        if (this._destroyed)
            return;
        setEnabled(this.syncNowBtn, true);
        if (!res || !res.ok) {
            showMessage(this.repoLocalError, formatError(res, 'Could not start a sync.'));
            return;
        }
    }

    _confirmDisconnect() {
        if (this._destroyed)
            return;

        const token = ++this._disconnectToken;
        const errorLabel = wrapLabel('', 'tt-error', 400);
        errorLabel.hide();

        const text = wrapLabel(
            'Disconnect GitHub? Local time data stays on this computer. Automatic backup stops. Sign in again to reconnect.',
            'tt-body',
            400
        );

        const cancelBtn = button('Cancel', {
            onClicked: () => {
                if (this._disconnectToken === token) {
                    this._disconnectToken++;
                    this.ctx.overlay.closeDialog(false);
                }
            },
        });

        const disconnectBtn = button('Disconnect', {
            styleClass: 'tt-btn tt-danger',
            onClicked: async () => {
                if (this._destroyed || this._disconnectToken !== token)
                    return;
                showMessage(errorLabel, '');
                setEnabled(disconnectBtn, false);

                let res = null;
                try {
                    res = await this.ctx.mutate('DisconnectGitHub', null);
                } catch (error) {
                    res = null;
                }
                if (this._destroyed || this._disconnectToken !== token)
                    return;

                if (!res || !res.ok) {
                    setEnabled(disconnectBtn, true);
                    showMessage(errorLabel, formatError(res, 'Could not disconnect GitHub.'));
                    return;
                }

                this._disconnectToken++;
                this.ctx.overlay.closeDialog(false);
                this._clientIdTouched = false;
                this._repoNameTouched = false;
                this._loginActionPending = false;
                this._repoActionPending = false;
                this._lastOpenedCode = '';
                this._setRepoNameText(DEFAULT_REPO_NAME);
                showMessage(this.clientError, '');
                showMessage(this.repoLocalError, '');
                this._prefillClientId();
                this._applyState();
            },
        });

        const actions = hbox('tt-dialog-actions', [spacer(true), cancelBtn, disconnectBtn], {
            x_expand: true,
        });

        const card = vbox('tt-dialog', [
            label('Disconnect GitHub?', 'tt-dialog-title'),
            text,
            errorLabel,
            actions,
        ], {width: 440});

        this.ctx.overlay.openDialog(card, {
            onClose: () => {
                this._disconnectToken++;
            },
        });
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._disconnectToken++;
        this._snapshot = null;
        this._github = {};
        this._sync = {};
        this.ctx = null;
    }
}
