# Install by hand

An agent can do this for you. See [Set it up](../README.md#set-it-up).

## What you need

- **A Mac for one step.** It must be a real Mac, not a virtual machine. You can borrow one with permission. Your friend keeps using iMessage, and you sign in on Linux, not on their Mac. OpenBubbles, which makes the messaging engine, says [up to 20 people can share one Mac](https://openbubbles.app/docs/faq.html#what-if-i-do-not-have-access-to-a-mac). Apple will see your Linux machine as that Mac. You do not need the Mac again after setup.
- **A Linux machine that stays on.** Ubuntu, Debian or Arch, on x64 or ARM64.
- **Your Apple ID,** and an iPhone or another Apple device that shows the sign-in code.

## Install

1. On the Linux machine, install freebubbles. The script adds its own Node.js if yours is missing or too old.

   ```sh
   curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash
   ```

   At the end, it prints a message for the owner. That is you, and steps 2 and 3 cover it.
   If setup fails, copy the command after `Next:` into the same terminal. Keep any backslashes before spaces.

2. On the Mac, open Terminal and get the code. The command prints the code and copies it.

   ```sh
   curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code
   ```

   If a window offers Command Line Tools, choose **Install**, wait, and run the same command again.

   Keep the code private. If someone uses it for spam, Apple can block that Mac. If you use `ssh` from the Mac to the Linux machine, you can paste it there in step 3. Otherwise, move it with a password manager.

3. On the Linux machine, open a new terminal and run setup:

   ```sh
   freebubbles setup
   ```

   It asks for these, in order:

   - What your agent may do. Type `send` to let it read and send without asking you. Press Enter for `ask`, and it waits until you approve each text with `freebubbles approve`. Type `read` for reading only. The choice also covers reactions, typing and marking chats as read.
   - The code from the Mac. Like your password, it stays hidden when you paste it. Setup then says `Code received.`
   - Your Apple ID, your password and the six-digit code from your Apple device.
   - The passcode that unlocks one of your Apple devices, for old messages. Press Enter to go without them.

   Setup then starts the background service, imports your contacts and adds freebubbles to your agent. If it cannot start the service, it says so and gives you the command that receives messages instead.

4. Restart your agent and check the connection. `next` names the next step, if there is one.

   ```sh
   freebubbles status
   ```

`Last live message` shows the time of the newest message that someone else sent you and that arrived live. `connected` alone means that this machine is signed in. You do not need to send yourself a test. Wait for the next text from someone, and run `freebubbles status` again.

Old messages arrive in the background.

For another MCP client on the same machine, register the command `freebubbles mcp`.

## Fix a problem

Run `freebubbles status` first. It names the next step.

| Problem | Fix |
| --- | --- |
| `freebubbles: command not found` | Open a new terminal. |
| The Mac asks for Command Line Tools | Choose **Install**, wait, then run the same command again. |
| An update stopped halfway and `freebubbles` no longer runs | Run the install command in [step 1](#install) again. Your messages and sign-in stay. |
| Setup or `status` prints `wait --follow` without `setsid` | Run the command in a separate terminal and keep it open. Messages stop when the command exits. Run it again when you start a new session. |
| Setup stopped halfway | Run `freebubbles setup` again. It continues from there. |
| Setup or `status` says that no messages arrive | Do what it says. Without systemd, run the `setsid` command it prints, and run it again after each restart of the machine. |
| The service cannot start with the nvm default | The service follows the `nvm` default, not `nvm use` in your shell. Check `nvm exec default node --version` (24.13 or newer). For npm installs, install freebubbles under that version too. Then retry `freebubbles service install`. |
| Old messages are missing | They can take hours. `history_next` in `freebubbles status` says if you need to do something. |
| A send stopped before it went out | Run `freebubbles request ID` before you send it again. |

## Other install methods

Use one method per machine.

| Method | Install | Update |
| --- | --- | --- |
| Script, follows `main` | The command in step 1 | `freebubbles update` |
| npm | `npm install -g --ignore-scripts freebubbles` | `npm install -g --ignore-scripts freebubbles@latest` |
| Homebrew | `brew install --formula whyyagswhy/tap/freebubbles` | `brew upgrade freebubbles` |
| Release archive | Download `freebubbles-VERSION.tar.gz` from the [latest release](https://github.com/whyyagswhy/freebubbles/releases/latest) | Download the next release |

Check the archive's SHA-256 against the entry for its version in [Published releases](https://github.com/whyyagswhy/freebubbles/blob/main/PUBLISHING.md#published-releases). Unpack the archive, run `npm ci --omit=dev --ignore-scripts` inside, and link `bin/freebubbles` into your `PATH`.

npm, Homebrew and the archive need Node.js 24.13 or newer. After an npm, Homebrew or archive update, run `freebubbles update` to update the engine too. Running `freebubbles update` from the updated CLI also refreshes an existing service unit. With the script install, `freebubbles update --auto` checks once a day and `--no-auto` stops that. If an update was cut off before it restarted the background service, the next daily check does that. If it was cut off while it replaced the engine, the next update, `freebubbles setup` or start of the background service puts the old engine back.

## Windows

freebubbles does not run on Windows itself. It can run in Ubuntu on WSL2, but that is experimental, and messages stop when WSL shuts down. Use a Linux machine that stays on if you can. In WSL2, follow the steps above inside Ubuntu, with systemd turned on. You still need a Mac for one step.
