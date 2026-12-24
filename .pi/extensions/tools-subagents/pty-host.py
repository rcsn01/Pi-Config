"""Runs a command in a new pseudo-terminal, using only the standard library.

usage: pty-host.py ROWS COLUMNS COMMAND [ARG...]

stdin and stdout carry the terminal's raw input and output. fd 5 takes
"ROWS COLUMNS" lines. fds 3 and 4 pass through to the command. Closing stdin
hangs the terminal up, so the command cannot outlive the process that started it.
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

PASSED = (3, 4)
SIZES = 5


def resize(fd, rows, columns):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def write(fd, data):
    while data:
        data = data[os.write(fd, data):]


def main():
    rows, columns, command = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    # An unused fd arrives closed. Fill it, or the terminal would take its number.
    for fd in PASSED:
        try:
            os.fstat(fd)
        except OSError:
            os.set_inheritable(os.open(os.devnull, os.O_RDWR), True)
    pid, terminal = pty.fork()
    if pid == 0:
        os.close(SIZES)
        resize(0, rows, columns)
        os.execvp(command[0], command)
    for fd in PASSED:
        os.close(fd)

    def forward(number, _frame):
        try:
            os.kill(pid, number)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, forward)
    sources, sizes = [terminal, 0, SIZES], b""
    while True:
        ready, _, _ = select.select(sources, [], [])
        if terminal in ready:
            try:
                data = os.read(terminal, 65536)
            except OSError:
                data = b""
            if not data:
                break
            try:
                write(1, data)
            except OSError:
                break
        if 0 in ready:
            data = os.read(0, 65536)
            if data:
                write(terminal, data)
            else:
                forward(signal.SIGHUP, None)
                sources.remove(0)
        if SIZES in ready:
            data = os.read(SIZES, 4096)
            if not data:
                sources.remove(SIZES)
            *lines, sizes = (sizes + data).split(b"\n")
            for line in lines:
                resize(terminal, *map(int, line.split()))
    os.close(terminal)
    _, status = os.waitpid(pid, 0)
    sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))


main()
