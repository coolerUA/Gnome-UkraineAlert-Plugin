import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Soup from 'gi://Soup';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const REGIONS_CACHE_FILE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'ukrmap_regions.json']);
const REGIONS_API_URL = 'https://api.ukrainealarm.com/api/v3/regions';

export default class UkraineAlertPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        this._settings = settings;
        this._window = window;
        this._regionCheckboxes = {};

        // Create a preferences page
        const page = new Adw.PreferencesPage({
            title: _('Settings'),
            icon_name: 'dialog-warning-symbolic',
        });
        window.add(page);

        // API Settings group
        const apiGroup = new Adw.PreferencesGroup({
            title: _('API Settings'),
            description: _('Configure the Ukraine Alarm API connection'),
        });
        page.add(apiGroup);

        // API Token row
        const tokenRow = new Adw.EntryRow({
            title: _('API Token'),
            show_apply_button: true,
        });
        tokenRow.set_text(settings.get_string('api-token'));
        tokenRow.connect('apply', () => {
            settings.set_string('api-token', tokenRow.get_text());
        });
        apiGroup.add(tokenRow);
        this._tokenRow = tokenRow;

        // Level change notifications switch
        const levelRow = new Adw.ActionRow({
            title: _('Notify on Alert Level Changes'),
            subtitle: _('Notify when an active alert switches between Red and Yellow'),
        });
        const levelSwitch = new Gtk.Switch({
            active: settings.get_boolean('notify-level-changes'),
            valign: Gtk.Align.CENTER,
        });
        settings.bind(
            'notify-level-changes',
            levelSwitch,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        levelRow.add_suffix(levelSwitch);
        levelRow.activatable_widget = levelSwitch;
        apiGroup.add(levelRow);

        // Debug logging switch
        const debugRow = new Adw.ActionRow({
            title: _('Enable Debug Logging'),
            subtitle: _('Log debug information for troubleshooting'),
        });
        const debugSwitch = new Gtk.Switch({
            active: settings.get_boolean('enable-debug-log'),
            valign: Gtk.Align.CENTER,
        });
        settings.bind(
            'enable-debug-log',
            debugSwitch,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        debugRow.add_suffix(debugSwitch);
        debugRow.activatable_widget = debugSwitch;
        apiGroup.add(debugRow);

        // Log file path entry
        const logFileRow = new Adw.EntryRow({
            title: _('Log File Path'),
            show_apply_button: true,
        });
        logFileRow.set_text(settings.get_string('log-file-path'));
        logFileRow.connect('apply', () => {
            settings.set_string('log-file-path', logFileRow.get_text());
        });
        apiGroup.add(logFileRow);

        // Regions group
        const regionsGroup = new Adw.PreferencesGroup({
            title: _('Regions to Monitor'),
            description: _('Select regions to monitor for alerts'),
        });
        page.add(regionsGroup);
        this._regionsGroup = regionsGroup;

        // Status label (for feedback messages)
        const statusLabel = new Gtk.Label({
            label: _('Ready'),
            halign: Gtk.Align.START,
            margin_top: 6,
            margin_bottom: 6,
        });
        regionsGroup.add(statusLabel);
        this._statusLabel = statusLabel;

        // Refresh regions button
        const refreshButton = new Gtk.Button({
            label: _('Refresh Regions List'),
            margin_top: 6,
            margin_bottom: 6,
        });
        refreshButton.connect('clicked', () => {
            this._fetchRegions();
        });
        regionsGroup.add(refreshButton);
        this._refreshButton = refreshButton;

        // Load bundled regions button (no token required)
        const bundledButton = new Gtk.Button({
            label: _('Load Bundled Regions'),
            margin_top: 6,
            margin_bottom: 6,
        });
        bundledButton.connect('clicked', () => {
            this._loadBundledRegions();
        });
        regionsGroup.add(bundledButton);
        this._bundledButton = bundledButton;
        this._regionsBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            margin_start: 12,
            margin_end: 12,
            margin_top: 12,
            margin_bottom: 12,
        });
        regionsGroup.add(this._regionsBox);

        // Load cached regions
        this._loadRegionsFromCache();

        // Manual Zone IDs group (fallback)
        const manualGroup = new Adw.PreferencesGroup({
            title: _('Manual Zone IDs'),
            description: _('Or enter comma-separated region IDs manually'),
        });
        page.add(manualGroup);

        const zonesRow = new Adw.EntryRow({
            title: _('Zone IDs'),
            show_apply_button: true,
        });
        zonesRow.set_text(settings.get_string('zone-ids'));
        zonesRow.connect('apply', () => {
            settings.set_string('zone-ids', zonesRow.get_text());
            this._updateCheckboxesFromSettings();
        });
        manualGroup.add(zonesRow);
        this._zonesRow = zonesRow;
    }

    _loadRegionsFromCache() {
        try {
            const file = Gio.File.new_for_path(REGIONS_CACHE_FILE);
            if (!file.query_exists(null)) {
                this._statusLabel.set_label(_('No regions cache. Click "Refresh Regions List" to fetch or "Load Bundled Regions" to use local data.'));
                return;
            }

            let [ok, contents] = file.load_contents(null);
            if (ok && contents) {
                let str = (typeof contents === 'string') ? contents : new TextDecoder().decode(contents);
                let regions = JSON.parse(str);
                this._displayRegions(regions);
            }
        } catch (e) {
            this._statusLabel.set_label(_('Error loading cache: ') + e.message);
        }
    }

    // Load bundled regions.json shipped with the extension
    _loadBundledRegions() {
        try {
            const file = Gio.File.new_for_path(this.dir.get_child('regions.json').get_path());
            if (!file.query_exists(null)) {
                this._statusLabel.set_label(_('Bundled regions not found in extension.'));
                return;
            }
            let [ok, contents] = file.load_contents(null);
            if (!ok || !contents) {
                this._statusLabel.set_label(_('Failed to read bundled regions.'));
                return;
            }
            let str = (typeof contents === 'string') ? contents : new TextDecoder().decode(contents);
            const parsed = JSON.parse(str);
            let stateRegions = null;
            if (parsed && Array.isArray(parsed.states)) stateRegions = parsed.states;
            else if (Array.isArray(parsed)) stateRegions = parsed;
            else if (parsed && typeof parsed === 'object') stateRegions = Object.entries(parsed).map(([id, name]) => ({ regionId: id, regionName: name, regionType: 'State' }));
            else {
                this._statusLabel.set_label(_('Bundled regions: unknown format'));
                return;
            }

            // Save to cache
            const cacheFile = Gio.File.new_for_path(REGIONS_CACHE_FILE);
            cacheFile.replace_contents(JSON.stringify(stateRegions, null, 2), null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);

            this._displayRegions(stateRegions);
            this._statusLabel.set_label(_(`Loaded and cached ${stateRegions.length} bundled regions`));
        } catch (e) {
            this._statusLabel.set_label(_('Error loading bundled regions: ') + e.message);
        }
    }

    _displayRegions(regions) {
        // Clear existing
        let child = this._regionsBox.get_first_child();
        while (child) {
            let next = child.get_next_sibling();
            this._regionsBox.remove(child);
            child = next;
        }
        this._regionCheckboxes = {};

        if (!regions || regions.length === 0) {
            this._statusLabel.set_label(_('No regions in cache.'));
            return;
        }

        this._statusLabel.set_label(_(`Loaded ${regions.length} regions from cache`));

        // Get currently selected zone IDs
        const selectedIds = this._settings.get_string('zone-ids')
            .split(',')
            .map(s => s.trim())
            .filter(s => s);

        // Create expandable rows for each state
        for (let state of regions) {
            if (state.regionType !== 'State') continue;

            // Create expander for the state
            const expander = new Gtk.Expander({
                label: `${state.regionName} (${state.regionId})`,
                margin_top: 6,
            });

            const stateBox = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 4,
                margin_start: 20,
                margin_top: 6,
                margin_bottom: 6,
            });

            // State checkbox
            const stateCheck = new Gtk.CheckButton({
                label: `${state.regionName}`,
                active: selectedIds.includes(String(state.regionId)),
            });
            stateCheck.connect('toggled', () => {
                this._updateSettingsFromCheckboxes();
            });
            stateBox.append(stateCheck);
            this._regionCheckboxes[String(state.regionId)] = stateCheck;

            // Child regions (districts) - API uses regionChildIds
            const childRegions = state.regionChildIds || state.childRegions || [];
            if (childRegions.length > 0) {
                const childrenLabel = new Gtk.Label({
                    label: _('Districts:'),
                    halign: Gtk.Align.START,
                    margin_top: 6,
                    margin_start: 10,
                });
                stateBox.append(childrenLabel);

                for (let child of childRegions) {
                    const childCheck = new Gtk.CheckButton({
                        label: `${child.regionName} (${child.regionId})`,
                        active: selectedIds.includes(String(child.regionId)),
                        margin_start: 20,
                    });
                    childCheck.connect('toggled', () => {
                        this._updateSettingsFromCheckboxes();
                    });
                    stateBox.append(childCheck);
                    this._regionCheckboxes[String(child.regionId)] = childCheck;
                }
            }

            expander.set_child(stateBox);
            this._regionsBox.append(expander);
        }
    }

    _updateSettingsFromCheckboxes() {
        const selectedIds = [];
        for (let [id, checkbox] of Object.entries(this._regionCheckboxes)) {
            if (checkbox.get_active()) {
                selectedIds.push(id);
            }
        }
        const zoneIds = selectedIds.join(',');
        this._settings.set_string('zone-ids', zoneIds);
        this._zonesRow.set_text(zoneIds);
    }

    _updateCheckboxesFromSettings() {
        const selectedIds = this._settings.get_string('zone-ids')
            .split(',')
            .map(s => s.trim())
            .filter(s => s);

        for (let [id, checkbox] of Object.entries(this._regionCheckboxes)) {
            checkbox.set_active(selectedIds.includes(id));
        }
    }

    _fetchRegions() {
        const token = this._tokenRow.get_text();
        if (!token) {
            this._statusLabel.set_label(_('Please enter API token first'));
            return;
        }

        this._statusLabel.set_label(_('Fetching regions...'));
        this._refreshButton.set_sensitive(false);

        try {
            const session = new Soup.Session();
            const message = Soup.Message.new('GET', REGIONS_API_URL);
            message.request_headers.append('Authorization', token);
            message.request_headers.append('accept', 'application/json');

            session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null, (_sess, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    const bodyStr = new TextDecoder().decode(bytes.get_data());

                    if (message.status_code >= 400) {
                        this._statusLabel.set_label(_(`Error: HTTP ${message.status_code}`));
                        this._refreshButton.set_sensitive(true);
                        return;
                    }

                    const response = JSON.parse(bodyStr);
                    // API returns {"states": [...]} structure
                    const regions = response.states || response;
                    const stateRegions = Array.isArray(regions) ? regions.filter(r => r.regionType === 'State') : [];

                    // Save to cache
                    const file = Gio.File.new_for_path(REGIONS_CACHE_FILE);
                    file.replace_contents(
                        JSON.stringify(stateRegions, null, 2),
                        null,
                        false,
                        Gio.FileCreateFlags.REPLACE_DESTINATION,
                        null
                    );

                    this._displayRegions(stateRegions);
                    this._statusLabel.set_label(_(`Fetched and cached ${stateRegions.length} regions`));
                } catch (e) {
                    this._statusLabel.set_label(_('Error: ') + e.message);
                }
                this._refreshButton.set_sensitive(true);
            });
        } catch (e) {
            this._statusLabel.set_label(_('Error: ') + e.message);
            this._refreshButton.set_sensitive(true);
        }
    }
}