# StandWithUkraine

[![SWUbanner](https://raw.githubusercontent.com/vshymanskyy/StandWithUkraine/main/banner-direct.svg)](https://github.com/vshymanskyy/StandWithUkraine/blob/main/docs/README.md)
![License](https://img.shields.io/badge/License-MIT-yellow)
[![StandWithUkraine](https://raw.githubusercontent.com/vshymanskyy/StandWithUkraine/main/badges/StandWithUkraine.svg)](https://github.com/vshymanskyy/StandWithUkraine/blob/main/docs/README.md)
# UkrMap GNOME Extension

Shows alert status for selected Ukrainian regions in the GNOME top panel.

Installation (unpacked):
1. Copy the extension folder to ~/.local/share/gnome-shell/extensions/ukrainealert@local
2. Compile schemas: sudo glib-compile-schemas ~/.local/share/gnome-shell/extensions/ukrainealert@local/schemas
3. Restart GNOME Shell (Alt+F2, enter 'r') or log out and log in.
4. Enable the extension: gnome-extensions enable ukrainealert@local

Settings and usage:
- Use the extension Settings (gnome-extensions prefs ukrainealert@local) to enter an API token and pick regions.
- The extension writes a log to /dev/shm/ukrmap.log.

Contributing:
- Please open issues and PRs on the project repository.

License: MIT
