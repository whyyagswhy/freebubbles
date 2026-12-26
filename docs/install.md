# Install by hand

An agent can do this for you. See [Start](../README.md#start).

## What you need

- **A Mac, for one step.** A borrowed Mac is fine if its owner agrees. It must be a real Mac, not a virtual machine. It can stay off afterwards.
- **The Linux machine that will run it.** It stays on. It needs Ubuntu, Debian or Arch, on x64 or ARM64.
- **Your Apple ID,** with a trusted Apple device nearby for the sign-in code.

## Install

1. On the Linux machine, install freebubbles. The script adds its own Node.js if yours is missing or too old. Then open a new terminal:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash
   ```

2. On the Mac, get the activation code. The command also copies it. Move it to the Linux machine privately, for example with a password manager:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code
   ```

   If a window offers Command Line Tools, choose **Install**, wait, and run the same command again.

3. On the Linux machine, run setup:

   ```sh
   freebubbles setup
   ```

   It asks for these, in order:

   - Access for your agent on this machine. Choose **Read and send without asking** (`send`) once for autonomous sending. Press Enter for `ask`, which requires you to approve each write with `freebubbles approve` in your terminal. Choose `read` for read-only access. The same choice covers reactions, typing, and marking chats as read.
   - The code from the Mac.
   - Your Apple ID, password and the six-digit code.
   - The passcode that unlocks one of your Apple devices, for old messages. Press Enter to go without them.

   Setup then starts the background service, imports your contacts and adds freebubbles to your agent. If it stops, run it again. It continues from there.

4. Restart your agent and check the connection. `next` names the next step, if there is one:

   ```sh
   freebubbles status
   ```

For another MCP client on the same machine, register `freebubbles mcp` with no extra flags. You don't need `freebubbles serve`.

## Other install methods

Use one method per machine.

| Method | Install | Update |
| --- | --- | --- |
| Script, follows `main` | The command in step 1 | `freebubbles update` |
| npm | `npm install -g --ignore-scripts freebubbles` | `npm install -g --ignore-scripts freebubbles@latest` |
| Homebrew | `brew install --formula whyyagswhy/tap/freebubbles` | `brew upgrade freebubbles` |
| Release archive | Download `freebubbles-VERSION.tar.gz` from the [latest release](https://github.com/whyyagswhy/freebubbles/releases/latest) | Download the next release |

Check the archive's SHA-256 against the entry for its version in [Published releases](https://github.com/whyyagswhy/freebubbles/blob/main/PUBLISHING.md#published-releases). Unpack the archive, run `npm ci --omit=dev --ignore-scripts` inside, and link `bin/freebubbles` into your `PATH`.

npm, Homebrew and the archive need Node.js 24.13 or newer. After an npm, Homebrew or archive update, run `freebubbles update` to update the engine too. Running `freebubbles update` from the updated CLI also refreshes an existing service unit. With the script install, `freebubbles update --auto` checks once a day and `--no-auto` stops that.

Windows works through Ubuntu on WSL2. It is experimental, and messages stop when WSL shuts down.
