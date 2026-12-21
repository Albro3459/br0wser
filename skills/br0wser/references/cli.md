# CLI reference

```bash
br0wser start <session> [--user-data-dir <path>] [--browser <app>] [--attach <port>]
br0wser <session> -- <agent-browser command>
br0wser focus <session> [--page-url <fragment>]
br0wser list
br0wser stop <session>
br0wser install --skills <agents|claude|codex>
br0wser --help
br0wser --version
```

Session names have up to 32 lowercase letters, digits, hyphens or underscores, and start with a letter or digit. br0wser's command names can't be session names.

## start

Registers the session the first time, then starts whatever isn't running: Chrome, then the relay in front of it. Starting a running session changes nothing and prints the same endpoint.

- `--user-data-dir <path>`: the Chrome profile folder. Defaults to `~/.br0wser/profiles/<session>`
- `--browser <app>`: the Chrome app to launch, as an `.app` folder or the executable inside it. Defaults to `/Applications/Google Chrome.app`
- `--attach <port>`: use a browser that's already running with this debugging port, like one a debugger started. br0wser never launches or quits it, and its pages keep their real focus

Options are saved with the session, so later starts need only the name. To change them, stop the session and start it again with the new options. Two sessions can't share a profile folder. Chrome doesn't open a debugging port on its own default profile folder, so to reuse the logins in it, quit Chrome, copy the folder and pass the copy.

Output:

```text
session=research
status=started
endpoint=http://127.0.0.1:59063
profile=/Users/you/.br0wser/profiles/research
chrome-pid=94075
```

`status` is `started` when br0wser launched Chrome, `running` when it was already up, and `adopted` when br0wser found a Chrome with a debugging port already using the profile. `endpoint` is the relay. CDP clients connect there.

br0wser launches Chrome with `open -g -n` on macOS, so Chrome doesn't take focus and outlives the command and agent that started it. Chrome picks its own debugging port. The relay keeps its port across restarts, unless another program takes it. Then br0wser moves the relay to a free port and prints the new endpoint.

## The agent-browser passthrough

`br0wser <session> -- <command>` runs the bundled agent-browser in the session. Everything after `--` goes to agent-browser, so every agent-browser command works. See [agent-browser/commands.md](agent-browser/commands.md).

The session must have been started once. If it isn't running, br0wser starts it first. It refuses options and commands that would leave the session's browser: `--session`, `--namespace`, `--cdp`, `--auto-connect`, `-p`/`--provider`, `--engine`, `--headed`, `--profile`, `--restore`, `--session-name`, `connect`, `inspect`, `install`, `upgrade`, `window new` and `close --all`. `batch` needs its commands as arguments, since br0wser can't check commands piped on stdin.

The exit code is agent-browser's.

## focus

Brings a page and its window forward so the user can sign in or take over. It's the only command that takes focus. Without `--page-url` it picks the tab agent-browser is working in.

## list

One line per session with its status, profile, Chrome pid, endpoint and whether its relay is up. `status` is `running`, `stopped`, `attached`, `busy` when another Chrome, like the user's own, has the profile open without a debugging port, or `unknown` with an `error` field when br0wser can't read the profile's lock. Values with spaces are quoted.

## stop

Ends the session's agent-browser daemon, quits Chrome so it saves cookies, and stops the relay. The registration and profile stay, so `start` brings the session back signed in. On an `--attach` session it leaves the browser running.

## install --skills

Installs this skill. `agents` installs `~/.agents/skills/br0wser` and links `~/.claude/skills/br0wser` to it, `claude` installs only `~/.claude/skills/br0wser`, and `codex` installs only `~/.agents/skills/br0wser`. Each target removes br0wser from the skill folders it doesn't use. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` change the Claude Code and Codex folders.

After an upgrade, br0wser updates the installed skill the next time it runs. Copies installed by br0wser 0.1 aren't updated, so run `install --skills` again once after upgrading from 0.1.

## Files

- `~/.br0wser/sessions/<session>.json`: the registration and the running Chrome's pid and port
- `~/.br0wser/sessions/<session>.relay.log`: relay log, without URLs
- `~/.br0wser/profiles/<session>`: the default profile
