# Contributing to freebubbles

<img align="right" width="72" src="docs/assets/icon.webp" alt="Winged paper chat bubble">

You don't need an Apple account or a Mac to help. If a step in the [README](README.md) confused you, open an issue with the heading, what you expected, and where you got stuck. To fix the wording yourself, use GitHub's pencil button on the file and propose your edit.

Follow the [code of conduct](CODE_OF_CONDUCT.md). [Report security problems privately](SECURITY.md), not in issues or pull requests.

## Keep private data out of the project

Never commit Apple credentials, activation or verification codes, hardware identifiers, phone numbers, message content, or contacts. This includes screenshots, test data, terminal output, and commit history. Never post tokens, client configurations, databases, or session files. Use only invented test fixtures. Check the entire diff before pushing.

Apple sign-in and enrollment are maintainer-owned. Discuss changes with a maintainer before starting. Changes to this code require maintainer review. Don't run live sign-in or send a real message to test a contribution.

## Run the project

1. Install Git, [Node.js](https://nodejs.org/en/download) 24.13 or later with npm, and Python 3 on Linux or macOS. On Windows, use Ubuntu in WSL2. Python drives the interactive terminal tests.
2. Fork the repository if you don't have push access. Clone your fork using the URL under **Code**, then open the `freebubbles` folder in Terminal. If you have push access, use:

   ```sh
   git clone https://github.com/whyyagswhy/freebubbles.git
   cd freebubbles
   ```

3. Start a branch from the latest `main`. Choose a short, descriptive branch name.

   ```sh
   git switch -c docs/demo-example
   npm ci --ignore-scripts --no-audit --no-fund
   npm test
   ```

   `npm ci` installs the versions in the lockfile. Expect no failed tests. No global install, Apple credentials, or live engine is required.
4. Run your checkout rather than an installed copy:

   ```sh
   bin/freebubbles demo
   bin/freebubbles --mode demo search --query pears
   ```

   Expect a fictional picnic chat and a matching message. Keep `--mode demo` on practice commands. Without it, a signed-in installation defaults to live messages.

## Find the code

| Area | Start here |
| --- | --- |
| Command-line interface (CLI) | [Launcher](bin/freebubbles) and [arguments, help, and dispatch](src/cli.js) |
| Operations shared with assistants | [Tool names and input schemas](src/tools.js) and [providers for each data mode](src/provider.js) |
| Local database and imports | [Data and validation](src/data.js) |
| Model Context Protocol (MCP) | [Server](src/server.js), [OAuth](src/oauth.js), [grants](src/grants.js), and [owner review](src/review.mjs) |
| Linux services and installation | [Maintenance](src/maintenance.js), [installer](install.sh), and [release checks](PUBLISHING.md) |
| Live connection | [Engine interface](src/engine.js) and [engine sources](engine/) |
| Examples and help | [User guides](docs/), [agent instructions](llms.txt), and [skill](skills/freebubbles/SKILL.md) |

Use `isolate(t)` in [test/support.js](test/support.js) for a temporary home. For live-mode tests, `liveFixture(t)` sets up a fake account and [test/fake-engine.mjs](test/fake-engine.mjs) in that home. Call `cli('setup', '--no-contacts', '--no-history')` after the fixture. The helper runs `bin/freebubbles --json` and parses the result. See [the engine tests](test/engine.test.js).

## Add a command or tool

Match the surrounding JavaScript: ES modules, two spaces, single quotes, and no trailing semicolons. Validate input at the boundary. Return stable error codes without including raw input or engine output.

1. Start with a test for the result a user sees. Include invalid input and a mode or permission that must refuse the operation.
2. **For a terminal-only command**, follow the `doctor` branch inside `main()` in [src/cli.js](src/cli.js). Add any new option to the parser, update `help()`, check arguments with `expect()`, and use `print()` for structured output. Test the CLI with [test/first-run.test.js](test/first-run.test.js) or the closest command test.
3. **For a shared command and MCP tool**, follow `search` and `search_messages` in [src/tools.js](src/tools.js). Define a strict input shape, a unique tool name, and a provider method. Register reads with `read()` and reviewed actions with `proposal()`. Set a mode restriction when needed. The CLI and server both use this registry. Update CLI help and argument parsing too.
4. Check discovery and calls in [test/local.test.js](test/local.test.js). Test remote permissions in [test/remote.test.js](test/remote.test.js) if they change. Keep owner decisions in the terminal. Never let an MCP tool approve a proposal or open an arbitrary local path.
5. Run the relevant test file, then the whole suite. Update [the user guides](docs/) for any new behavior. Keep tests (including docs tests) compatible with unpacked source archives—avoid requiring `.git` metadata or files omitted by `scripts/package.py`.

   ```sh
   node --test test/local.test.js
   npm test
   ```

### Add an engine event or push kind

- For a received event, emit the frame in [engine/Daemon.kt](engine/Daemon.kt). Add a payload schema in [src/data.js](src/data.js) and a handler in [src/provider.js](src/provider.js) if the event changes stored state beyond the event log. Keep writes in the frame transaction, and acknowledge the event only after commit.
- For a push kind, add a registry row in [src/tools.js](src/tools.js), the provider action, and a daemon `push` case. Keep owner review in the provider when the action sends a message or modifies a conversation.
- Update [the fake engine](test/fake-engine.mjs). Add an [intake test](test/intake.test.js) that checks the result and, for received events, replay and acknowledgement.

## Open a pull request

Keep each change focused. Use a short commit subject such as `docs: explain the demo` or `fix(cli): reject an empty query`. Push your branch and open a pull request against `main`. Explain the user problem, what changed, and how you checked it. Link the issue if there is one. For a docs change, run the examples with invented data and check the links.

[Continuous integration](.github/workflows/ci.yml) runs on pull requests and pushes to `main`. It runs the Node 24 tests on Ubuntu x64, Ubuntu ARM64, and macOS. Ubuntu x64 also installs the packed CLI and runs `scripts/packaging.test.mjs`. A separate Linux job rebuilds the daemon with JDK 21, compares it byte for byte with `engine/daemon.jar`, and runs [test/HistoryTest.kt](test/HistoryTest.kt) against synthetic messages (`npm test` alone does not run the Kotlin test).

If you need to reproduce that build, follow [the release checks](PUBLISHING.md#check-the-release). Use `TZ=America/Toronto` exactly as CI does. A UTC build can write different ZIP timestamps. CI doesn't publish releases.
