import os
import pwd
import re
import resource
import signal
import socket
import struct
import subprocess
import sys


SOCKET = '/run/wallet-signer-vault/unlock.sock'
SUBSYSTEM = '/usr/bin/false conet-vault-unlock-v1'
READY = re.compile(rb'WVU1 READY ([0-9a-f]{64}) ([0-9a-f]{32}) ([1-9][0-9]{0,9})\n')
HEADER = re.compile(rb'WVU1 UNLOCK ([0-9a-f]{64}) ([0-9a-f]{32}) ([1-9][0-9]{0,3})\n')
OUTCOME = re.compile(rb'WVU1 RESULT (UNLOCKED|ALREADY|DENIED|UNAVAILABLE|UNKNOWN)\n')


def unit_identity():
    result = subprocess.run(
        ['/usr/bin/systemctl', 'show', 'wallet-signer.service', '--no-pager',
         '--property=MainPID,InvocationID,ActiveState,SubState'],
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3, check=True,
    )
    if len(result.stdout) > 512:
        raise ValueError('identity')
    rows = result.stdout.splitlines()
    if len(rows) != 4:
        raise ValueError('identity')
    props = dict(row.split(b'=', 1) for row in rows)
    if props[b'ActiveState'] != b'active' or props[b'SubState'] != b'running':
        raise ValueError('identity')
    pid = props[b'MainPID']
    invocation = props[b'InvocationID']
    if not re.fullmatch(rb'[1-9][0-9]{0,9}', pid) or not re.fullmatch(rb'[0-9a-f]{32}', invocation):
        raise ValueError('identity')
    return pid, invocation


def receive_exact(source, size):
    payload = bytearray(size)
    view = memoryview(payload)
    received = 0
    try:
        while received < size:
            count = source.readinto(view[received:])
            if not count:
                raise ValueError('frame')
            received += count
        if source.read(1):
            raise ValueError('trailing frame')
        return payload
    except BaseException:
        view[:] = bytes(size)
        raise
    finally:
        view.release()


def raise_timeout():
    raise TimeoutError('frame deadline')


def main():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if os.environ.get('SSH_ORIGINAL_COMMAND') != SUBSYSTEM or os.getuid() != pwd.getpwnam('wsunlock').pw_uid:
        return 1
    sent = False
    try:
        pid, invocation = unit_identity()
        signer = pwd.getpwnam('walletsigner').pw_uid
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as channel:
            channel.settimeout(15)
            channel.connect(SOCKET)
            size = struct.calcsize('3i')
            peer_pid, peer_uid, _ = struct.unpack('3i', channel.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, size))
            if peer_pid != int(pid) or peer_uid != signer:
                raise ValueError('peer')
            with channel.makefile('rb', buffering=0) as replies:
                line = replies.readline(193)
                ready = READY.fullmatch(line)
                if not ready or ready[2] != invocation or ready[3] != pid:
                    raise ValueError('challenge')
                sys.stdout.buffer.write(line)
                sys.stdout.buffer.flush()
                # The listener also has a fixed independent challenge deadline; the
                # relay exits when the originating SSH peer leaves or times out.
                signal.signal(signal.SIGALRM, lambda *_: raise_timeout())
                signal.alarm(43)
                try:
                    stdin = sys.stdin.buffer.raw
                    request = stdin.readline(193)
                    header = HEADER.fullmatch(request)
                    if not header or header[1] != ready[1] or header[2] != invocation or int(header[3]) > 1024:
                        raise ValueError('frame')
                    payload = receive_exact(stdin, int(header[3]))
                finally:
                    signal.alarm(0)
                try:
                    if unit_identity() != (pid, invocation):
                        raise ValueError('identity')
                    sent = True
                    channel.sendall(request)
                    channel.sendall(payload)
                    channel.shutdown(socket.SHUT_WR)
                finally:
                    payload[:] = bytes(len(payload))
                channel.settimeout(22)
                outcome = replies.readline(40)
                if not OUTCOME.fullmatch(outcome):
                    raise ValueError('outcome')
                if unit_identity() != (pid, invocation):
                    raise ValueError('identity')
                sys.stdout.buffer.write(outcome)
                sys.stdout.buffer.flush()
                return 0
    except (KeyError, OSError, ValueError, subprocess.SubprocessError):
        sys.stdout.buffer.write(b'WVU1 RESULT UNKNOWN\n' if sent else b'WVU1 RESULT UNAVAILABLE\n')
        sys.stdout.buffer.flush()
        return 1


if __name__ == '__main__':
    sys.exit(main())
