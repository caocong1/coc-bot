"""Explicit local disk-limit acceptance. Synthetic UUID workspace, no model/QQ."""
import errno
import json
import shutil
import uuid
from worker import paths, BASE
from storage import release, LIMIT

config = {'groupId': 881099, 'taskId': str(uuid.uuid4())}
root, work, _ = paths(config)
total = 0
denied = False
try:
    block = b'x' * (1024**2)
    for index in range(LIMIT // (20 * 1024**2) + 2):
        with open(work / ('quota-' + str(index)), 'wb', buffering=0) as output:
            for _ in range(20):
                try:
                    total += output.write(block)
                except OSError as error:
                    if error.errno != errno.ENOSPC:
                        raise
                    denied = True
                    break
        if denied:
            break
    if not denied or total >= LIMIT:
        raise RuntimeError('filesystem did not enforce hard quota')
    print(json.dumps({'hardLimitBytes': LIMIT, 'writtenBytes': total, 'enospc': denied}))
finally:
    expected = BASE / 'tasks' / str(config['groupId']) / config['taskId']
    if root != expected or root.resolve() != expected:
        raise RuntimeError('unsafe synthetic cleanup')
    release(root)
    shutil.rmtree(root)
