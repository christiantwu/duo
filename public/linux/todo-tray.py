#!/usr/bin/env python3
"""Duo in the status bar of a Linux desktop.

A small icon that shows the task you are timing (with how long it has run) or your next task.
Its menu can stop the timer, mark a task done, start a timer on another task, and add a task.
It follows the list live, so a change made on your phone shows here within a second or two.

    python3 todo-tray.py              run it
    python3 todo-tray.py --install    copy it into your home folder and start it with the desktop
    python3 todo-tray.py --uninstall  remove it again
    python3 todo-tray.py --status     print what the icon would show, without any window
    python3 todo-tray.py --check      say what this desktop is missing, if anything

It talks to the todo list over the network and needs a connection: with the list out of reach it
says so, keeps showing what it last knew, and changes nothing.

One file, no libraries beyond what a GNOME or KDE desktop already has: Python 3, GTK 3 and the
"AppIndicator" tray library. Everything above the line marked "the desktop part" is plain Python
with no window code in it, so it can be tested on a machine with no desktop.
"""

import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

VERSION = '1.0'
# Where the list is, when nothing else says. The install page fills this in with the address
# you downloaded the file from, so the copy people actually run already points at their own list.
DEFAULT_URL = 'http://127.0.0.1:8790'
APP_ID = 'todo-tray'
URGENCIES = ('now', 'soon', 'later', 'someday')
MENU_TASKS = 8  # how many tasks the menu lists before pointing at the app for the rest
HOME = os.path.expanduser('~')
CONFIG_FILE = os.path.join(os.environ.get('XDG_CONFIG_HOME') or os.path.join(HOME, '.config'), APP_ID, 'config.json')
INSTALL_DIR = os.path.join(os.environ.get('XDG_DATA_HOME') or os.path.join(HOME, '.local', 'share'), APP_ID)
AUTOSTART_FILE = os.path.join(os.environ.get('XDG_CONFIG_HOME') or os.path.join(HOME, '.config'), 'autostart', APP_ID + '.desktop')
LAUNCHER_FILE = os.path.join(os.environ.get('XDG_DATA_HOME') or os.path.join(HOME, '.local', 'share'), 'applications', APP_ID + '.desktop')


# ---- settings ----

def read_config(path=CONFIG_FILE):
    """Optional settings: {"url": "...", "panel": "light"}. A missing or damaged file means defaults."""
    try:
        with open(path, encoding='utf-8') as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def list_url(config=None, environ=os.environ):
    """Where the list is: TODO_URL if set, else the settings file, else the address it was built for."""
    config = read_config() if config is None else config
    return str(environ.get('TODO_URL') or config.get('url') or DEFAULT_URL).rstrip('/')


# ---- talking to the list ----

class Unreachable(Exception):
    """The list could not be reached at all. Nothing was changed."""


class Refused(Exception):
    """The list was reached and said no. The message is the list's own reason."""


class Client:
    def __init__(self, url, timeout=8):
        self.url = url.rstrip('/')
        self.timeout = timeout

    def _call(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode('utf-8')
        request = urllib.request.Request(self.url + path, data=data, method=method)
        request.add_header('Accept', 'application/json')
        if data is not None:
            request.add_header('Content-Type', 'application/json')
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read().decode('utf-8') or '{}')
        except urllib.error.HTTPError as error:
            try:
                reason = json.loads(error.read().decode('utf-8')).get('error')
            except (ValueError, OSError):
                reason = None
            raise Refused(reason or 'The list answered %d.' % error.code) from None
        except (OSError, ValueError) as error:  # no route, timeout, bad certificate, not JSON
            raise Unreachable(str(error)) from None

    def widget(self):
        """The running timer, the next task, the counts, the Now and Soon list, the category names."""
        return self._call('GET', '/api/widget')

    def start(self, task_id):
        return self._call('POST', '/api/timer/start', {'task_id': task_id})

    def stop(self):
        return self._call('POST', '/api/timer/stop', {})

    def done(self, task_id):
        return self._call('PATCH', '/api/tasks/%d' % int(task_id), {'status': 'done'})

    def add(self, task):
        return self._call('POST', '/api/tasks', task)

    def changes(self, idle_timeout=70):
        """Wait on the list's live stream and yield once for every change anyone makes.

        The list sends a heartbeat every 25 seconds, so a silence much longer than that means the
        connection has died (a laptop that slept, the VPN switched off): raise Unreachable.
        """
        request = urllib.request.Request(self.url + '/api/events', headers={'Accept': 'text/event-stream'})
        try:
            with urllib.request.urlopen(request, timeout=idle_timeout) as stream:
                yield 'connected'
                for raw in stream:
                    if raw.decode('utf-8', 'replace').strip() == 'event: changed':
                        yield 'changed'
        except (OSError, ValueError) as error:
            raise Unreachable(str(error)) from None
        raise Unreachable('the live connection closed')


