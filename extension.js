/* extension.js
 *
 * Ukraine Air Alert Monitor for GNOME Shell
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 2 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

// Modern ES6 imports for GNOME Shell 45+
import GObject from 'gi://GObject';
import St from 'gi://St';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

// Ajax Systems API (from mobile app) - NO AUTHENTICATION REQUIRED
const STATUS_API_URL = 'https://air-save.ops.ajax.systems/api/mobile/status/regions/v2';

// UkraineAlarm API endpoints (require token)
const REGIONS_API_URL = 'https://api.ukrainealarm.com/api/v3/regions';
const ALERTS_API_URL = 'https://api.ukrainealarm.com/api/v3/alerts';
const REGIONS_CACHE_FILE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'ukrmap_regions.json']);

// Public remote JSON resource (raw GitHub URL)
const REMOTE_REGIONS_URL = 'https://raw.githubusercontent.com/coolerUA/Gnome-UkraineAlert-Plugin/refs/heads/main/regions.json';

const DEFAULT_ZONE_IDS = '31';
const LOG_FILE = '/dev/shm/ukrmap.log';
const POLLING_INTERVAL_SECONDS = 15; // Fast polling since API is lightweight

// Global settings reference for logging (set by indicator)
let _globalSettings = null;

// Alert types (UkraineAlarm API v3 AlertType enum + Ajax-specific RAPID_V2)
const ALERT_TYPES = {
    'AIR': { emoji: '🔴', label: 'Air' },
    'ARTILLERY': { emoji: '💥', label: 'Artillery' },
    'CHEMICAL': { emoji: '☢️', label: 'Chemical' },
    'NUCLEAR': { emoji: '☢️', label: 'Nuclear' },
    'URBAN_FIGHTS': { emoji: '🏙️', label: 'Urban fights' },
    'INFO': { emoji: 'ℹ️', label: 'Info' },
    'CUSTOM': { emoji: '⚠️', label: 'Custom' },
    'RAPID_V2': { emoji: '⚡', label: 'Rapid' },
    'UNKNOWN': { emoji: '⚠️', label: 'Alert' },
};

// Alert levels (API v3: activeAlertLevels[].alertLevel = Red|Yellow; Ajax: alertLevel = RED|YELLOW|null)
const ALERT_LEVELS = {
    'RED': { emoji: '🔴', label: 'Red', color: '#ff4444', rank: 2 },
    'YELLOW': { emoji: '🟡', label: 'Yellow', color: '#ffcc00', rank: 1 },
};

const STATUS_EMOJI = {
    'ok': '🟢',
    'unknown': '⚪',
};

// Normalize alert level from either API to 'RED' | 'YELLOW' | null
function normalizeLevel(level) {
    if (!level) return null;
    const l = String(level).toUpperCase();
    return ALERT_LEVELS[l] ? l : null;
}

// Highest alert level among a region's alarms (RED > YELLOW > null)
function getRegionLevel(alarms) {
    let best = null;
    for (let alarm of alarms || []) {
        const lvl = normalizeLevel(alarm.alertLevel);
        if (lvl && (!best || ALERT_LEVELS[lvl].rank > ALERT_LEVELS[best].rank)) best = lvl;
    }
    return best;
}

function getTypeInfo(alarmType) {
    return ALERT_TYPES[alarmType] || ALERT_TYPES['UNKNOWN'];
}

// Short human-readable description of one alarm, e.g. "Air (Red)" or "Artillery"
function describeAlarm(alarm) {
    const type = getTypeInfo(alarm.alarmType);
    const lvl = normalizeLevel(alarm.alertLevel);
    let text = type.label;
    if (alarm.alarmType === 'CUSTOM' && alarm.customAlarmData) {
        const custom = alarm.customAlarmData.description || alarm.customAlarmData.title;
        if (custom) text = custom;
    }
    if (lvl) text += ` (${ALERT_LEVELS[lvl].label})`;
    return text;
}

// Safely convert response body to string using TextDecoder (modern approach)
function bytesToString(data) {
    try {
        if (data === null || data === undefined) return '';
        if (typeof data === 'string') return data;
        if (data instanceof Uint8Array) {
            return new TextDecoder('utf-8').decode(data);
        }
        // GBytes - get the data as Uint8Array
        if (typeof data.get_data === 'function') {
            try {
                let d = data.get_data();
                if (d instanceof Uint8Array) {
                    return new TextDecoder('utf-8').decode(d);
                }
            } catch (e) {}
        }
        // GBytes toArray fallback
        if (typeof data.toArray === 'function') {
            try {
                let arr = data.toArray();
                return new TextDecoder('utf-8').decode(new Uint8Array(arr));
            } catch (e) {}
        }
        return String(data);
    } catch (e) {
        return '';
    }
}

// Append log to file (only if debug logging is enabled)
function appendLog(msg) {
    try {
        // Check if debug logging is enabled
        if (!_globalSettings || !_globalSettings.get_boolean('enable-debug-log')) {
            return;
        }

        // Get log file path from settings, fallback to default
        let logFilePath = LOG_FILE;
        try {
            logFilePath = _globalSettings.get_string('log-file-path') || LOG_FILE;
        } catch (e) {
            logFilePath = LOG_FILE;
        }

        const ts = GLib.DateTime.new_now_local().format('%Y-%m-%d %H:%M:%S');
        const line = `${ts} ${msg}\n`;
        const file = Gio.File.new_for_path(logFilePath);
        const stream = file.append_to(Gio.FileCreateFlags.NONE, null);
        stream.write_all(line, null);
        stream.close(null);
    } catch (e) {}
}

// Load regions cache from file
function loadRegionsCache() {
    try {
        const file = Gio.File.new_for_path(REGIONS_CACHE_FILE);
        if (!file.query_exists(null)) return null;
        let [ok, contents] = file.load_contents(null);
        if (ok && contents) {
            let str = bytesToString(contents);
            return JSON.parse(str);
        }
    } catch (e) {
        appendLog(`ERROR loading regions cache: ${e}`);
    }
    return null;
}

// Save regions cache to file
function saveRegionsCache(regions) {
    try {
        const file = Gio.File.new_for_path(REGIONS_CACHE_FILE);
        const json = JSON.stringify(regions, null, 2);
        file.replace_contents(json, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        appendLog(`Saved regions cache: ${regions.length} states`);
    } catch (e) {
        appendLog(`ERROR saving regions cache: ${e}`);
    }
}

// Check if regions cache exists
function hasRegionsCache() {
    try {
        const file = Gio.File.new_for_path(REGIONS_CACHE_FILE);
        return file.query_exists(null);
    } catch (e) {
        return false;
    }
}

const UkrMapIndicator = GObject.registerClass(
class UkrMapIndicator extends PanelMenu.Button {
    _init(extensionObject) {
        super._init(0.0, 'UkrMap Indicator');
        this._extensionObject = extensionObject;

        // Use a box layout to hold multiple labels (one per region)
        this._box = new St.BoxLayout({
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });
        this.add_child(this._box);

        // Single label for initial loading state
        this._label = new St.Label({
            text: 'Loading alerts...',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._box.add_child(this._label);

        // Tooltip storage
        this._tooltipText = '';

        // Status section in menu (shows alert durations)
        this._statusSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._statusSection);

        // Add separator
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Settings menu
        this._settingsItem = new PopupMenu.PopupMenuItem('Settings');
        this._settingsItem.connect('activate', () => this._openSettings());
        this.menu.addMenuItem(this._settingsItem);

        // GSettings
        this._settings = this._loadSettings();

        // Set global settings reference for appendLog function
        _globalSettings = this._settings;

        // HTTP session
        try {
            this._session = new Soup.Session();
        } catch (e) {
            this._session = null;
            appendLog(`ERROR: Failed to create Soup session: ${e}`);
        }

        // State tracking
        this._lastAlerts = {}; // Map of regionId -> alarm data
        this._regionNames = {}; // Cache region names from API
        this._alertDetails = {}; // Map of regionId -> detailed alert info (lastUpdate, etc.)
        this._timeoutId = 0;
        this._fetchingRegions = false;
        this._tooltipUpdateId = 0; // Timeout ID for tooltip updates

        // Load regions cache and populate region names
        this._loadRegionNamesFromCache();

        // If no cache is present, fetch regions from GitHub and/or API
        if (!hasRegionsCache()) {
            // Fetch bundled regions from GitHub (no auth required)
            this._loadBundledRegions();

            // If the user has provided an API token, also attempt token-based fetch
            if (this._settings && (this._settings.get_string('api-token') || '').trim()) {
                this._fetchRegionsCache();
            }
        }

        // Connect to settings changes
        if (this._settings) {
            this._settingsChangedId = this._settings.connect('changed', () => {
                this._updateDisplay();
            });
        }

        appendLog('='.repeat(80));
        appendLog('UkrMap Extension Started (Ajax API + UkraineAlarm v3 alert levels)');
        this._startPolling();
    }

    _loadRegionNamesFromCache() {
        const cache = loadRegionsCache();
        if (!cache || !Array.isArray(cache)) return;

        // Populate _regionNames from cache
        for (let state of cache) {
            if (state.regionId && state.regionName) {
                this._regionNames[String(state.regionId)] = state.regionName;
            }
            // Also add child regions - API uses regionChildIds
            let childRegions = state.regionChildIds || state.childRegions || [];
            for (let child of childRegions) {
                if (child.regionId && child.regionName) {
                    this._regionNames[String(child.regionId)] = child.regionName;
                }
            }
        }
        appendLog(`Loaded ${Object.keys(this._regionNames).length} region names from cache`);
    }

    _fetchRegionsCache() {
        if (this._fetchingRegions) return;

        let token = '';
        try {
            if (this._settings) token = this._settings.get_string('api-token') || '';
        } catch (e) {}

        if (!token || !this._session) {
            appendLog('Cannot fetch regions: no token or session (using region IDs as fallback)');
            return;
        }

        this._fetchingRegions = true;
        appendLog(`Fetching regions from ${REGIONS_API_URL}`);

        let message = Soup.Message.new('GET', REGIONS_API_URL);
        message.request_headers.append('Authorization', token);
        message.request_headers.append('accept', 'application/json');

        if (typeof this._session.send_and_read_async === 'function') {
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null, (_sess, res) => {
                try {
                    let outBytes = this._session.send_and_read_finish(res);
                    let bodyStr = bytesToString(outBytes);
                    this._processRegionsResponse(bodyStr);
                } catch (e) {
                    appendLog(`ERROR fetching regions: ${e}`);
                }
                this._fetchingRegions = false;
            });
        } else if (typeof this._session.queue_message === 'function') {
            this._session.queue_message(message, (_session, msg) => {
                try {
                    let bodyStr = bytesToString(msg.response_body.data);
                    this._processRegionsResponse(bodyStr);
                } catch (e) {
                    appendLog(`ERROR fetching regions: ${e}`);
                }
                this._fetchingRegions = false;
            });
        }
    }

    _processRegionsResponse(bodyStr) {
        try {
            let response = JSON.parse(bodyStr);

            // API returns {"states": [...]} structure
            let regions = response.states || response;
            if (!Array.isArray(regions)) {
                appendLog('ERROR: regions response is not an array');
                return;
            }

            // Filter to only State type regions with their children
            let stateRegions = regions.filter(r => r.regionType === 'State');

            // Save to cache
            saveRegionsCache(stateRegions);

            // Populate region names
            for (let state of stateRegions) {
                if (state.regionId && state.regionName) {
                    this._regionNames[String(state.regionId)] = state.regionName;
                }
                // API uses regionChildIds, not childRegions
                let childRegions = state.regionChildIds || state.childRegions || [];
                for (let child of childRegions) {
                    if (child.regionId && child.regionName) {
                        this._regionNames[String(child.regionId)] = child.regionName;
                    }
                }
            }

            appendLog(`Processed ${stateRegions.length} state regions`);

            // Trigger update to show proper names
            this._updateDisplay();
        } catch (e) {
            appendLog(`ERROR processing regions response: ${e}`);
        }
    }

    // Fetch bundled regions.json from GitHub (no authentication required)
    _loadBundledRegions() {
        // Fetch regions from public GitHub repository
        if (!this._session) {
            appendLog('Cannot fetch bundled regions: no session');
            return false;
        }

        appendLog(`Fetching bundled regions from ${REMOTE_REGIONS_URL}`);

        try {
            let message = Soup.Message.new('GET', REMOTE_REGIONS_URL);
            message.request_headers.append('accept', 'application/json');

            if (typeof this._session.send_and_read_async === 'function') {
                this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null, (_sess, res) => {
                    try {
                        let outBytes = this._session.send_and_read_finish(res);
                        let bodyStr = bytesToString(outBytes);
                        this._processBundledRegions(bodyStr);
                    } catch (e) {
                        appendLog(`ERROR fetching bundled regions: ${e}`);
                    }
                });
            } else if (typeof this._session.queue_message === 'function') {
                this._session.queue_message(message, (_session, msg) => {
                    try {
                        let bodyStr = bytesToString(msg.response_body.data);
                        this._processBundledRegions(bodyStr);
                    } catch (e) {
                        appendLog(`ERROR fetching bundled regions: ${e}`);
                    }
                });
            }

            // Return false so other fetch methods can also run if needed
            return false;
        } catch (e) {
            appendLog(`ERROR: bundled regions request failed: ${e}`);
            return false;
        }
    }

    _processBundledRegions(bodyStr) {
        try {
            let parsed = JSON.parse(bodyStr);

            // Support multiple formats:
            // - { states: [...] } (API-like)
            // - [ {...}, ... ] (array of state objects)
            // - { id: name, ... } (simple map)
            let stateRegions = null;
            if (parsed && Array.isArray(parsed.states)) {
                stateRegions = parsed.states;
            } else if (Array.isArray(parsed)) {
                stateRegions = parsed;
            } else if (parsed && typeof parsed === 'object') {
                stateRegions = Object.entries(parsed).map(([id, name]) => ({ regionId: id, regionName: name, regionType: 'State' }));
            } else {
                appendLog('Bundled regions: unknown format');
                return;
            }

            // Save to cache and populate names (including child regions)
            saveRegionsCache(stateRegions);
            this._regionNames = {};
            for (let state of stateRegions) {
                if (state.regionId && state.regionName) this._regionNames[String(state.regionId)] = state.regionName;
                let childRegions = state.regionChildIds || state.childRegions || [];
                for (let child of childRegions) {
                    if (child.regionId && child.regionName) this._regionNames[String(child.regionId)] = child.regionName;
                    let grandchildren = child.regionChildIds || child.childRegions || [];
                    for (let g of grandchildren) {
                        if (g.regionId && g.regionName) this._regionNames[String(g.regionId)] = g.regionName;
                    }
                }
            }

            appendLog(`Loaded ${Object.keys(this._regionNames).length} region names from GitHub`);
            this._updateDisplay();
        } catch (e) {
            appendLog(`ERROR processing bundled regions: ${e}`);
        }
    }

    _loadSettings() {
        try {
            // Use the extension object's getSettings() method for GNOME 45+
            if (this._extensionObject && typeof this._extensionObject.getSettings === 'function') {
                return this._extensionObject.getSettings();
            }

            // Fallback: load schema from extension directory
            const schemaDir = this._extensionObject.dir.get_child('schemas');
            if (schemaDir && GLib.file_test(schemaDir.get_path(), GLib.FileTest.IS_DIR)) {
                const schemaSource = Gio.SettingsSchemaSource.new_from_directory(
                    schemaDir.get_path(),
                    Gio.SettingsSchemaSource.get_default(),
                    false
                );
                const schema = schemaSource.lookup('org.gnome.shell.extensions.ukrainealert', true);
                if (schema) {
                    return new Gio.Settings({ settings_schema: schema });
                }
            }

            // Fallback to system-installed schema
            const defaultSource = Gio.SettingsSchemaSource.get_default();
            if (defaultSource && defaultSource.lookup('org.gnome.shell.extensions.ukrainealert', true)) {
                return new Gio.Settings({ schema_id: 'org.gnome.shell.extensions.ukrainealert' });
            }
        } catch (e) {
            appendLog(`WARNING: Settings not available: ${e}`);
        }
        return null;
    }

    _openSettings() {
        try {
            // Use the extension object's openPreferences() for GNOME 45+
            if (this._extensionObject && typeof this._extensionObject.openPreferences === 'function') {
                this._extensionObject.openPreferences();
                return;
            }
            // Fallback to gnome-extensions command
            Gio.Subprocess.new(
                ['gnome-extensions', 'prefs', this._extensionObject.metadata.uuid || 'ukrainealert@local'],
                Gio.SubprocessFlags.NONE
            );
        } catch (e) {
            appendLog(`ERROR: Failed to open settings: ${e}`);
        }
    }

    _getBool(key, fallback) {
        try {
            if (this._settings) return this._settings.get_boolean(key);
        } catch (e) {}
        return fallback;
    }

    _getZoneIds() {
        let zoneIdsStr = DEFAULT_ZONE_IDS;
        try {
            if (this._settings) {
                zoneIdsStr = this._settings.get_string('zone-ids') || DEFAULT_ZONE_IDS;
            }
        } catch (e) {}
        return zoneIdsStr.split(',').map(s => s.trim()).filter(s => s);
    }

    _getRegionName(zoneId) {
        let name = this._regionNames[zoneId] || zoneId;
        // Strip common Ukrainian region suffixes to save space
        name = name.replace(/\s*область$/i, '');  // Remove "область" (oblast)
        name = name.replace(/\s*обл\.?$/i, '');   // Remove "обл." abbreviation
        name = name.replace(/^м\.\s*/i, '');      // Remove "м." (city) prefix
        return name.trim();
    }

    _cacheRegionName(zoneId, name) {
        if (name) this._regionNames[zoneId] = name;
    }

    _startPolling() {
        this._update();
        this._timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            POLLING_INTERVAL_SECONDS,
            () => {
                this._update();
                return true;
            }
        );

        // Update tooltip every minute to refresh alert durations
        this._tooltipUpdateId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            60,
            () => {
                this._updateTooltip();
                return true;
            }
        );
    }

    _update() {
        if (!this._session) {
            appendLog('ERROR: No HTTP session available');
            this._box.destroy_all_children();
            const errorLabel = new St.Label({
                text: 'HTTP Error',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._box.add_child(errorLabel);
            return;
        }

        const zoneIds = this._getZoneIds();
        if (zoneIds.length === 0) {
            this._box.destroy_all_children();
            const errorLabel = new St.Label({
                text: 'No zones configured',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._box.add_child(errorLabel);
            return;
        }

        // Build URL with comma-separated zone IDs
        const url = `${STATUS_API_URL}?regions=${zoneIds.join(',')}`;
        appendLog(`Fetching: ${url}`);

        try {
            let message = Soup.Message.new('GET', url);
            message.request_headers.append('accept', 'application/json');
            message.request_headers.append('User-Agent', 'UkrMap-GNOME/1.0');

            // Try different Soup API versions
            if (typeof this._session.send_and_read_async === 'function') {
                // libsoup 3.x
                this._session.send_and_read_async(
                    message,
                    GLib.PRIORITY_DEFAULT,
                    null,
                    (_sess, res) => {
                        try {
                            let outBytes = this._session.send_and_read_finish(res);
                            let bodyStr = bytesToString(outBytes);
                            this._handleResponse(message.status_code, bodyStr);
                        } catch (e) {
                            appendLog(`ERROR: send_and_read_async failed: ${e}`);
                            this._showError();
                        }
                    }
                );
            } else if (typeof this._session.queue_message === 'function') {
                // libsoup 2.x
                this._session.queue_message(message, (_session, msg) => {
                    try {
                        if (msg.status_code >= 400) {
                            throw new Error(`HTTP ${msg.status_code}`);
                        }
                        let bodyStr = bytesToString(msg.response_body.data);
                        this._handleResponse(msg.status_code, bodyStr);
                    } catch (e) {
                        appendLog(`ERROR: queue_message failed: ${e}`);
                        this._showError();
                    }
                });
            } else {
                appendLog('ERROR: No compatible Soup API found');
                this._showError();
            }
        } catch (e) {
            appendLog(`ERROR: Request failed: ${e}`);
            this._showError();
        }
    }

    _handleResponse(statusCode, bodyStr) {
        try {
            appendLog(`HTTP ${statusCode} - Response: ${bodyStr.substring(0, 200)}`);

            if (!bodyStr) {
                throw new Error('Empty response');
            }

            const response = JSON.parse(bodyStr);

            // Response format: {"alarms": [{alarmType: "AIR", regionId: 31, ...}, ...]}
            const alarms = response.alarms || [];

            // Build map of active alarms by region
            const newAlerts = {};
            for (let alarm of alarms) {
                const regionId = String(alarm.regionId);
                if (!newAlerts[regionId]) {
                    newAlerts[regionId] = [];
                }
                newAlerts[regionId].push(alarm);
            }

            // Detect new alerts for notifications
            this._detectNewAlerts(newAlerts);

            // Update state
            this._lastAlerts = newAlerts;

            // Update display
            this._updateDisplay();

        } catch (e) {
            appendLog(`ERROR: Response parsing failed: ${e}`);
            this._showError();
        }
    }

    _detectNewAlerts(newAlerts) {
        const zoneIds = this._getZoneIds();

        for (let zoneId of zoneIds) {
            const oldAlarms = this._lastAlerts[zoneId] || [];
            const newAlarms = newAlerts[zoneId] || [];
            const hadAlert = oldAlarms.length > 0;
            const hasAlert = newAlarms.length > 0;
            const oldLevel = getRegionLevel(oldAlarms);
            const newLevel = getRegionLevel(newAlarms);

            // New alert started
            if (!hadAlert && hasAlert) {
                const regionName = this._getRegionName(zoneId);
                const levelInfo = newLevel ? ALERT_LEVELS[newLevel] : null;
                const emoji = levelInfo ? levelInfo.emoji : getTypeInfo(newAlarms[0].alarmType).emoji;
                const message = `${emoji} ${regionName}: ${newAlarms.map(describeAlarm).join(', ')}`;

                appendLog(`NEW ALERT: ${message}`);

                try {
                    Main.notify(levelInfo ? `Ukraine Alert (${levelInfo.label})` : 'Ukraine Alert', message);
                } catch (e) {
                    appendLog(`ERROR: Notification failed: ${e}`);
                }

                // Fetch detailed alert info if token is available
                this._fetchAlertDetails(zoneId);
            }

            // Alert continues but its level changed (e.g. Yellow -> Red escalation)
            if (hadAlert && hasAlert && oldLevel !== newLevel) {
                const regionName = this._getRegionName(zoneId);
                const from = oldLevel ? ALERT_LEVELS[oldLevel].label : 'none';
                const to = newLevel ? ALERT_LEVELS[newLevel].label : 'none';
                const emoji = newLevel ? ALERT_LEVELS[newLevel].emoji : '⚠️';
                const message = `${emoji} ${regionName}: level ${from} → ${to}`;

                appendLog(`ALERT LEVEL CHANGED: ${message}`);

                if (this._getBool('notify-level-changes', true)) {
                    try {
                        Main.notify('Ukraine Alert', message);
                    } catch (e) {
                        appendLog(`ERROR: Notification failed: ${e}`);
                    }
                }

                // Refresh details so the reason for the new level is shown
                this._fetchAlertDetails(zoneId);
            }

            // Alert ended
            if (hadAlert && !hasAlert) {
                const regionName = this._getRegionName(zoneId);
                appendLog(`ALERT ENDED: ${regionName}`);

                try {
                    Main.notify('Alert Ended', regionName);
                } catch (e) {}

                // Clear alert details
                delete this._alertDetails[zoneId];
            }
        }

        // Update tooltip after processing alerts
        this._updateTooltip();
    }

    _fetchAlertDetails(regionId) {
        // Only fetch if token is configured
        let token = '';
        try {
            if (this._settings) token = this._settings.get_string('api-token') || '';
        } catch (e) {}

        if (!token || !this._session) {
            appendLog('Cannot fetch alert details: no token or session');
            return;
        }

        const url = `${ALERTS_API_URL}/${regionId}`;
        appendLog(`Fetching alert details: ${url}`);

        try {
            let message = Soup.Message.new('GET', url);
            message.request_headers.append('Authorization', token);
            message.request_headers.append('accept', 'application/json');

            if (typeof this._session.send_and_read_async === 'function') {
                this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null, (_sess, res) => {
                    try {
                        let outBytes = this._session.send_and_read_finish(res);
                        let bodyStr = bytesToString(outBytes);
                        this._processAlertDetails(regionId, bodyStr);
                    } catch (e) {
                        appendLog(`ERROR fetching alert details: ${e}`);
                    }
                });
            } else if (typeof this._session.queue_message === 'function') {
                this._session.queue_message(message, (_session, msg) => {
                    try {
                        let bodyStr = bytesToString(msg.response_body.data);
                        this._processAlertDetails(regionId, bodyStr);
                    } catch (e) {
                        appendLog(`ERROR fetching alert details: ${e}`);
                    }
                });
            }
        } catch (e) {
            appendLog(`ERROR: Alert details request failed: ${e}`);
        }
    }

    _processAlertDetails(regionId, bodyStr) {
        try {
            const response = JSON.parse(bodyStr);
            appendLog(`Alert details received for region ${regionId}`);

            // Response is an array with one element per region (AlertRegionModel)
            if (Array.isArray(response) && response.length > 0) {
                const regionData = response[0];
                if (regionData.activeAlerts && regionData.activeAlerts.length > 0) {
                    const alert = regionData.activeAlerts[0];

                    // API v3: each alert carries activeAlertLevels[{alertLevel: Red|Yellow, reason, createdAt}]
                    // Keep the highest level and its reason
                    let level = null;
                    let reason = '';
                    let levelSince = null;
                    for (let lvl of alert.activeAlertLevels || []) {
                        const norm = normalizeLevel(lvl.alertLevel);
                        if (!norm) continue;
                        if (!level || ALERT_LEVELS[norm].rank > ALERT_LEVELS[level].rank) {
                            level = norm;
                            reason = lvl.reason || '';
                            levelSince = lvl.createdAt || null;
                        }
                    }

                    this._alertDetails[regionId] = {
                        lastUpdate: alert.lastUpdate,
                        type: alert.type,
                        level,
                        reason,
                        levelSince,
                        regionName: regionData.regionName,
                    };
                    appendLog(`Cached alert details: ${alert.type} since ${alert.lastUpdate}` +
                        (level ? ` level=${level} reason="${reason}"` : ''));
                    this._updateTooltip();
                }
            }
        } catch (e) {
            appendLog(`ERROR processing alert details: ${e}`);
        }
    }

    _updateTooltip() {
        const zoneIds = this._getZoneIds();

        // Clear existing status items
        this._statusSection.removeAll();

        for (let zoneId of zoneIds) {
            const alerts = this._lastAlerts[zoneId] || [];
            const regionName = this._getRegionName(zoneId);
            let statusText = '';
            let statusIcon = '';
            let reasonText = '';

            if (alerts.length > 0) {
                // Active alert: region-wide level, then every alarm type
                const level = getRegionLevel(alerts);
                const alertDetail = this._alertDetails[zoneId];
                statusIcon = level ? ALERT_LEVELS[level].emoji : getTypeInfo(alerts[0].alarmType).emoji;
                statusText = `${regionName}: ${alerts.map(describeAlarm).join(', ')}`;
                if (alertDetail && alertDetail.lastUpdate) {
                    statusText += ` (${this._calculateAlertDuration(alertDetail.lastUpdate)})`;
                }

                // Reason for the current level (from UkraineAlarm API, needs token)
                if (alertDetail && alertDetail.reason) {
                    reasonText = alertDetail.reason;
                }
            } else {
                statusText = `${regionName}: No alert`;
                statusIcon = STATUS_EMOJI['ok'];
            }

            // Create menu item for this region's status
            const statusItem = new PopupMenu.PopupMenuItem(statusIcon + ' ' + statusText, {
                reactive: false,
                can_focus: false,
            });
            this._statusSection.addMenuItem(statusItem);

            if (reasonText) {
                const reasonItem = new PopupMenu.PopupMenuItem(`    ↳ ${reasonText}`, {
                    reactive: false,
                    can_focus: false,
                });
                this._statusSection.addMenuItem(reasonItem);
            }
        }
    }

    _calculateAlertDuration(lastUpdateStr) {
        try {
            // Parse the ISO timestamp
            const lastUpdate = GLib.DateTime.new_from_iso8601(lastUpdateStr, null);
            if (!lastUpdate) return 'unknown';

            const now = GLib.DateTime.new_now_utc();
            const diff = now.difference(lastUpdate); // Returns microseconds

            // Convert to minutes
            const minutes = Math.floor(diff / 1000000 / 60);
            const hours = Math.floor(minutes / 60);
            const days = Math.floor(hours / 24);

            if (days > 0) {
                return `${days}d ${hours % 24}h`;
            } else if (hours > 0) {
                return `${hours}h ${minutes % 60}m`;
            } else {
                return `${minutes}m`;
            }
        } catch (e) {
            appendLog(`ERROR calculating duration: ${e}`);
            return 'unknown';
        }
    }

    _updateDisplay() {
        // Clear existing labels
        this._box.destroy_all_children();

        const zoneIds = this._getZoneIds();

        for (let i = 0; i < zoneIds.length; i++) {
            const zoneId = zoneIds[i];
            const regionName = this._getRegionName(zoneId);
            const alerts = this._lastAlerts[zoneId] || [];

            // Add separator if not first region
            if (i > 0) {
                const separator = new St.Label({
                    text: ' | ',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                this._box.add_child(separator);
            }

            // Create label for this region
            const label = new St.Label({
                y_align: Clutter.ActorAlign.CENTER,
            });

            if (alerts.length > 0) {
                // Active alert - color and icon follow the alert level
                // (Red/Yellow); alarms without a level fall back to the type icon in red
                const level = getRegionLevel(alerts);
                const levelInfo = level ? ALERT_LEVELS[level] : null;
                const emoji = levelInfo ? levelInfo.emoji : getTypeInfo(alerts[0].alarmType).emoji;
                const color = levelInfo ? levelInfo.color : ALERT_LEVELS['RED'].color;
                label.set_text(`${regionName} ${emoji}`);
                label.set_style(`color: ${color}; font-weight: bold;`);
            } else {
                // No alert - normal color
                label.set_text(`${regionName} ${STATUS_EMOJI['ok']}`);
                label.set_style('');
            }

            this._box.add_child(label);
        }

        // Update tooltip to reflect current state
        this._updateTooltip();
    }

    _showError() {
        // Clear existing labels
        this._box.destroy_all_children();

        const zoneIds = this._getZoneIds();

        for (let i = 0; i < zoneIds.length; i++) {
            // Add separator if not first region
            if (i > 0) {
                const separator = new St.Label({
                    text: ' | ',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                this._box.add_child(separator);
            }

            const label = new St.Label({
                text: `${this._getRegionName(zoneIds[i])} ${STATUS_EMOJI['unknown']}`,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._box.add_child(label);
        }
    }

    destroy() {
        if (this._timeoutId) {
            GLib.Source.remove(this._timeoutId);
            this._timeoutId = 0;
        }
        if (this._tooltipUpdateId) {
            GLib.Source.remove(this._tooltipUpdateId);
            this._tooltipUpdateId = 0;
        }
        if (this._settingsChangedId && this._settings) {
            try {
                this._settings.disconnect(this._settingsChangedId);
            } catch (e) {}
        }
        appendLog('UkrMap Extension Stopped');

        // Clear global settings reference
        _globalSettings = null;

        super.destroy();
    }
});

// Modern GNOME Shell 45+ extension class
export default class UkrMapExtension extends Extension {
    constructor(metadata) {
        super(metadata);
        this._indicator = null;
    }

    enable() {
        if (this._indicator) return;
        this._indicator = new UkrMapIndicator(this);
        Main.panel.addToStatusArea('ukrmap-optimized', this._indicator);
    }

    disable() {
        if (!this._indicator) return;
        this._indicator.destroy();
        this._indicator = null;
    }
}
