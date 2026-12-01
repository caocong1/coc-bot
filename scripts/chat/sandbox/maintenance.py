"""Offline housekeeping of disposable engine state, never bot memory or artifacts.

The caller holds runner.lock. Only the fixed paths under this workspace's HOME
are eligible; notes, inputs, outputs and application state are deliberately absent.
"""
import json
import os
import pathlib
import sqlite3
import stat
import tempfile
import time
from contextlib import closing

MIB = 1024**2
GIB = 1024**3
INTERVAL = 6 * 3600
CACHE_BYTES = 512 * MIB
LOG_BYTES = 128 * MIB
SESSION_BYTES = 2 * GIB
KEEP_SESSIONS = 4
MAX_SESSIONS = 32
SESSION_DAYS = 7
SESSION_TABLES = ('prompt_history', 'message_nodes', 'rendered_commits', 'tool_call_state')
SESSION_COLUMNS = {
    'sessions': {'id', 'created_at', 'last_activity_at'},
    **{table: {'session_id'} for table in SESSION_TABLES},
}


def bounded_path(home, relative):
    target = home
    for part in pathlib.PurePosixPath(relative).parts:
        if part in ('..', '/'):
            raise ValueError('unsafe housekeeping path')
        target = target / part
        if target.is_symlink():
            raise ValueError('symlink housekeeping path')
    return target


def regular(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError('housekeeping requires a single-link regular file')
    return info


def prune_files(directory, *, now, days, budget):
    if not directory.exists():
        return {'files': 0, 'bytes': 0}
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError('unsafe housekeeping directory')
    files = []
    for base, directories, names in os.walk(directory, followlinks=False):
        directories[:] = [name for name in directories if not (pathlib.Path(base) / name).is_symlink()]
        for name in names:
            path = pathlib.Path(base) / name
            info = path.lstat()
            if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                files.append((info.st_mtime, info.st_size, path))
    total = sum(size for _, size, _ in files)
    result = {'files': 0, 'bytes': 0}
    for modified, size, path in sorted(files):
        if modified >= now - days * 86400 and total <= budget:
            continue
        # Entire process tree has exited. This can unlink regenerable cache/logs,
        # but never truncate a SQLite DB or follow a symlink into another scope.
        regular(path)
        path.unlink()
        total -= size
        result['files'] += 1
        result['bytes'] += size
    return result


def supported_schema(connection):
    tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if tables - set(SESSION_COLUMNS) - {'refinery_schema_history', 'sqlite_sequence', 'app_state'}:
        return False
    if connection.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' LIMIT 1").fetchone():
        return False
    for table, columns in SESSION_COLUMNS.items():
        if table not in tables or not columns <= {row[1] for row in connection.execute('PRAGMA table_info("' + table + '")')}:
            return False
    return True


def maintain_sessions(database, *, now, seconds=15):
    if not database.exists():
        return {}
    for path in [database, pathlib.Path(str(database) + '-wal'), pathlib.Path(str(database) + '-shm')]:
        if path.exists() or path.is_symlink():
            regular(path)
    connection = None
    result = {}
    deadline = time.monotonic() + seconds
    try:
        # Inspect with a read-only connection first. In particular, do not try
        # to checkpoint a damaged full-disk database before operator archival.
        with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=1)) as inspection:
            inspection.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
            if inspection.execute('PRAGMA quick_check(1)').fetchone() != ('ok',):
                return {'sessions': 'integrity_error'}
        connection = sqlite3.connect(database.as_uri() + '?mode=rw', uri=True, timeout=1)
        connection.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
        connection.execute('PRAGMA trusted_schema=OFF')
        connection.execute('PRAGMA foreign_keys=ON')
        checkpoint = connection.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
        if checkpoint[0]:
            return {'sessions': 'busy'}
        result['checkpoint'] = 'ok'
        if not supported_schema(connection):
            return {**result, 'sessions': 'schema_changed'}
        sessions = connection.execute('SELECT id, created_at, last_activity_at FROM sessions '
                                      'ORDER BY last_activity_at DESC, created_at DESC, id').fetchall()
        pressure = database.stat().st_size >= SESSION_BYTES
        victims = []
        for index, (identifier, created, activity) in enumerate(sessions):
            # Devin timestamps are milliseconds; accept seconds as well. Unknown
            # timestamp representations do not qualify for age-based expiry.
            if not isinstance(activity, (int, float)) or not isinstance(identifier, str):
                return {**result, 'sessions': 'metadata_format_changed'}
            modified = activity / 1000 if activity > 100_000_000_000 else activity
            expired = 0 < modified < now - SESSION_DAYS * 86400
            if index >= KEEP_SESSIONS and (expired or index >= MAX_SESSIONS or pressure):
                victims.append((identifier,))
        if victims:
            with connection:
                connection.execute('BEGIN IMMEDIATE')
                for table in SESSION_TABLES:
                    connection.executemany('DELETE FROM "' + table + '" WHERE session_id=?', victims)
                connection.executemany('DELETE FROM sessions WHERE id=?', victims)
                if connection.execute('PRAGMA foreign_key_check').fetchone():
                    raise sqlite3.IntegrityError('session foreign key validation failed')
            result['sessionsRemoved'] = len(victims)
        page_size = connection.execute('PRAGMA page_size').fetchone()[0]
        free_pages = connection.execute('PRAGMA freelist_count').fetchone()[0]
        filesystem = os.statvfs(database.parent)
        free = filesystem.f_bavail * filesystem.f_frsize
        # VACUUM may need twice the original DB in spare space. A timeout rolls
        # it back; committed session deletions still leave reusable free pages.
        if free_pages * page_size >= 32 * MIB and free > 2 * database.stat().st_size + 64 * MIB:
            connection.execute('VACUUM')
            result['vacuum'] = 'ok'
        checkpoint = connection.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()
        result['checkpoint'] = 'busy' if checkpoint[0] else 'ok'
        result['databaseBytes'] = database.stat().st_size
        if result['databaseBytes'] >= SESSION_BYTES:
            result['pressure'] = 'recent sessions retained; engine database exceeds soft budget'
    except sqlite3.Error as error:
        if connection:
            connection.rollback()
        # A broken database requires operator archival/recovery, never automatic
        # removal. Report only the type, without data, SQL or guest-controlled text.
        result['sessions'] = type(error).__name__
    finally:
        if connection:
            connection.close()
    return result


