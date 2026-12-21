# br0wser

`br0wser` gives agents named Chrome sessions that stay signed in, keep running between turns and threads, and work in headed windows behind yours without ever taking focus. [agent-browser](https://github.com/vercel-labs/agent-browser) does the page work: snapshots with element refs, clicks, typing, waits, tabs, screenshots, network and console.

```bash
br0wser start research
br0wser research -- open https://example.com
br0wser research -- snapshot -i
br0wser research -- click @e3
br0wser focus research    # bring it forward so you can sign in
```

## Install

```bash
npm install -g @albro3459/br0wser
br0wser install --skills agents
```

br0wser bundles a pinned agent-browser, so there's nothing else to install. It launches Google Chrome from `/Applications`. Launching needs macOS. On other platforms, `start --attach` works with a browser you started.

`install --skills` needs exactly one target:

- `agents`: Claude Code and Codex. Installs the skill at `~/.agents/skills/br0wser`, which Codex reads, and links `~/.claude/skills/br0wser` to it for Claude Code.
- `claude`: Claude Code only. Installs the skill at `~/.claude/skills/br0wser`.
- `codex`: Codex only. Installs the skill at `~/.agents/skills/br0wser`.

Each target removes br0wser from the skill folders it doesn't use, including the old Codex location `~/.codex/skills/br0wser`. Set `CLAUDE_CONFIG_DIR` or `CODEX_HOME` to use other Claude Code or Codex folders. br0wser doesn't create those folders. After an upgrade, br0wser updates the installed skill the next time it runs. Copies that br0wser 0.1 installed aren't updated, so run `install --skills` once after upgrading from 0.1.

The skill includes agent-browser's own docs, with every command written as `br0wser <session> -- <command>`. agent-browser's own skill isn't installed, since it tells agents to run `agent-browser` directly.

T3 Code tells agents to use its preview browser unless you ask for something else. To have agents pick br0wser for persistent, signed-in or background browsing, say so in your global or project instructions.

## Commands

```bash
br0wser start <name> [--user-data-dir <path>] [--browser <app>] [--attach <port>]
br0wser <name> -- <agent-browser command>
br0wser focus <name> [--page-url <fragment>]
br0wser list
br0wser stop <name>
br0wser install --skills <agents|claude|codex>
```

- `start` registers a session the first time and starts it. The profile defaults to `~/.br0wser/profiles/<name>`. `--user-data-dir` uses an existing Chrome profile folder instead, and `--attach` uses a browser that's already running with a debugging port. Options are saved, so later starts need only the name. `start` prints the session's CDP `endpoint`.
- `<name> -- <command>` runs agent-browser in the session and starts the session if it isn't running. It only works for names that were started once, so a typo can't open a blank profile.
- `focus` brings the agent's page forward for sign-in or MFA. It's the only command that takes focus.
- `list` shows each session's status, profile, Chrome pid and endpoint.
- `stop` quits Chrome so it saves cookies, and stops the relay. The profile keeps its logins, and the next `start` or command brings the session back.

See [the CLI reference](skills/br0wser/references/cli.md) and [workflows](skills/br0wser/references/workflows.md) for details.

## How it works

br0wser launches Chrome with `open -g -n`, which starts a separate instance without activating it. LaunchServices owns that Chrome, so it outlives the agent and command that started it. Chrome picks its own debugging port and writes it to the profile, so parallel starts never race for a port. Before reusing a browser, br0wser checks that its pid owns the profile's lock. A lock whose owner died is cleared.

Chrome still comes forward when a client asks it to, like agent-browser's `window new` and Playwright's `bringToFront`. Once Chrome has been in front, agent-browser's `tab new` and tab switches bring it forward too. So every client goes through a small relay in front of Chrome:

- New pages open as their own background windows
- `Page.bringToFront`, `Target.activateTarget`, `/json/activate` and `Browser.close` are answered without reaching Chrome
- Every page gets focus emulation, so pages a site opens in a shared window stay visible and fast
- Like Chrome, it only accepts local `Host` headers, refuses WebSocket upgrades that carry an `Origin`, and opens `/json/new` pages only for `PUT`. It also refuses any request a browser marks as coming from a web page, so web pages can't reach a signed-in session
- Clients need flattened CDP sessions, which Playwright, Puppeteer and agent-browser use. `Target.sendMessageToTarget` gets an error
- Its log never includes URLs, since pairing links are credentials

One case still takes focus: a page that opens a tab or window itself, like a `target=_blank` link, `window.open` or a sign-in popup. Chrome brings itself forward for those without any CDP call, so the relay can't stop it. The skill tells agents to open a link's URL with `open` or `tab new` instead of clicking it.

The relay keeps the same port across Chrome restarts. If it dies, the next br0wser command starts it again. If another program took its port, br0wser moves the relay to a free port and `start` prints the new endpoint. agent-browser runs in its own `br0wser` namespace, so its sessions don't mix with sessions you run with agent-browser directly.

br0wser launches Chrome with your keychain, so profiles keep their saved logins. agent-browser's own launch uses a mock keychain, which can't read cookies a real Chrome saved.

## Sign-in and handoff

On the Mac running br0wser, `br0wser focus <name>` brings the page forward. Sign in, then tell the agent to continue.

From T3 Code in a browser or on another machine, have the agent run `br0wser <name> -- dashboard start` and open `http://localhost:4848` in a T3 preview tab. agent-browser's dashboard streams the page and takes clicks and typing. Passkeys, file pickers and native menus don't stream, so those need `focus` on the Mac.

## Parallel sessions

Each session has its own Chrome and profile, so tests can run one session per slot:

```bash
for slot in 1 2 3 4 5; do br0wser start "app-$slot" & done; wait
```

Two sessions can't share a profile. Keep a signed-in profile per slot, or sign one in and copy its login with `state save` and `state load`.

## Playwright and other CDP clients

Connect to the `endpoint` that `br0wser start <name>` prints, never to Chrome's own port. The relay keeps the client's pages in the background and ignores `bringToFront` and `Browser.close`:

```js
const browser = await chromium.connectOverCDP("http://127.0.0.1:59063");
```

Run `br0wser start <name>` before each run. It starts Chrome or the relay if either stopped.

## Codex

Codex's default sandbox blocks local ports and Unix sockets, which br0wser, agent-browser and Playwright all need. br0wser commands fail there with `operation not permitted`, so agents have to run them outside the sandbox. Chrome and the relay keep running after that command ends.

## Debugger sessions

For a Chrome that VS Code or another debugger launched with `--remote-debugging-port=9222`:

```bash
br0wser start debug --attach 9222
br0wser debug -- tab list
```

br0wser never launches or quits that browser. Provide the [VsCodeDebugger-MCP](https://github.com/Albro3459/VsCodeDebugger-MCP) to your agent to run your VS Code launch configs. If a command stalls, check whether the debugger paused at a breakpoint.

## Upgrading from 0.1

0.2 replaces br0wser's page commands with agent-browser and its flags with named sessions:

| 0.1 | 0.2 |
| --- | --- |
| `br0wser profile create <name>` | `br0wser start <name>` creates the profile |
| `br0wser --profile <name> --chrome-port <port> --background open <url>` | `br0wser start <name>`, then `br0wser <name> -- open <url>` |
| `--user-data-dir <path> --chrome-port <port>` | `br0wser start <name> --user-data-dir <path>` once |
| `info` | `br0wser <name> -- tab list` |
| `goto <url>` | `br0wser <name> -- open <url>` |
| `click-text <text>` | `br0wser <name> -- find text "<text>" click` |
| `click-selector <css>` | `br0wser <name> -- click <css>` |
| `fill-selector <css> <text>` | `br0wser <name> -- fill <css> <text>` |
| `screenshot [file]` | `br0wser <name> -- screenshot [path]` |
| `eval <expression>` | `br0wser <name> -- eval <expression>` |
| `--page-url <fragment> focus` | `br0wser focus <name> --page-url <fragment>` |
| `--chrome-port 9222 info` on a debugger's Chrome | `br0wser start debug --attach 9222`, then `br0wser debug -- tab list` |

Run `br0wser install --skills <agents|claude|codex>` once after upgrading, since 0.1's skill copies don't update on their own.

Profiles under `~/.br0wser/profiles` keep working: `br0wser start <name>` uses `~/.br0wser/profiles/<name>`. If a Chrome that 0.1 launched is still running on the profile, `start` adopts it.

0.1 launched Playwright's Chromium unless `BROWSER_CHROME_PATH` was set, and 0.2 ignores that variable. Google Chrome can't read cookies that Chromium saved, so a profile Chromium used needs a new sign-in, or `start <name> --browser <path to Chromium.app>` to keep using Chromium.

br0wser no longer depends on Playwright or falls back to Playwright's Chromium. Scripts that loaded Playwright from br0wser's install need their own `playwright-core`, and should connect to the session's `endpoint`.

## Development

```bash
npm test               # CLI, relay, skill install and docs
npm run test:browser   # real Chrome in the background. Needs an unlocked macOS desktop, and never takes focus
npm run test:focus     # brings Chrome forward on purpose. Run it while you're away from the keyboard
npm run docs:sync      # regenerate agent-browser's docs in the skill
```

agent-browser is pinned to an exact version. After bumping it, run `npm run docs:sync` and all three test suites, since the focus behavior depends on how agent-browser drives Chrome.
