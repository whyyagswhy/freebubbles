import os
import pty
import sys

command, request_id, answer, *options = sys.argv[1:]
pid, terminal = pty.fork()
if not pid:
    if command == "send":
        args = ["freebubbles", command, "--request-id", request_id, *options]
    elif command == "remote":
        args = ["freebubbles", command, request_id, *options]
    elif options:
        args = ["freebubbles", command, *options]
    else:
        args = ["freebubbles", "--mode", "demo", command]
    if command not in ("remote", "send"):
        args.append(request_id)
    os.execv("bin/freebubbles", args)

review = b""
while True:
    try:
        chunk = os.read(terminal, 4096)
    except OSError:
        break
    if not chunk:
        break
    review += chunk
    if any(prompt in review for prompt in (b"press Enter to cancel:", b"Enter means", b"[y/N]")) and answer is not None:
        os.write(terminal, (answer + "\n").encode())
        answer = None
print(review.decode())
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
