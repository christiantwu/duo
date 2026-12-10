"""Tests for the Linux tray icon's logic (public/linux/todo-tray.py).

Run by test/tray.test.js, which starts a todo server with an empty list and passes its address
in TODO_TEST_URL. Nothing here needs a desktop.
"""
import importlib.util
import os
import tempfile
import threading
import time
import unittest
import xml.dom.minidom

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('todo_tray', os.path.join(HERE, '..', 'public', 'linux', 'todo-tray.py'))
tray = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tray)

URL = os.environ.get('TODO_TEST_URL', '')

RUNNING = {
    'timer': {'task_id': 12, 'ref': 'T-12', 'title': 'Write the bid', 'seconds': 420, 'detail': 'Work · overdue'},
    'next': None,
    'counts': {'now': 2, 'soon': 1, 'inbox': 3},
    'list': [
        {'task_id': 12, 'ref': 'T-12', 'title': 'Write the bid', 'group': 'now', 'detail': 'Work · overdue', 'startable': True},
        {'task_id': 9, 'ref': 'T-9', 'title': 'Order the lumber', 'group': 'now', 'detail': 'Work', 'startable': False},
        {'task_id': 4, 'ref': 'T-4', 'title': 'Book the dentist', 'group': 'soon', 'detail': '', 'startable': True},
    ],
    'categories': ['Work', 'Personal', 'Workshop'],
}
NEXT = dict(RUNNING, timer=None, next={'task_id': 12, 'ref': 'T-12', 'title': 'Write the bid', 'detail': 'Work · overdue'})
CLEAR = {'timer': None, 'next': None, 'counts': {'now': 0, 'soon': 0, 'inbox': 0}, 'list': [], 'categories': []}


def labels(lines):
    return [line.get('label', '---') for line in lines]


def find(lines, label):
    return next(line for line in lines if line.get('label') == label)


class QuickAdd(unittest.TestCase):
    def test_plain_text_is_a_title_for_the_inbox(self):
        task = tray.parse_quick_add('  Call   the bank ', RUNNING['categories'])
        self.assertEqual(task, {'title': 'Call the bank'})
        self.assertEqual(tray.destination(task), 'the Inbox')

    def test_a_category_and_an_urgency_file_it_straight_away(self):
        task = tray.parse_quick_add('Sign the lease #pers !now', RUNNING['categories'])
        self.assertEqual(task, {'title': 'Sign the lease', 'category': 'Personal', 'urgency': 'now'})
        self.assertEqual(tray.destination(task), 'Now · Personal')

    def test_an_exact_category_name_beats_a_longer_one(self):
        self.assertEqual(tray.parse_quick_add('x #work', RUNNING['categories'])['category'], 'Work')
        self.assertEqual(tray.parse_quick_add('x #works', RUNNING['categories'])['category'], 'Workshop')

    def test_one_of_the_two_still_leaves_it_in_the_inbox(self):
        self.assertEqual(tray.destination({'title': 'x', 'category': 'Work'}), 'the Inbox, under Work')
        self.assertEqual(tray.destination({'title': 'x', 'urgency': 'soon'}), 'the Inbox, marked Soon')

    def test_words_that_only_look_like_shortcuts_stay_in_the_title(self):
        task = tray.parse_quick_add('Pay invoice #4471 !important # !', RUNNING['categories'])
        self.assertEqual(task, {'title': 'Pay invoice #4471 !important # !'})
        self.assertEqual(tray.parse_quick_add('   ', [])['title'], '')


