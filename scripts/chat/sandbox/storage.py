"""Persistent, unprivileged FUSE ext4 storage with a hard per-workspace cap."""
import fcntl
import os
import pathlib
import shutil
import subprocess
import time
import stat
from contextlib import contextmanager

LIMIT = 10 * 1024**3
LEGACY_LIMIT = 1024**3


@contextmanager
def runner_lock(root):
    """Serialize runners and offline maintenance, without following guest links."""
    descriptor = os.open(root / 'runner.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('unsafe runner lock')
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('WORKSPACE_BUSY: offline storage maintenance requires an idle runner') from None
        yield
    finally:
        os.close(descriptor)


def check_image(image):
    result = subprocess.run(['/usr/sbin/e2fsck', '-p', '-f', str(image)], capture_output=True, timeout=120)
    if result.returncode not in [0, 1]:
        raise ValueError('persistent filesystem needs operator recovery; no checkpoint is discarded')


def grow_image(root, image):
    # Called with BOTH locks held. FUSE does not support kernel online resize.
    release(root)
    check_image(image)
    if image.stat().st_size < LIMIT:
        with open(image, 'r+b') as stream:
            stream.truncate(LIMIT)
            stream.flush()
            os.fsync(stream.fileno())
    # Also run after an interrupted resize: the image may already be 10GiB while
    # its superblock still describes the old filesystem. Never shrink/format it.
    subprocess.run(['/usr/sbin/resize2fs', str(image)], check=True, capture_output=True, timeout=180)
    check_image(image)


def storage(root, *, runner_locked=False):
    image, mount = root / 'storage.ext4', root / 'fs'
    if image.is_symlink() or mount.is_symlink():
        raise ValueError('unsafe quota storage')
    with open(root / 'storage.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        mount.mkdir(exist_ok=True, mode=0o700)
        if not image.exists():
            with open(image, 'xb') as stream:
                stream.truncate(LIMIT)
            subprocess.run(['/usr/sbin/mkfs.ext4', '-q', '-F', '-m', '0', '-N', '327680', '-O', '^has_journal',
                            '-E', 'lazy_itable_init=0', str(image)], check=True, capture_output=True, timeout=30)
        image_info = image.stat()
        if not stat.S_ISREG(image_info.st_mode) or image_info.st_nlink != 1 or image_info.st_size not in [LEGACY_LIMIT, LIMIT]:
            raise ValueError('quota storage size changed')
        mounted = os.path.ismount(mount)
        actual = os.statvfs(mount).f_blocks * os.statvfs(mount).f_frsize if mounted else 0
        if image_info.st_size < LIMIT or (mounted and actual < LIMIT * 0.9) or not mounted:
            if runner_locked:
                grow_image(root, image)
            else:
                try:
                    with runner_lock(root):
                        grow_image(root, image)
                except RuntimeError as error:
                    # Artifact reads may share a live legacy mount. Defer growth
                    # until that runner's next boundary instead of stopping it.
                    if not str(error).startswith('WORKSPACE_BUSY') or not mounted:
                        raise
        if not os.path.ismount(mount):
            unit = 'coc-store-' + root.name
            subprocess.run(['/usr/bin/systemd-run', '--user', '--quiet', '--collect', '--unit=' + unit,
                            '--slice=coc-storage.slice',
                            '--property=MemoryMax=134217728', '--property=TasksMax=32', '--property=CPUQuota=50%',
                            '/usr/bin/fuse2fs', '-f', '-o', 'fakeroot', str(image), str(mount)], check=True, capture_output=True, timeout=10)
            deadline = time.monotonic() + 5
            while not os.path.ismount(mount) and time.monotonic() < deadline:
                time.sleep(0.05)
            if not os.path.ismount(mount):
                raise ValueError('hard disk quota filesystem did not mount')
        info = os.statvfs(mount)
        if not 0 < info.f_blocks * info.f_frsize <= LIMIT or (runner_locked and info.f_blocks * info.f_frsize < LIMIT * 0.9):
            raise ValueError('hard disk quota was not verified')
        # Preserve old checkpoints during the one-time filesystem migration.
        for name in ['workspace', 'home', 'inputs', 'state']:
            target, previous = mount / name, root / name
            if previous.is_symlink() or target.is_symlink():
                raise ValueError('unsafe persistent workspace')
            marker = root / ('migrated-' + name)
            if previous.is_dir() and not marker.exists():
                def ignore_special(directory, names):
                    return [name for name in names if not (stat.S_ISREG(os.lstat(pathlib.Path(directory) / name).st_mode)
                        or stat.S_ISDIR(os.lstat(pathlib.Path(directory) / name).st_mode) or stat.S_ISLNK(os.lstat(pathlib.Path(directory) / name).st_mode))]
                shutil.copytree(previous, target, dirs_exist_ok=True, symlinks=True, ignore=ignore_special)
                marker.touch()
            target.mkdir(exist_ok=True, mode=0o700)
        return mount


def release(root):
    mount = root / 'fs'
    if mount.is_symlink() or mount.parent != root:
        raise ValueError('unsafe quota unmount')
    if os.path.ismount(mount):
        subprocess.run(['/usr/bin/fusermount3', '-u', str(mount)], check=True, capture_output=True, timeout=15)
    subprocess.run(['/usr/bin/systemctl', '--user', 'stop', 'coc-store-' + root.name + '.service'],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