# ---- what was typed into "Add a task" ----

def parse_quick_add(text, categories):
    """The app's own shortcuts: "#work" picks a category, "!soon" an urgency, the rest is the title."""
    task, words = {}, []
    for word in text.split():
        tag = word[1:].lower()
        if word[0] == '#' and tag:
            exact = [name for name in categories if name.lower() == tag]
            starts = [name for name in categories if name.lower().startswith(tag)]
            if exact or starts:
                task['category'] = (exact or starts)[0]
                continue
        if word[0] == '!' and tag in URGENCIES:
            task['urgency'] = tag
            continue
        words.append(word)
    task['title'] = ' '.join(words)
    return task


def destination(task):
    """Where a new task ends up, in a few words. It needs both a category and an urgency to leave the Inbox."""
    category, urgency = task.get('category'), task.get('urgency')
    if category and urgency:
        return '%s · %s' % (urgency.capitalize(), category)
    if category:
        return 'the Inbox, under %s' % category
    if urgency:
        return 'the Inbox, marked %s' % urgency.capitalize()
    return 'the Inbox'


# ---- what the icon and its menu show ----

def duration(seconds):
    """12m, 1h 05m. Minutes are enough for a status bar; seconds would only flicker."""
    minutes = max(0, int(seconds)) // 60
    return '%dm' % minutes if minutes < 60 else '%dh %02dm' % (minutes // 60, minutes % 60)


def clock_time(moment):
    """2:05 PM, in this computer's own time zone."""
    return time.strftime('%I:%M %p', time.localtime(moment)).lstrip('0')


def shorten(text, limit=52):
    text = ' '.join(str(text).split())
    return text if len(text) <= limit else text[:limit - 1].rstrip() + '…'


def item(label, action=None, children=None):
    """One menu line. No action and no children means it is only there to be read."""
    return {'label': label, 'action': action, 'children': children}


SEPARATOR = {'separator': True}


class View:
    """Everything shown, worked out from the list's last answer. No window code."""

    def __init__(self, answer=None, fetched_at=0.0, problem=None):
        self.answer = answer          # what GET /api/widget last returned, or None before the first answer
        self.fetched_at = fetched_at  # when it returned (seconds since 1970)
        self.problem = problem        # why the latest attempt failed, or None if it worked

    def failed(self, problem):
        """The same picture, marked as out of date."""
        return View(self.answer, self.fetched_at, problem)

    @property
    def timer(self):
        return (self.answer or {}).get('timer')

    @property
    def next(self):
        return (self.answer or {}).get('next')

    @property
    def categories(self):
        return (self.answer or {}).get('categories') or []

    def elapsed(self, now):
        """How long the timer has run: what the list said, plus the time since it said so."""
        return self.timer['seconds'] + max(0, now - self.fetched_at) if self.timer else 0

    def icon(self):
        if self.answer is None or self.problem:
            return 'todo-tray-offline'
        return 'todo-tray-running' if self.timer else 'todo-tray'

    def label(self, now):
        """The few characters beside the icon: how long the timer has run, or nothing."""
        return duration(self.elapsed(now)) if self.timer else ''

    def title(self, now):
        """One line for desktops that show a tooltip instead of a label."""
        if self.timer:
            return 'Duo: %s · %s' % (shorten(self.timer['title'], 40), duration(self.elapsed(now)))
        if self.next:
            return 'Duo: next is %s' % shorten(self.next['title'], 40)
        return 'Duo'

    def status_line(self):
        if self.answer is None:
            return "Can't reach your list. Check your connection." if self.problem else 'Loading your list…'
        if self.problem:
            return 'Not updated since %s. Check your connection.' % clock_time(self.fetched_at)
        return 'Up to date at %s' % clock_time(self.fetched_at)

    def menu(self):
        lines = []
        answer = self.answer
        if answer is not None:
            counts = answer.get('counts') or {}
            timer, upcoming = self.timer, self.next
            if timer:
                lines.append(item('Working on: ' + shorten(timer['title']), ('open', timer.get('ref', ''))))
                lines.append(item('Timing since ' + clock_time(self.fetched_at - timer['seconds'])))
                lines.append(item('Stop timer', ('stop',)))
                lines.append(item('Stop and mark done', ('done', timer['task_id'])))
            elif upcoming:
                lines.append(item('Up next: ' + shorten(upcoming['title']), ('open', upcoming.get('ref', ''))))
                lines.append(item('Start timer', ('start', upcoming['task_id'])))
                lines.append(item('Mark done', ('done', upcoming['task_id'])))
            else:
                lines.append(item('Nothing in Now or Soon'))
            inbox = counts.get('inbox') or 0
            if inbox:
                lines.append(item('%d in the Inbox to sort' % inbox, ('open', '')))

            tasks = answer.get('list') or []
            timed = timer['task_id'] if timer else None
            if tasks:
                lines.append(SEPARATOR)
                group = None
                for task in tasks[:MENU_TASKS]:
                    if task.get('group') != group:
                        group = task.get('group')
                        lines.append(item('NOW' if group == 'now' else 'SOON'))
                    actions = []
                    if task['task_id'] == timed:
                        actions.append(item('Stop timer', ('stop',)))
                    elif task.get('startable', True):
                        actions.append(item('Start timer', ('start', task['task_id'])))
                    actions.append(item('Mark done', ('done', task['task_id'])))
                    actions.append(item('Open in Duo', ('open', task.get('ref', ''))))
                    detail = task.get('detail') or ''
                    label = shorten(task['title'], 44) + ('   ' + detail if detail else '')
                    lines.append(item(('● ' if task['task_id'] == timed else '') + label, children=actions))
                if len(tasks) > MENU_TASKS:
                    lines.append(item('…and %d more in Duo' % (len(tasks) - MENU_TASKS), ('open', '')))
        lines.append(SEPARATOR)
        lines.append(item('Add a task…', ('add',)))
        lines.append(item('Open Duo', ('open', '')))
        lines.append(SEPARATOR)
        lines.append(item(self.status_line()))
        lines.append(item('Refresh', ('refresh',)))
        lines.append(item('Quit', ('quit',)))
        return lines


def menu_text(lines, indent=''):
    """The menu as plain text, for --status and for tests."""
    out = []
    for line in lines:
        if line.get('separator'):
            out.append(indent + '---')
            continue
        mark = '' if line.get('action') or line.get('children') else '  (information)'
        out.append(indent + line['label'] + mark)
        if line.get('children'):
            out.extend(menu_text(line['children'], indent + '    ').splitlines())
    return '\n'.join(out)


def fetch(client, previous=None, now=time.time):
    """Ask the list and return the new picture; on failure, the old picture marked out of date."""
    try:
        return View(client.widget(), now(), None)
    except (Unreachable, Refused) as error:
        return (previous or View()).failed(str(error) or 'no answer')


def perform(client, action, text=None, categories=()):
    """Carry out a menu choice against the list. Returns a short sentence for the notification, or None.

    Raises Unreachable or Refused; in both cases nothing was changed.
    """
    kind = action[0]
    if kind == 'start':
        client.start(action[1])
    elif kind == 'stop':
        client.stop()
    elif kind == 'done':
        client.done(action[1])
    elif kind == 'add':
        task = parse_quick_add(text or '', list(categories))
        if not task['title']:
            raise Refused('Type the task first.')
        client.add(task)
        return 'Added to %s.' % destination(task)
    return None


def task_address(url, ref):
    return url + '/' + ('#' + ref if ref else '')


# ---- pictures for the status bar ----

def icon_svg(ring, tick, dashed=False):
    dash = ' stroke-dasharray="46 40"' if dashed else ''
    return ('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="86 86 340 340">'
            '<path d="M388.7,218.0A138,138 0 1 1 284.7,121.0" fill="none" stroke="%s" stroke-width="42" stroke-linecap="round"%s/>'
            '<path d="M194,262L242,310L368,152" fill="none" stroke="%s" stroke-width="46" stroke-linecap="round" stroke-linejoin="round"/>'
            '</svg>') % (ring, dash, tick)


def icon_set(panel='dark'):
    """The three pictures. `panel` is the colour of the bar they sit on: GNOME's is dark."""
    ink = '#2a251f' if panel == 'light' else '#f1e8da'
    faint = '#8a8378'
    accent = '#b4532a' if panel == 'light' else '#e58a5c'
    return {
        'todo-tray': icon_svg(ink, accent),
        'todo-tray-running': icon_svg(accent, ink),
        'todo-tray-offline': icon_svg(faint, faint, dashed=True),
        'todo': icon_svg('#2a251f', '#b4532a'),  # for the application menu, on a light tile
    }


def write_icons(folder, panel='dark'):
    os.makedirs(folder, exist_ok=True)
    for name, svg in icon_set(panel).items():
        with open(os.path.join(folder, name + '.svg'), 'w', encoding='utf-8') as handle:
            handle.write(svg)
    return folder


# ---- installing ----

def os_family(text=None):
    """debian, fedora, arch or '' from /etc/os-release, to suggest the right install command."""
    if text is None:
        try:
            with open('/etc/os-release', encoding='utf-8') as handle:
                text = handle.read()
        except OSError:
            text = ''
    fields = {}
    for line in text.splitlines():
        key, _, value = line.partition('=')
        fields[key.strip()] = value.strip().strip('"').lower()
    names = (fields.get('ID', '') + ' ' + fields.get('ID_LIKE', '')).split()
    for family, members in (('debian', ('debian', 'ubuntu')), ('fedora', ('fedora', 'rhel', 'centos')), ('arch', ('arch',))):
        if any(name in members for name in names):
            return family
    return ''


PACKAGES = {
    'debian': 'sudo apt install python3-gi gir1.2-gtk-3.0 gir1.2-ayatanaappindicator3-0.1',
    'fedora': 'sudo dnf install python3-gobject gtk3 libayatana-appindicator-gtk3',
    'arch': 'sudo pacman -S python-gobject gtk3 libayatana-appindicator',
}
GNOME_EXTENSION = {
    'debian': 'sudo apt install gnome-shell-extension-appindicator',
    'fedora': 'sudo dnf install gnome-shell-extension-appindicator',
    'arch': 'sudo pacman -S gnome-shell-extension-appindicator',
}


def load_desktop():
    """Import the window libraries. Returns (Gtk, GLib, AppIndicator) or raises ImportError."""
    try:
        import gi
        gi.require_version('Gtk', '3.0')
        from gi.repository import GLib, Gtk
        try:
            gi.require_version('AyatanaAppIndicator3', '0.1')
            from gi.repository import AyatanaAppIndicator3 as AppIndicator
        except (ValueError, ImportError):
            gi.require_version('AppIndicator3', '0.1')
            from gi.repository import AppIndicator3 as AppIndicator
    except ValueError as error:  # the library is not installed
        raise ImportError(str(error)) from None
    return Gtk, GLib, AppIndicator


PROBE = """import gi
gi.require_version('Gtk', '3.0')
from gi.repository import GLib, Gtk
try:
    gi.require_version('AyatanaAppIndicator3', '0.1')
    from gi.repository import AyatanaAppIndicator3
except (ValueError, ImportError):
    gi.require_version('AppIndicator3', '0.1')
    from gi.repository import AppIndicator3
"""


def probe(python):
    """Can this Python load the window and tray libraries? Returns (yes or no, what it said if no)."""
    try:
        tried = subprocess.run([python, '-c', PROBE], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as error:
        return False, str(error)
    if tried.returncode == 0:
        return True, ''
    said = [line for line in tried.stderr.strip().splitlines() if line.strip()]
    return False, said[-1].strip() if said else 'it stopped with code %d' % tried.returncode


def desktop_python(candidates=None, probe=probe):
    """The Python to run the icon with: (path, '') or (None, why not).

    The libraries come from the system's packages, so they belong to the system's Python. The
    `python3` a terminal finds first is often a different one (pyenv, conda, uv, Homebrew, a
    virtual environment) that cannot see them, so the system's is tried as well.
    """
    candidates = candidates or [sys.executable, '/usr/bin/python3']
    seen, reasons = set(), []
    for python in candidates:
        # Compared by path, not by what it links to: a virtual environment's python is a link to
        # the system's and still cannot see the system's libraries.
        path = os.path.abspath(python) if python else ''
        if not path or path in seen or not os.path.exists(path):
            continue
        seen.add(path)
        works, said = probe(python)
        if works:
            return python, ''
        reasons.append('%s said: %s' % (python, said))
    return None, '; '.join(reasons) or 'no Python was found'


def gnome_shows_tray_icons(environ=os.environ, run=subprocess.run):
    """On GNOME, tray icons need the AppIndicator extension. True, False, or None if it cannot be told."""
    if 'gnome' not in environ.get('XDG_CURRENT_DESKTOP', '').lower():
        return True  # KDE, Xfce, Cinnamon and the rest show tray icons themselves
    try:
        listed = run(['gnome-extensions', 'list', '--enabled'], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if listed.returncode != 0:
        return None
    return 'appindicator' in listed.stdout.lower()


def check_desktop(family=None, find=desktop_python, tray_check=gnome_shows_tray_icons):
    """What this computer still needs, as (what is missing, what to do) pairs. Empty when ready."""
    family = os_family() if family is None else family
    missing = []
    python, why = find()
    if python is None:
        fix = PACKAGES.get(family) or 'Install Python GObject, GTK 3 and "libayatana-appindicator" with your package manager.'
        # The exact words matter when the packages are installed and it still fails.
        missing.append(('The tray library for Python could not be loaded.', fix + '\n    (' + why + ')'))
    shown = tray_check()
    if shown is False:
        fix = GNOME_EXTENSION.get(family) or 'Install the GNOME extension "AppIndicator and KStatusNotifierItem Support".'
        missing.append(('GNOME does not show tray icons until its AppIndicator extension is on.',
                        fix + '\n    Then log out and back in, open the Extensions app, and switch on\n'
                        '    "AppIndicator and KStatusNotifierItem Support" (on Ubuntu: "Ubuntu AppIndicators").'))
    return missing


def desktop_entry(script, icon, autostart, python='python3'):
    lines = ['[Desktop Entry]', 'Type=Application', 'Name=Duo', 'Comment=Your todo list in the status bar',
             'Exec="%s" "%s"' % (python, script), 'Icon=%s' % icon, 'Terminal=false', 'Categories=Utility;']
    if autostart:
        # A short wait lets the status bar finish starting before the icon asks for a place in it.
        lines += ['X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-Delay=5']
    return '\n'.join(lines) + '\n'


def install(source=None, start=True, out=print):
    """Copy this file into the home folder, start it with the desktop, and start it now."""
    source = os.path.abspath(source or __file__)
    target = os.path.join(INSTALL_DIR, 'todo-tray.py')
    os.makedirs(INSTALL_DIR, exist_ok=True)
    if source != target:
        with open(source, 'rb') as original, open(target, 'wb') as copy:
            copy.write(original.read())
    icons = write_icons(os.path.join(INSTALL_DIR, 'icons'), read_config().get('panel', 'dark'))
    missing = check_desktop()
    # Started by the Python that can see the desktop libraries, which is not always the one running this.
    python = desktop_python()[0] or ('/usr/bin/python3' if os.path.exists('/usr/bin/python3') else 'python3')
    for path, autostart in ((AUTOSTART_FILE, True), (LAUNCHER_FILE, False)):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write(desktop_entry(target, os.path.join(icons, 'todo.svg'), autostart, python))
    out('Installed in %s' % INSTALL_DIR)
    out('It will start by itself each time you log in.')
    for problem, fix in missing:
        out('')
        out('Still needed: %s' % problem)
        out('    %s' % fix)
    if missing:
        out('')
        out('After that, run this to check again and start it:')
        out('    python3 %s --install' % target)
        return 1
    if start:
        subprocess.Popen([python, target], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
        out('Started. Look for the round tick icon in your status bar.')
    return 0


def uninstall(out=print):
    subprocess.run(['pkill', '-f', os.path.join(INSTALL_DIR, 'todo-tray.py')], check=False)
    for path in (AUTOSTART_FILE, LAUNCHER_FILE):
        if os.path.exists(path):
            os.remove(path)
    if os.path.isdir(INSTALL_DIR):
        for root, folders, files in os.walk(INSTALL_DIR, topdown=False):
            for name in files:
                os.remove(os.path.join(root, name))
            for name in folders:
                os.rmdir(os.path.join(root, name))
        os.rmdir(INSTALL_DIR)
    out('Removed. Your settings file, if you made one, is still at %s' % CONFIG_FILE)
    return 0


# ---- the desktop part: everything below needs a graphical session ----

def already_running():
    """Hold a lock for as long as this copy runs, so logging in and starting it by hand do not give two icons."""
    import fcntl
    folder = os.environ.get('XDG_RUNTIME_DIR') or '/tmp'
    handle = open(os.path.join(folder, '%s-%d.lock' % (APP_ID, os.getuid())), 'w')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return True
    already_running.handle = handle  # kept open on purpose
    return False


def notify(title, body=''):
    """A desktop notification. Best effort: with no notification service the status line still tells."""
    try:
        subprocess.Popen(['notify-send', '--app-name=Duo', '--icon=dialog-information', title, body],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        pass


class Tray:
    def __init__(self, Gtk, GLib, AppIndicator, url, config):
        self.Gtk, self.GLib = Gtk, GLib
        self.url = url
        self.client = Client(url)
        self.view = View()
        self.shown_menu = None
        self.busy = threading.Lock()
        icons = write_icons(os.path.join(os.environ.get('XDG_CACHE_HOME') or os.path.join(HOME, '.cache'), APP_ID, 'icons'),
                            config.get('panel', 'dark'))
        self.indicator = AppIndicator.Indicator.new(APP_ID, 'todo-tray-offline', AppIndicator.IndicatorCategory.APPLICATION_STATUS)
        self.indicator.set_icon_theme_path(icons)
        self.indicator.set_status(AppIndicator.IndicatorStatus.ACTIVE)
        self.draw()
        self.in_background(self.refresh)
        threading.Thread(target=self.follow, daemon=True).start()
        GLib.timeout_add_seconds(20, self.tick)          # move the minutes on
        GLib.timeout_add_seconds(300, self.safety_net)   # in case the live connection went quiet

    # -- drawing: only ever on the main thread --

    def draw(self):
        now = time.time()
        view = self.view
        self.indicator.set_icon_full(view.icon(), 'Duo')
        self.indicator.set_label(view.label(now), '0h 00m')
        self.indicator.set_title(view.title(now))
        lines = view.menu()
        if lines != self.shown_menu:  # rebuilding would close a menu you have open, so only when it changed
            self.shown_menu = lines
            self.indicator.set_menu(self.build(lines))

    def build(self, lines):
        Gtk = self.Gtk
        menu = Gtk.Menu()
        for line in lines:
            if line.get('separator'):
                entry = Gtk.SeparatorMenuItem()
            else:
                entry = Gtk.MenuItem.new_with_label(line['label'])
                if line.get('children'):
                    entry.set_submenu(self.build(line['children']))
                elif line.get('action'):
                    entry.connect('activate', self.chosen, line['action'])
                else:
                    entry.set_sensitive(False)
            menu.append(entry)
        menu.show_all()
        return menu

    def tick(self):
        self.draw()
        return True

    def safety_net(self):
        self.in_background(self.refresh)
        return True

    def show(self, view):
        self.view = view
        self.draw()
        return False

    # -- work: never on the main thread, so the desktop never waits on the network --

    def in_background(self, work, *args):
        threading.Thread(target=work, args=args, daemon=True).start()

    def refresh(self):
        view = fetch(self.client, self.view)
        self.GLib.idle_add(self.show, view)
        return view

    def follow(self):
        """Stay on the list's live stream; refresh at every change, and whenever the stream comes back."""
        wait = 3
        while True:
            try:
                for _ in self.client.changes():
                    wait = 3
                    self.refresh()
            except Unreachable:
                pass
            self.refresh()  # shows "not updated" if the list really is out of reach
            time.sleep(wait)
            wait = min(wait * 2, 60)

    def act(self, action, text=None):
        with self.busy:
            try:
                said = perform(self.client, action, text, self.view.categories)
                if said:
                    notify(said)
            except Unreachable:
                notify("Can't reach your list", 'Nothing was changed. Check your connection.')
            except Refused as error:
                notify('Not saved', str(error))
            self.refresh()

    # -- menu choices --

    def chosen(self, _entry, action):
        kind = action[0]
        if kind == 'quit':
            self.Gtk.main_quit()
        elif kind == 'open':
            import webbrowser
            webbrowser.open(task_address(self.url, action[1]))
        elif kind == 'refresh':
            self.in_background(self.refresh)
        elif kind == 'add':
            self.ask_for_task()
        else:
            self.in_background(self.act, action)

    def ask_for_task(self):
        Gtk = self.Gtk
        dialog = Gtk.Dialog(title='Add a task')
        dialog.add_button('Cancel', Gtk.ResponseType.CANCEL)
        dialog.add_button('Add', Gtk.ResponseType.OK)
        dialog.set_default_response(Gtk.ResponseType.OK)
        dialog.set_default_size(460, -1)
        dialog.set_keep_above(True)
        box = dialog.get_content_area()
        box.set_spacing(8)
        for side in ('top', 'bottom', 'start', 'end'):
            getattr(box, 'set_margin_' + side)(14)
        entry = Gtk.Entry()
        entry.set_placeholder_text('What needs doing?')
        entry.set_activates_default(True)
        hint = Gtk.Label(xalign=0)
        hint.set_line_wrap(True)
        categories = self.view.categories

        def where(*_):
            task = parse_quick_add(entry.get_text(), categories)
            if task.get('category') or task.get('urgency'):
                hint.set_text('Goes to %s.' % destination(task))
            elif categories:
                hint.set_text('Goes to your Inbox. To file it now, add a category and an urgency, like #%s !soon' % categories[0].lower().split()[0])
            else:
                hint.set_text('Goes to your Inbox, to sort later.')

        entry.connect('changed', where)
        where()
        box.add(entry)
        box.add(hint)
        dialog.show_all()
        dialog.present()
        answer = dialog.run()
        text = entry.get_text()
        dialog.destroy()
        if answer == Gtk.ResponseType.OK and text.strip():
            self.in_background(self.act, ('add',), text)


def run():
    try:
        Gtk, GLib, AppIndicator = load_desktop()
    except ImportError:
        python = desktop_python()[0]
        if python and os.path.abspath(python) != os.path.abspath(sys.executable):
            os.execv(python, [python] + sys.argv)  # this Python cannot see the desktop libraries; that one can
        print('This desktop is missing what the tray icon needs:', file=sys.stderr)
        for problem, fix in check_desktop():
            print('  %s\n    %s' % (problem, fix), file=sys.stderr)
        return 1
    if already_running():
        print('Duo is already in your status bar.', file=sys.stderr)
        return 0
    import signal
    signal.signal(signal.SIGINT, signal.SIG_DFL)  # Ctrl+C in a terminal stops it
    Tray(Gtk, GLib, AppIndicator, list_url(), read_config())
    Gtk.main()
    return 0


def status(out=print):
    """What the icon would show right now, as text. Works with no desktop at all."""
    url = list_url()
    view = fetch(Client(url))
    now = time.time()
    out('List: %s' % url)
    out('Icon: %s   Label: %s' % (view.icon(), view.label(now) or '(none)'))
    out('')
    out(menu_text(view.menu()))
    return 0 if view.problem is None else 2


def check(out=print):
    missing = check_desktop()
    for problem, fix in missing:
        out('Still needed: %s\n    %s' % (problem, fix))
    if not missing:
        out('This desktop has everything the tray icon needs.')
    return 1 if missing else 0


def main(argv):
    option = argv[1] if len(argv) > 1 else ''
    if option == '--install':
        return install()
    if option == '--uninstall':
        return uninstall()
    if option == '--status':
        return status()
    if option == '--check':
        return check()
    if option == '--version':
        print(VERSION)
        return 0
    if option in ('--help', '-h'):
        print(__doc__)
        return 0
    if option:
        print('Unknown option %s. Try --help.' % option, file=sys.stderr)
        return 64
    return run()


if __name__ == '__main__':
    sys.exit(main(sys.argv))
