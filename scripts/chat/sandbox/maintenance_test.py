"""Offline retention boundaries and data-preserving ext4 growth regressions."""
import hashlib
import os
import pathlib
import sqlite3
import subprocess
import tempfile
import time
import unittest
from contextlib import closing
from unittest.mock import patch

import maintenance
import storage


def create_sessions(path, count, now):
    connection = sqlite3.connect(path)
    connection.execute('PRAGMA foreign_keys=ON')
    connection.execute('CREATE TABLE sessions(id TEXT PRIMARY KEY,created_at INTEGER,last_activity_at INTEGER)')
    for table in maintenance.SESSION_TABLES:
        connection.execute('CREATE TABLE "' + table + '"(session_id TEXT REFERENCES sessions(id), value TEXT)')
    for index in range(count):
        modified = int((now - index * 86400) * 1000)
        connection.execute('INSERT INTO sessions VALUES(?,?,?)', (str(index), modified, modified))
        for table in maintenance.SESSION_TABLES:
            connection.execute('INSERT INTO "' + table + '" VALUES(?,?)', (str(index), 'retained payload'))
    connection.commit()
    return connection


class MaintenanceTests(unittest.TestCase):
    def test_old_but_recently_active_session_is_kept_with_its_complete_payload(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = pathlib.Path(temporary) / 'sessions.db'
            now = time.time()
            connection = create_sessions(path, 40, now)
            connection.execute('UPDATE sessions SET last_activity_at=? WHERE id=?', (int((now + 1) * 1000), '39'))
            connection.execute('UPDATE message_nodes SET value=? WHERE session_id=?', ('current session must survive', '39'))
            connection.commit()
            connection.close()
            with patch.object(maintenance, 'SESSION_BYTES', 1):
                maintenance.maintain_sessions(path, now=now)
            with closing(sqlite3.connect(path)) as connection:
                self.assertEqual({row[0] for row in connection.execute('SELECT id FROM sessions')}, {'39', '0', '1', '2'})
                self.assertEqual(connection.execute('SELECT value FROM message_nodes WHERE session_id=?', ('39',)).fetchone(),
                                 ('current session must survive',))

    def test_expiry_and_size_pressure_preserve_recent_sessions_and_all_their_children(self):
        for pressure, expected in [(False, 8), (True, 4)]:
            with self.subTest(pressure=pressure), tempfile.TemporaryDirectory() as temporary:
                path = pathlib.Path(temporary) / 'sessions.db'
                now = int(time.time())
                connection = create_sessions(path, 40, now)
                connection.close()
                with patch.object(maintenance, 'SESSION_BYTES', 1 if pressure else 2 * maintenance.GIB):
                    report = maintenance.maintain_sessions(path, now=now)
                self.assertEqual(report['sessionsRemoved'], 40 - expected)
                with closing(sqlite3.connect(path)) as connection:
                    self.assertEqual({row[0] for row in connection.execute('SELECT id FROM sessions')},
                                     {str(index) for index in range(expected)})
                    for table in maintenance.SESSION_TABLES:
                        self.assertEqual(connection.execute('SELECT COUNT(*) FROM "' + table + '"').fetchone()[0], expected)
                    self.assertEqual(connection.execute('PRAGMA quick_check').fetchone(), ('ok',))
                    self.assertEqual(connection.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_session_count_caps_new_sessions_without_expiring_the_latest_four(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = pathlib.Path(temporary) / 'sessions.db'
            now = time.time()
            connection = create_sessions(path, 40, now)
            connection.execute('UPDATE sessions SET created_at=?,last_activity_at=?', (int(now * 1000), int(now * 1000)))
            connection.commit()
            connection.close()
            report = maintenance.maintain_sessions(path, now=now)
            self.assertEqual(report['sessionsRemoved'], 8)
            with closing(sqlite3.connect(path)) as connection:
                self.assertEqual(connection.execute('SELECT COUNT(*) FROM sessions').fetchone()[0], 32)

    def test_checkpoint_preserves_wal_rows_and_unknown_schema_disables_deletion(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = pathlib.Path(temporary) / 'sessions.db'
            connection = create_sessions(path, 40, time.time())
            connection.execute('CREATE TABLE future_engine_state(session_id TEXT REFERENCES sessions(id))')
            connection.execute('PRAGMA journal_mode=WAL')
            connection.execute('INSERT INTO future_engine_state VALUES(?)', ('39',))
            connection.commit()
            self.assertGreater(pathlib.Path(str(path) + '-wal').stat().st_size, 0)
            report = maintenance.maintain_sessions(path, now=time.time())
            self.assertEqual(report['sessions'], 'schema_changed')
            self.assertEqual(connection.execute('SELECT COUNT(*) FROM sessions').fetchone()[0], 40)
            self.assertEqual(connection.execute('SELECT * FROM future_engine_state').fetchall(), [('39',)])
            self.assertEqual(pathlib.Path(str(path) + '-wal').stat().st_size, 0)
            connection.close()

    def test_corrupt_engine_database_is_not_removed_or_replaced(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = pathlib.Path(temporary) / 'sessions.db'
            path.write_bytes(b'preserve this corrupt engine state for operator recovery')
            before = hashlib.sha256(path.read_bytes()).hexdigest()
            report = maintenance.maintain_sessions(path, now=time.time())
            self.assertEqual(report['sessions'], 'DatabaseError')
            self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), before)

    def test_unrecognized_session_timestamp_skips_retention_without_deleting_rows(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = pathlib.Path(temporary) / 'sessions.db'
            connection = create_sessions(path, 40, time.time())
            connection.execute('UPDATE sessions SET last_activity_at=? WHERE id=?', ('future-format', '39'))
            connection.commit()
            connection.close()
            report = maintenance.maintain_sessions(path, now=time.time())
            self.assertEqual(report['sessions'], 'metadata_format_changed')
            with closing(sqlite3.connect(path)) as connection:
                self.assertEqual(connection.execute('SELECT COUNT(*) FROM sessions').fetchone()[0], 40)

    def test_cache_age_budget_and_links_cannot_reach_memory_or_workspace_notes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary).resolve()
            home = root / 'fs' / 'home'
            home.mkdir(parents=True)
            cache = home / '.cache' / 'devin' / 'cli'
            cache.mkdir(parents=True)
            memory = root / 'coc-bot.db'
            memory.write_text('permanent memories')
            notes = root / 'fs' / 'workspace' / 'notes'
            notes.mkdir(parents=True)
            (notes / 'keep.md').write_text('permanent notes')
            (cache / 'linked-memory').symlink_to(memory)
            (cache / 'linked-folder').symlink_to(notes, target_is_directory=True)
            os.link(memory, cache / 'hardlink')
            (cache / 'expired').write_bytes(b'a' * 20)
            (cache / 'recent').write_bytes(b'b' * 20)
            now = time.time()
            os.utime(cache / 'expired', (now - 15 * 86400, now - 15 * 86400))
            report = maintenance.maintain(root, home, now=now)
            self.assertEqual(report['cache']['files'], 1)
            self.assertFalse((cache / 'expired').exists())
            self.assertTrue((cache / 'recent').exists())
            self.assertEqual(memory.read_text(), 'permanent memories')
            self.assertEqual((notes / 'keep.md').read_text(), 'permanent notes')
            with patch.object(maintenance, 'CACHE_BYTES', 1):
                report = maintenance.maintain(root, home, now=now, force=True)
            self.assertEqual(report['cache']['files'], 1)
            self.assertTrue((cache / 'linked-memory').is_symlink())
            self.assertEqual(memory.read_text(), 'permanent memories')
            self.assertEqual(maintenance.maintain(root, home, now=now + 1), {})

    def test_symlinked_home_component_and_database_wal_are_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary).resolve()
            home = root / 'fs' / 'home'
            home.mkdir(parents=True)
            (root / 'outside').mkdir()
            (home / '.local').symlink_to(root / 'outside', target_is_directory=True)
            with self.assertRaises(ValueError):
                maintenance.maintain(root, home)
            database = root / 'sessions.db'
            database.write_bytes(b'not a database')
            pathlib.Path(str(database) + '-wal').symlink_to(root / 'outside')
            with self.assertRaises(ValueError):
                maintenance.maintain_sessions(database, now=time.time())


class StorageTests(unittest.TestCase):
    def test_runner_lock_symlink_never_modifies_an_outside_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            outside = root / 'permanent-memory'
            outside.write_text('preserve forever')
            (root / 'runner.lock').symlink_to(outside)
            with self.assertRaises(OSError):
                with storage.runner_lock(root):
                    pass
            self.assertEqual(outside.read_text(), 'preserve forever')

    def test_live_legacy_image_is_not_resized_or_unmounted(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            (root / 'fs').mkdir()
            with open(root / 'storage.ext4', 'wb') as stream:
                stream.truncate(storage.LEGACY_LIMIT)
            # Report a realistic legacy filesystem without actually mounting it.
            legacy = type('Usage', (), {'f_blocks': 250000, 'f_frsize': 4096})()
            with storage.runner_lock(root), patch.object(storage.os.path, 'ismount', return_value=True), \
                    patch.object(storage.os, 'statvfs', return_value=legacy), patch.object(storage, 'grow_image') as grow:
                self.assertEqual(storage.storage(root), root / 'fs')
                grow.assert_not_called()
                with self.assertRaisesRegex(RuntimeError, 'WORKSPACE_BUSY'):
                    with storage.runner_lock(root):
                        pass
            self.assertEqual((root / 'storage.ext4').stat().st_size, storage.LEGACY_LIMIT)

    def test_interrupted_growth_retries_resize_without_shrinking_or_formatting(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = pathlib.Path(temporary)
            image = root / 'storage.ext4'
            with open(image, 'wb') as stream:
                stream.truncate(storage.LIMIT)
            image.write_bytes(b'sentinel')
            with open(image, 'r+b') as stream:
                stream.truncate(storage.LIMIT)
            with patch.object(storage, 'release') as release, patch.object(storage, 'check_image') as check, \
                    patch.object(storage.subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'resize2fs')):
                with self.assertRaises(subprocess.CalledProcessError):
                    storage.grow_image(root, image)
                self.assertEqual(image.stat().st_size, storage.LIMIT)
                with image.open('rb') as stream:
                    self.assertEqual(stream.read(8), b'sentinel')
            with patch.object(storage, 'release'), patch.object(storage, 'check_image'), patch.object(storage.subprocess, 'run') as run:
                storage.grow_image(root, image)
                self.assertEqual(run.call_args.args[0], ['/usr/sbin/resize2fs', str(image)])


if __name__ == '__main__':
    unittest.main()