def maintain(root, home, *, now=None, force=False):
    now = time.time() if now is None else now
    if root.resolve() != root or home != root / 'fs' / 'home' or home.resolve() != home:
        raise ValueError('housekeeping is restricted to the isolated HOME')
    marker = root / 'maintenance.json'
    last = 0
    if marker.exists() or marker.is_symlink():
        regular(marker)
        if marker.stat().st_size <= 65536:
            try:
                last = float(json.loads(marker.read_text())['time'])
            except (ValueError, KeyError, TypeError):
                pass
    database = bounded_path(home, '.local/share/devin/cli/sessions.db')
    wal = pathlib.Path(str(database) + '-wal')
    usage = os.statvfs(home)
    pressure = usage.f_bavail < usage.f_blocks * 0.3 or (wal.exists() and regular(wal).st_size >= 64 * MIB)
    if not force and not pressure and now - last < INTERVAL:
        return {}
    result = {'cache': prune_files(bounded_path(home, '.cache/devin/cli'), now=now, days=14, budget=CACHE_BYTES),
              'logs': prune_files(bounded_path(home, '.local/share/devin/cli/logs'), now=now, days=7, budget=LOG_BYTES)}
    result.update(maintain_sessions(database, now=now))
    descriptor, temporary = tempfile.mkstemp(prefix='.maintenance-', dir=root)
    try:
        with os.fdopen(descriptor, 'w') as stream:
            json.dump({'time': now, **result}, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, marker)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return result
