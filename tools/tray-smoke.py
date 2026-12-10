#!/usr/bin/env python3
"""Run the Linux tray icon for real, with no screen, and press its menu.

This runs INSIDE the container that tools/tray-smoke.sh starts: a bare Debian with GTK, the
AppIndicator library, a virtual display and a session bus. It plays the part of the desktop's
status bar (it answers as the "StatusNotifierWatcher"), starts the tray against the sample list,
then reads the icon, label and menu the tray publishes and clicks menu items the way a status bar
would, checking the sample list after each click.

    python3 tray-smoke.py <address of the sample list> <path to todo-tray.py>
"""
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request

from gi.repository import Gio, GLib

URL, TRAY = sys.argv[1].rstrip('/'), sys.argv[2]
WATCHER = '''<node><interface name="org.kde.StatusNotifierWatcher">
  <method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
  <method name="RegisterStatusNotifierHost"><arg type="s" direction="in"/></method>
  <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
  <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
  <property name="ProtocolVersion" type="i" access="read"/>
  <signal name="StatusNotifierItemRegistered"><arg type="s"/></signal>
  <signal name="StatusNotifierHostRegistered"/>
</interface></node>'''

registered = []  # (bus name, object path) of each icon that asked for a place in the bar
failures = []


def api(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(URL + path, data=data, method=method, headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=8) as response:
        return json.loads(response.read() or b'{}')


def check(name, passed, detail=''):
    print(('  ok    ' if passed else '  FAIL  ') + name + ('' if passed or not detail else '\n          ' + str(detail)))
    if not passed:
        failures.append(name)


def until(test, seconds=8.0):
    """Poll until `test()` is truthy; return its last value."""
    deadline = time.time() + seconds
    value = None
    while time.time() < deadline:
        try:
            value = test()
        except Exception as error:  # the tray may be mid-update
            value = None
            last = error
        if value:
            return value
        time.sleep(0.2)
    return value


# ---- be the status bar ----

def on_call(connection, sender, path, interface, method, parameters, invocation):
    if method == 'RegisterStatusNotifierItem':
        service = parameters.unpack()[0]
        registered.append((sender, service) if service.startswith('/') else (service, '/StatusNotifierItem'))
    invocation.return_value(None)


def on_get(connection, sender, path, interface, name):
    if name == 'RegisteredStatusNotifierItems':
        return GLib.Variant('as', [bus + path for bus, path in registered])
    if name == 'IsStatusNotifierHostRegistered':
        return GLib.Variant('b', True)
    return GLib.Variant('i', 0)


bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
bus.register_object('/StatusNotifierWatcher', Gio.DBusNodeInfo.new_for_xml(WATCHER).interfaces[0], on_call, on_get, None)
Gio.bus_own_name_on_connection(bus, 'org.kde.StatusNotifierWatcher', Gio.BusNameOwnerFlags.NONE, None, None)
threading.Thread(target=GLib.MainLoop().run, daemon=True).start()


def call(name, path, interface, method, arguments=None):
    return bus.call_sync(name, path, interface, method, arguments, None, Gio.DBusCallFlags.NONE, 5000, None).unpack()


class Icon:
    """One tray icon, as a status bar sees it."""

    def __init__(self, name, path):
        self.name, self.path = name, path
        self.raw = []  # menu labels exactly as published

    def properties(self):
        return call(self.name, self.path, 'org.freedesktop.DBus.Properties', 'GetAll', GLib.Variant('(s)', ('org.kde.StatusNotifierItem',)))[0]

    def icon(self):
        return self.properties().get('IconName')

    def label(self):
        return self.properties().get('XAyatanaLabel', '')

    def layout(self):
        menu = self.properties()['Menu']
        return call(self.name, menu, 'com.canonical.dbusmenu', 'GetLayout', GLib.Variant('(iias)', (0, -1, [])))[1]

    def lines(self, node=None, depth=0):
        """Every menu line as (depth, id, label, enabled)."""
        node = node or self.layout()
        found = []
        for child in node[2]:
            ident, props, _ = child
            if props.get('type') != 'separator':
                # A status bar reads a single underscore as "underline the next letter" and "__" as a real one.
                self.raw.append(props.get('label', ''))
                found.append((depth, ident, props.get('label', '').replace('__', '_'), props.get('enabled', True)))
            found.extend(self.lines(child, depth + 1))
        return found

    def labels(self, depth=None):
        return [label for d, _, label, _ in self.lines() if depth is None or d == depth]

    def click(self, label, under=None):
        """Click the line with this label; `under` names the task whose submenu it is in."""
        lines = self.lines()
        if under is not None:
            start = next(index for index, line in enumerate(lines) if line[0] == 0 and line[2].startswith(under))
            ident = next(line[1] for line in lines[start + 1:] if line[0] == 1 and line[2] == label)
        else:
            ident = next(line[1] for line in lines if line[0] == 0 and line[2] == label)
        menu = self.properties()['Menu']
        call(self.name, menu, 'com.canonical.dbusmenu', 'Event',
             GLib.Variant('(isvu)', (ident, 'clicked', GLib.Variant('i', 0), int(time.time()) & 0xFFFFFFFF)))


def start_tray(url, python=sys.executable):
    registered.clear()
    process = subprocess.Popen([python, '-B', TRAY], env=dict(os.environ, TODO_URL=url), stderr=subprocess.PIPE, text=True)
    found = until(lambda: registered and registered[0], 15)
    if not found:
        process.kill()
        print(process.stderr.read())
        raise SystemExit('The tray never asked the status bar for a place.')
    return process, Icon(*found)


# ---- the checks ----

print('Tray icon, run for real against %s' % URL)
api('POST', '/api/reset')
ready = subprocess.run([sys.executable, '-B', TRAY, '--check'], capture_output=True, text=True)
check('--check finds nothing missing on a desktop that has the libraries', ready.returncode == 0, ready.stdout + ready.stderr)

process, icon = start_tray(URL)
check('it takes a place in the status bar', True)
check('idle: the plain icon and no label', until(lambda: icon.icon() == 'todo-tray') and icon.label() == '', (icon.icon(), icon.label()))
theme = icon.properties().get('IconThemePath', '')
check('its pictures exist where it says they are', all(os.path.exists(os.path.join(theme, name + '.svg')) for name in ('todo-tray', 'todo-tray-running', 'todo-tray-offline')), theme)
top = icon.labels(0)
check('the menu leads with the next task and its two buttons', top[:3] == ['Up next: Approve Friday payroll', 'Start timer', 'Mark done'], top[:3])
check('the menu ends with add, open, status, refresh, quit', top[-5:-3] == ['Add a task…', 'Open Duo'] and top[-2:] == ['Refresh', 'Quit'] and top[-3].startswith('Up to date at'), top[-5:])
check('headings and the status line cannot be clicked', all(not enabled for _, _, label, enabled in icon.lines() if label in ('NOW', 'SOON') or label.startswith('Up to date'))
      and all(enabled for _, _, label, enabled in icon.lines() if label in ('Start timer', 'Quit')))
first = next(line for line in icon.lines() if line[0] == 0 and line[2].startswith('Approve Friday payroll'))
under = [label for depth, _, label, _ in icon.lines()[icon.lines().index(first) + 1:][:3]]
check('each task opens onto start, done and open', under == ['Start timer', 'Mark done', 'Open in Duo'], under)

icon.click('Start timer')
check('Start timer: the list starts timing the next task', until(lambda: (api('GET', '/api/widget')['timer'] or {}).get('title') == 'Approve Friday payroll'))
check('…and the icon changes and shows the minutes', until(lambda: icon.icon() == 'todo-tray-running' and icon.label() == '0m'), (icon.icon(), icon.label()))
check('…and the menu offers Stop', until(lambda: icon.labels(0)[:4][0] == 'Working on: Approve Friday payroll' and 'Stop timer' in icon.labels(0)), icon.labels(0)[:4])

api('POST', '/api/timer/stop', {})
check('a change made elsewhere shows within a few seconds, by itself', until(lambda: icon.icon() == 'todo-tray' and icon.label() == '', 5), (icon.icon(), icon.label()))

icon.click('Start timer', under='Pick up prescription')
check('Start timer on a task further down the list', until(lambda: (api('GET', '/api/widget')['timer'] or {}).get('title') == 'Pick up prescription'))
until(lambda: 'Stop and mark done' in icon.labels(0))
icon.click('Stop and mark done')
check('Stop and mark done: the timer stops and the task leaves the list',
      until(lambda: api('GET', '/api/widget')['timer'] is None and 'Pick up prescription' not in [t['title'] for t in api('GET', '/api/widget')['list']]))
until(lambda: not any(label.startswith('Pick up prescription') for label in icon.labels(0)))
icon.click('Mark done', under='Call the bank')
check('Mark done on a task in the list', until(lambda: not any(t['title'].startswith('Call the bank') for t in api('GET', '/api/widget')['list'])))

api('POST', '/api/tasks', {'title': 'Rename report_final_v2.pdf', 'category': 'Work', 'urgency': 'now'})
check('a title with an underscore is shown as typed', until(lambda: any(label.startswith('Rename report_final_v2.pdf') for label in icon.labels(0))), icon.labels(0))
check('…published so that a status bar does not swallow the underscores', any(raw.startswith('Rename report__final__v2.pdf') for raw in icon.raw), [raw for raw in icon.raw if raw.startswith('Rename')][-1:])

icon.click('Add a task…')
window = until(lambda: subprocess.run(['xdotool', 'search', '--name', '^Add a task$'], capture_output=True, text=True).stdout.split(), 8)
check('Add a task… opens a small window', bool(window))
if window:
    subprocess.run(['xdotool', 'windowfocus', '--sync', window[0]], capture_output=True)
    subprocess.run(['xdotool', 'type', '--delay', '15', 'Smoke test task #work !now'], capture_output=True)
    time.sleep(0.4)
    subprocess.run(['xdotool', 'key', 'Return'], capture_output=True)
    added = until(lambda: [t for t in api('GET', '/api/widget')['list'] if t['title'] == 'Smoke test task'])
    check('typing a task with #work !now and pressing Enter files it under Now · Work', bool(added) and (added[0]['group'], added[0]['detail']) == ('now', 'Work'), added)
    check('…and it appears in the tray menu', until(lambda: any(label.startswith('Smoke test task') for label in icon.labels(0))))

icon.click('Quit')
try:
    process.wait(5)
    check('Quit ends the program', True)
except subprocess.TimeoutExpired:
    process.kill()
    check('Quit ends the program', False)

process, icon = start_tray('http://127.0.0.1:9')
check('with the list out of reach: the greyed icon', until(lambda: icon.icon() == 'todo-tray-offline'), icon.icon())
check('…and the menu says so and still offers Quit', until(lambda: "Can't reach your list. Check your connection." in icon.labels(0)) and 'Quit' in icon.labels(0), icon.labels(0))
second = subprocess.run([sys.executable, '-B', TRAY], env=dict(os.environ, TODO_URL=URL), capture_output=True, text=True, timeout=20)
# One program may ask for its place more than once; what matters is that only one program asked.
asked = {name for name, _ in registered}
check('a second copy steps aside instead of adding a second icon', second.returncode == 0 and 'already' in second.stderr and len(asked) == 1, (second.returncode, sorted(asked), second.stderr))
process.terminate()

# The `python3` a terminal finds first is often not the system's (pyenv, uv, conda, a virtual
# environment) and cannot see the desktop libraries. The tray must cope by itself.
other = '/tmp/other-python'
made = subprocess.run([sys.executable, '-m', 'venv', '--without-pip', other], capture_output=True, text=True)
if made.returncode != 0:
    print('  skip  a Python without the desktop libraries (could not make one here: %s)' % made.stderr.strip().splitlines()[-1:])
else:
    python = other + '/bin/python'
    blind = subprocess.run([python, '-c', 'import gi'], capture_output=True, text=True)
    check('(a second Python that cannot see the desktop libraries exists for this check)', blind.returncode != 0)
    ready = subprocess.run([python, '-B', TRAY, '--check'], capture_output=True, text=True)
    check('started from a Python without the libraries, --check still finds the one that has them', ready.returncode == 0, ready.stdout + ready.stderr)
    home = '/tmp/other-home'
    installed = subprocess.run([python, '-B', TRAY, '--install'], capture_output=True, text=True,
                               env=dict(os.environ, HOME=home, XDG_CONFIG_HOME=home + '/config', XDG_DATA_HOME=home + '/share', TODO_URL=URL))
    try:
        with open(home + '/config/autostart/todo-tray.desktop', encoding='utf-8') as handle:
            entry = handle.read()
    except OSError:
        entry = ''
    check('…and --install sets the icon to start with the system Python, and starts it', installed.returncode == 0 and 'Exec="/usr/bin/python3"' in entry and 'Started.' in installed.stdout, installed.stdout + installed.stderr + entry)
    subprocess.run(['pkill', '-f', home + '/share/todo-tray/todo-tray.py'], capture_output=True)
    time.sleep(1)
    process, icon = start_tray(URL, python)
    check('…and running it from that Python hands over and the icon appears', until(lambda: icon.icon() == 'todo-tray'), icon.icon())
    process.terminate()

api('POST', '/api/reset')
print('\n%s' % ('all checks passed' if not failures else '%d FAILED: %s' % (len(failures), '; '.join(failures))))
sys.exit(1 if failures else 0)