class WhatIsShown(unittest.TestCase):
    def test_durations_read_in_minutes(self):
        self.assertEqual([tray.duration(s) for s in (0, 59, 60, 725, 3600, 3900, 36000)], ['0m', '0m', '1m', '12m', '1h 00m', '1h 05m', '10h 00m'])

    def test_a_running_timer_shows_its_time_and_offers_stop(self):
        view = tray.View(RUNNING, fetched_at=1000.0)
        self.assertEqual(view.icon(), 'todo-tray-running')
        self.assertEqual(view.label(1000.0), '7m')
        self.assertEqual(view.label(1000.0 + 300), '12m', 'the clock counts on between refreshes')
        self.assertEqual(view.label(900.0), '7m', 'a clock that jumped back must not shorten the time')
        self.assertEqual(view.title(1000.0), 'Duo: Write the bid · 7m')
        lines = view.menu()
        self.assertEqual(labels(lines)[:2], ['Working on: Write the bid', 'Timing since ' + tray.clock_time(1000.0 - 420)])
        self.assertEqual(find(lines, 'Stop timer')['action'], ('stop',))
        self.assertEqual(find(lines, 'Stop and mark done')['action'], ('done', 12))
        self.assertEqual(find(lines, '3 in the Inbox to sort')['action'], ('open', ''))

    def test_the_task_being_timed_is_marked_in_the_list_and_offers_stop_there_too(self):
        lines = tray.View(RUNNING, 1000.0).menu()
        timed = find(lines, '● Write the bid   Work · overdue')
        self.assertEqual(labels(timed['children']), ['Stop timer', 'Mark done', 'Open in Duo'])

    def test_a_task_that_cannot_be_started_yet_offers_no_start(self):
        lines = tray.View(RUNNING, 1000.0).menu()
        held = find(lines, 'Order the lumber   Work')
        self.assertEqual(labels(held['children']), ['Mark done', 'Open in Duo'])
        free = find(lines, 'Book the dentist')
        self.assertEqual([child['action'] for child in free['children']], [('start', 4), ('done', 4), ('open', 'T-4')])
        self.assertLess(labels(lines).index('NOW'), labels(lines).index('SOON'))

    def test_with_no_timer_it_shows_the_next_task_and_offers_start(self):
        view = tray.View(NEXT, 1000.0)
        self.assertEqual((view.icon(), view.label(5000.0)), ('todo-tray', ''))
        self.assertEqual(view.title(0), 'Duo: next is Write the bid')
        lines = view.menu()
        self.assertEqual(labels(lines)[:3], ['Up next: Write the bid', 'Start timer', 'Mark done'])
        self.assertEqual(lines[1]['action'], ('start', 12))

    def test_with_nothing_pressing_it_says_so(self):
        lines = tray.View(CLEAR, 1000.0).menu()
        self.assertEqual(labels(lines)[0], 'Nothing in Now or Soon')
        self.assertIsNone(lines[0]['action'])
        self.assertNotIn('NOW', labels(lines))

    def test_the_menu_always_ends_with_add_open_status_refresh_quit(self):
        for answer in (RUNNING, NEXT, CLEAR, None):
            tail = labels(tray.View(answer, 1000.0).menu())[-7:]
            self.assertEqual([tail[0], tail[1], tail[2], tail[3], tail[5], tail[6]], ['---', 'Add a task…', 'Open Duo', '---', 'Refresh', 'Quit'])

    def test_a_long_list_is_cut_short_and_points_at_the_app(self):
        many = dict(NEXT, list=[{'task_id': i, 'ref': 'T-%d' % i, 'title': 'Task %d' % i, 'group': 'now', 'detail': '', 'startable': True} for i in range(1, 14)])
        lines = tray.View(many, 1000.0).menu()
        self.assertIn('…and 5 more in Duo', labels(lines))
        self.assertNotIn('Task 9', labels(lines))

    def test_a_long_title_is_shortened(self):
        self.assertEqual(len(tray.shorten('x' * 200, 44)), 44)
        self.assertTrue(tray.shorten('x' * 200, 44).endswith('…'))
        self.assertEqual(tray.shorten('  two   words  '), 'two words')

    def test_out_of_reach_keeps_the_last_picture_and_says_so(self):
        stale = tray.View(RUNNING, 1000.0).failed('timed out')
        self.assertEqual(stale.icon(), 'todo-tray-offline')
        self.assertEqual(stale.label(1060.0), '8m', 'the clock keeps counting while out of reach')
        self.assertIn('Not updated since %s. Check your connection.' % tray.clock_time(1000.0), labels(stale.menu()))
        self.assertIn('Stop timer', labels(stale.menu()))
        never = tray.View().failed('timed out')
        self.assertIn("Can't reach your list. Check your connection.", labels(never.menu()))
        self.assertIn('Loading your list…', labels(tray.View().menu()))

    def test_the_menu_only_changes_when_the_list_does(self):
        view = tray.View(RUNNING, 1000.0)
        self.assertEqual(view.menu(), view.menu(), 'so an open menu is not rebuilt every time the minutes move on')

    def test_the_menu_as_text(self):
        text = tray.menu_text(tray.View(NEXT, 1000.0).menu())
        self.assertIn('Up next: Write the bid\nStart timer\nMark done', text)
        self.assertIn('Book the dentist\n    Start timer\n    Mark done\n    Open in Duo', text)

    def test_task_addresses(self):
        self.assertEqual(tray.task_address('https://x:1', 'T-4'), 'https://x:1/#T-4')
        self.assertEqual(tray.task_address('https://x:1/demo', ''), 'https://x:1/demo/')


