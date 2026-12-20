import os
import pty
import sqlite3
import sys

reviewer, store, action = sys.argv[1:]
pid, tty = pty.fork()
if not pid:
    os.execlp("node", "node", reviewer, "--mode", "demo")

output = b""
selected = answered = False
while True:
    try:
        chunk = os.read(tty, 4096)
    except OSError:
        break
    if not chunk:
        break
    output += chunk
    if not selected and b"to select one, or press Enter to cancel:" in output:
        os.write(tty, b"aaaaaaaaaaaaaaaa\n")
        selected = True
    if not answered and b"to approve, or press Enter to cancel:" in output:
        if action in {"delay", "mutate"}:
            with sqlite3.connect(store) as db:
                if action == "delay":
                    db.execute("UPDATE consents SET expires=1")
                else:
                    db.execute("UPDATE consents SET details='{}'")
        answer = {"cancel": b"", "mismatch": b"bad"}.get(action, b"aaaaaaaaaaaaaaaa")
        os.write(tty, answer + b"\n")
        answered = True
print(output.decode())
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
