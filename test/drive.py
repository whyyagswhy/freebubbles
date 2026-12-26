import json
import os
import pty
import sys

steps = json.loads(sys.argv[1])
pid, terminal = pty.fork()
if not pid:
    os.execvp(sys.argv[2], sys.argv[2:])

seen = b""
start = 0
while True:
    try:
        chunk = os.read(terminal, 4096)
    except OSError:
        break
    if not chunk:
        break
    seen += chunk
    if steps:
        at = seen.find(steps[0][0].encode(), start)
        if at >= 0:
            start = at + len(steps[0][0])
            answer = steps.pop(0)[1]
            os.write(terminal, b"\x04" if answer is None else (answer + "\n").encode())
print(seen.decode())
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
sys.exit(code if not steps else 99)