class Settings(unittest.TestCase):
    def test_the_address_comes_from_the_environment_then_the_file_then_the_default(self):
        self.assertEqual(tray.list_url({}, {}), tray.DEFAULT_URL)
        self.assertEqual(tray.list_url({'url': 'https://a/'}, {}), 'https://a')
        self.assertEqual(tray.list_url({'url': 'https://a/'}, {'TODO_URL': 'https://b/demo/'}), 'https://b/demo')

    def test_a_missing_or_damaged_settings_file_means_defaults(self):
        self.assertEqual(tray.read_config('/nonexistent/config.json'), {})
        with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as handle:
            handle.write('{not json')
        self.assertEqual(tray.read_config(handle.name), {})
        os.remove(handle.name)


class Installing(unittest.TestCase):
    def test_the_distribution_is_recognised_to_suggest_the_right_command(self):
        self.assertEqual(tray.os_family('ID=ubuntu\nID_LIKE=debian\n'), 'debian')
        self.assertEqual(tray.os_family('ID=debian\n'), 'debian')
        self.assertEqual(tray.os_family('ID=fedora\n'), 'fedora')
        self.assertEqual(tray.os_family('ID="rocky"\nID_LIKE="rhel centos fedora"\n'), 'fedora')
        self.assertEqual(tray.os_family('ID=manjaro\nID_LIKE=arch\n'), 'arch')
        self.assertEqual(tray.os_family('ID=void\n'), '')

    def test_what_is_missing_comes_with_the_command_that_fixes_it(self):
        none = lambda: (None, '/usr/bin/python3 said: ValueError: Namespace Gtk not available')
        some = lambda: ('/usr/bin/python3', '')
        missing = tray.check_desktop('debian', find=none, tray_check=lambda: False)
        self.assertEqual(len(missing), 2)
        self.assertIn('sudo apt install python3-gi gir1.2-gtk-3.0 gir1.2-ayatanaappindicator3-0.1', missing[0][1])
        self.assertIn('Namespace Gtk not available', missing[0][1], 'the exact words, for when the packages are there and it still fails')
        self.assertIn('sudo apt install gnome-shell-extension-appindicator', missing[1][1])
        self.assertIn('Extensions app', missing[1][1])
        self.assertEqual(tray.check_desktop('fedora', find=some, tray_check=lambda: True), [])
        self.assertEqual(tray.check_desktop('fedora', find=some, tray_check=lambda: None), [], 'when it cannot be told, do not cry wolf')
        self.assertIn('package manager', tray.check_desktop('', find=none, tray_check=lambda: True)[0][1])

    def test_the_python_that_can_see_the_desktop_libraries_is_the_one_used(self):
        # The `python3` a terminal finds first is often not the system's, and only the system's has them.
        here, system = tray.sys.executable, '/bin/sh'  # two files that exist; the pretend probe decides
        only_system = lambda python: (python == system, "ModuleNotFoundError: No module named 'gi'")
        self.assertEqual(tray.desktop_python([here, system], probe=only_system), (system, ''))
        self.assertEqual(tray.desktop_python([here, system], probe=lambda python: (True, ''))[0], here)
        python, why = tray.desktop_python([here, system], probe=lambda python: (False, 'ValueError: Namespace AyatanaAppIndicator3 not available'))
        self.assertIsNone(python)
        self.assertIn(system + ' said: ValueError: Namespace AyatanaAppIndicator3 not available', why)
        self.assertEqual(tray.desktop_python(['/nonexistent/python'], probe=only_system), (None, 'no Python was found'))
        works, said = tray.probe(tray.sys.executable)
        self.assertIsInstance(works, bool)
        self.assertEqual(tray.probe('/nonexistent/python')[0], False)

    def test_gnome_needs_its_extension_and_other_desktops_do_not(self):
        class Result:
            def __init__(self, code, text):
                self.returncode, self.stdout = code, text
        gnome = {'XDG_CURRENT_DESKTOP': 'ubuntu:GNOME'}
        self.assertTrue(tray.gnome_shows_tray_icons({'XDG_CURRENT_DESKTOP': 'KDE'}, run=None))
        self.assertTrue(tray.gnome_shows_tray_icons(gnome, run=lambda *a, **k: Result(0, 'ubuntu-appindicators@ubuntu.com\nding@rastersoft.com\n')))
        self.assertTrue(tray.gnome_shows_tray_icons(gnome, run=lambda *a, **k: Result(0, 'appindicatorsupport@rgcjonas.gmail.com\n')))
        self.assertFalse(tray.gnome_shows_tray_icons(gnome, run=lambda *a, **k: Result(0, 'ding@rastersoft.com\n')))
        self.assertIsNone(tray.gnome_shows_tray_icons(gnome, run=lambda *a, **k: Result(1, '')))

        def absent(*args, **kwargs):
            raise FileNotFoundError('gnome-extensions')
        self.assertIsNone(tray.gnome_shows_tray_icons(gnome, run=absent))

    def test_the_pictures_are_well_formed_and_differ(self):
        for panel in ('dark', 'light'):
            icons = tray.icon_set(panel)
            self.assertEqual(sorted(icons), ['todo', 'todo-tray', 'todo-tray-offline', 'todo-tray-running'])
            for svg in icons.values():
                xml.dom.minidom.parseString(svg)
            self.assertEqual(len({icons[name] for name in ('todo-tray', 'todo-tray-running', 'todo-tray-offline')}), 3)
        self.assertNotEqual(tray.icon_set('dark')['todo-tray'], tray.icon_set('light')['todo-tray'])

    def test_installing_copies_the_program_and_sets_it_to_start_with_the_desktop(self):
        with tempfile.TemporaryDirectory() as home:
            saved = (tray.INSTALL_DIR, tray.AUTOSTART_FILE, tray.LAUNCHER_FILE, tray.check_desktop, tray.desktop_python)
            tray.INSTALL_DIR = os.path.join(home, 'share', 'todo-tray')
            tray.AUTOSTART_FILE = os.path.join(home, 'config', 'autostart', 'todo-tray.desktop')
            tray.LAUNCHER_FILE = os.path.join(home, 'share', 'applications', 'todo-tray.desktop')
            try:
                said = []
                tray.check_desktop = lambda: []
                tray.desktop_python = lambda: ('/usr/bin/python3', '')
                self.assertEqual(tray.install(start=False, out=said.append), 0)
                target = os.path.join(tray.INSTALL_DIR, 'todo-tray.py')
                with open(target, encoding='utf-8') as copy, open(tray.__file__, encoding='utf-8') as original:
                    self.assertEqual(copy.read(), original.read())
                with open(tray.AUTOSTART_FILE, encoding='utf-8') as handle:
                    entry = handle.read()
                self.assertIn('Exec="/usr/bin/python3" "%s"' % target, entry)
                self.assertIn('X-GNOME-Autostart-enabled=true', entry)
                self.assertTrue(os.path.exists(os.path.join(tray.INSTALL_DIR, 'icons', 'todo.svg')))
                with open(tray.LAUNCHER_FILE, encoding='utf-8') as handle:
                    self.assertNotIn('Autostart', handle.read())
                self.assertEqual(tray.install(source=target, start=False, out=said.append), 0, 'installing again from the installed copy is harmless')

                tray.check_desktop = lambda: [('GNOME does not show tray icons.', 'sudo apt install x')]
                said.clear()
                self.assertEqual(tray.install(start=False, out=said.append), 1)
                self.assertIn('Still needed: GNOME does not show tray icons.', said)
                self.assertIn('    sudo apt install x', said)
                self.assertIn('    python3 %s --install' % target, said, 'and it says how to finish once that is done')
            finally:
                tray.INSTALL_DIR, tray.AUTOSTART_FILE, tray.LAUNCHER_FILE, tray.check_desktop, tray.desktop_python = saved


@unittest.skipUnless(URL, 'needs a todo server (run through npm test)')
class AgainstTheList(unittest.TestCase):
    """The real thing: every menu choice, sent to a real todo server with a small list."""

    def setUp(self):
        self.client = tray.Client(URL, timeout=5)

    def view(self):
        view = tray.fetch(self.client)
        self.assertIsNone(view.problem)
        return view

    def test_1_it_reads_the_list(self):
        view = self.view()
        self.assertEqual(view.next['title'], 'Approve payroll')
        self.assertEqual(view.categories[:2], ['Work', 'Personal'])
        self.assertIn('Up next: Approve payroll', tray.menu_text(view.menu()))

    def test_2_start_then_stop(self):
        first = self.view().next['task_id']
        self.assertIsNone(tray.perform(self.client, ('start', first)))
        timing = self.view()
        self.assertEqual(timing.timer['title'], 'Approve payroll')
        self.assertEqual(timing.icon(), 'todo-tray-running')
        tray.perform(self.client, ('stop',))
        self.assertIsNone(self.view().timer)

    def test_3_add_with_shortcuts_then_mark_done(self):
        said = tray.perform(self.client, ('add',), 'Order the lumber #work !now', self.view().categories)
        self.assertEqual(said, 'Added to Now · Work.')
        added = next(task for task in self.view().answer['list'] if task['title'] == 'Order the lumber')
        self.assertEqual((added['group'], added['detail']), ('now', 'Work'))
        tray.perform(self.client, ('done', added['task_id']))
        self.assertNotIn('Order the lumber', [task['title'] for task in self.view().answer['list']])

    def test_4_plain_text_goes_to_the_inbox(self):
        before = self.view().answer['counts']['inbox']
        self.assertEqual(tray.perform(self.client, ('add',), 'Buy stamps', []), 'Added to the Inbox.')
        self.assertEqual(self.view().answer['counts']['inbox'], before + 1)

    def test_5_a_refusal_carries_the_lists_own_reason_and_changes_nothing(self):
        with self.assertRaises(tray.Refused) as caught:
            tray.perform(self.client, ('done', 99999))
        self.assertTrue(str(caught.exception))
        with self.assertRaises(tray.Refused) as empty:
            tray.perform(self.client, ('add',), '  #work ', ['Work'])
        self.assertEqual(str(empty.exception), 'Type the task first.')

    def test_6_out_of_reach_is_told_apart_and_keeps_the_last_picture(self):
        nowhere = tray.Client('http://127.0.0.1:9', timeout=2)
        with self.assertRaises(tray.Unreachable):
            tray.perform(nowhere, ('stop',))
        good = self.view()
        stale = tray.fetch(nowhere, good)
        self.assertIsNotNone(stale.problem)
        self.assertEqual(stale.answer, good.answer)
        self.assertEqual(stale.icon(), 'todo-tray-offline')

    def test_7_it_hears_about_a_change_made_elsewhere(self):
        heard = []
        ready = threading.Event()

        def listen():
            try:
                for event in self.client.changes(idle_timeout=10):
                    heard.append(event)
                    ready.set()
                    if event == 'changed':
                        return
            except tray.Unreachable:
                pass

        thread = threading.Thread(target=listen, daemon=True)
        thread.start()
        self.assertTrue(ready.wait(5), 'the live connection opened')
        self.client.add({'title': 'Added from the phone'})
        thread.join(5)
        self.assertEqual(heard, ['connected', 'changed'])


if __name__ == '__main__':
    unittest.main()
