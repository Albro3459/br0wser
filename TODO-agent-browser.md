# Background browser sessions on agent-browser

br0wser becomes a session manager for headed Chrome that never takes focus. agent-browser does every page action underneath. br0wser stops wrapping page commands and keeps only what agent-browser can't do.

## What it has to support

- CodeWarp testing, including 5 to 10 browser tests at once, each with its own signed-in session
- Fantasy football sessions that stay signed in to ESPN for weeks
- Logins that survive browser restarts
- Sessions that outlive a turn or a thread, so any thread can return to the same browser by name
- The user can take over the browser locally, or through a T3 preview tab from the desktop app or the web
- Headed browsers that never take focus. Headless isn't enough for the CodeWarp bench, and a window that jumps forward every 30 seconds makes the machine unusable

## Design

### Commands

- `start <name>` registers a session the first time and launches headed Chrome in the background with its relay. The profile defaults to `~/.br0wser/profiles/<name>`. An option points at an existing data folder, like the ESPN profile. If the session is already running, it prints the same endpoints
- `<name> -- <agent-browser args>` runs the bundled agent-browser with `--session <name> --cdp <relay port>` filled in. It starts a registered session that isn't running, and fails for a name that was never registered, so a typo can't open a blank profile. br0wser doesn't parse agent-browser's commands, so new agent-browser commands work without br0wser changes
- `focus <name>` brings the session's window forward for sign-in or MFA
- `list` shows each session's name, profile, ports, pid and whether it's running
- `stop <name>` quits Chrome with `Browser.close` sent straight to Chrome, so cookies flush, then stops the relay and closes the agent-browser session. The registration stays
- `install --skills <agents|claude|codex>` installs the skill

The page commands go away: `info`, `goto`, `click-text`, `click-selector`, `fill-selector`, `screenshot`, `eval`. agent-browser covers all of them plus snapshots with refs, waits, key presses, uploads, network and console logs.

### Launch

Keep the tested background launch: `open -g -n -a <Chrome app> --args ...` with the background rendering flags, the first page created with `Target.createTarget` using `newWindow` and `background`, and the profile ownership check against Chrome's `SingletonLock`. br0wser launches Chrome with the real keychain, so the existing ESPN profile keeps its logins. agent-browser's own launch uses a mock keychain and would lose them.

Registry in `~/.br0wser/sessions/<name>.json`, so callers pass only a name:

- Durable config: profile folder, browser app and a fixed relay port. `stop` keeps it. Clients always use the relay port, so Chrome's own port can change on every launch
- Runtime state: Chrome pid and debugging port, rewritten on every launch
- Chrome launches with `--remote-debugging-port=0`, and br0wser reads the port from `DevToolsActivePort` in the profile folder. Parallel starts can't race for a port, and a port is never reported for the wrong browser, like VS Code's debug Chrome on 9222
- A per-name lock file covers `start`, and registry writes go through a temp file and rename
- Every reuse runs the existing check that the browser's pid owns the profile's `SingletonLock`. A lock whose pid is dead counts as stale instead of an error that asks the user to delete files
- Google Chrome by default, set in the registry per session. No fallback to Playwright's Chromium, whose keychain key can't read Chrome's cookies
- Agent sessions share Google Chrome's bundle id with the user's Chrome. A link opened from another app while the user's Chrome is closed may land in an agent session. Accepted, since links follow the user's Chrome while it's open
- Launch turns off Memory Saver, so Chrome never discards an agent's tab. Try the Local State pref `performance_tuning.high_efficiency_mode.state: 0` first

Chrome is started by `open`, not by an agent, so it outlives turns, threads and agent-browser daemon restarts.

### Relay

A small local proxy in front of each browser's debugging port. Every tool connects to the relay, never to Chrome directly. It passes frames through untouched and parses only the ones that name a method it changes:

- `Target.createTarget`: adds `newWindow: true` and `background: true`, so every new page opens as its own window behind the user's windows. Skips `newWindow` when the call sets `hidden`, which agent-browser's `state save` does
- `Page.bringToFront` and `Target.activateTarget`: answers with an empty result and never forwards them
- `Browser.close`: answers without forwarding, so no client can kill a persistent session
- HTTP `/json/activate/<id>`: answers without forwarding. `/json/new` creates the page the same way as `Target.createTarget`

Each new page gets its own window so it stays visible to Chrome. Only agents use these browsers, so the extra windows don't matter. A background tab in an existing window reports `hidden`, and a click there took about 6 seconds. Tabs a page opens itself (`target=_blank`, `window.open`) still land in the opener's window and hide it. A `window.open` with popup features, like an OAuth popup, gets its own window. The relay keeps its own connection to the browser, watches for page targets that share a window, and turns on `Emulation.setFocusEmulationEnabled` for them. That one call is all agent-browser's `tab keep live` does.

Safety and upkeep:

- Rejects HTTP requests and upgrades whose `Host` isn't `127.0.0.1` or `localhost` on the relay port, and upgrades that carry an `Origin`. Chrome does both on its own port, and a relay that skipped them would let a web page reach a signed-in session
- Handles a down Chrome or a malformed frame without crashing
- Logs no URLs or params, since pairing links are credentials
- The passthrough health-checks the relay and respawns it on its registered port under a lock, so ten parallel commands start one relay. agent-browser redials a dropped socket. Playwright clients don't go through the passthrough, so they run `br0wser start <name>` first, which does the same check
- A respawned relay reads the current targets and turns focus emulation back on, since emulation ends with the connection that set it
- Relays are child processes, unlike Chrome, which launchd owns. If a sandboxed agent command (Codex) can't listen or kills the relay when it exits, run relays under launchd instead

The relay works for any CDP client that uses flattened sessions, so Playwright scripts like the CodeWarp bench and the ESPN capture script get the same guarantee.

### agent-browser

- An exact-version dependency of br0wser. Bump it on purpose and rerun the focus tests on every bump
- The passthrough sets `AGENT_BROWSER_NAMESPACE=br0wser` and refuses arguments that would leave the session's browser: `--auto-connect`, `--cdp`, `--provider`, `--engine`, `--headed`, `--profile`, `connect`, `window new` (an empty isolated context with no logins), `inspect`, `install`, `upgrade` and `close --all`
- `close` on an attached session is safe. agent-browser sends `Browser.close` only to browsers it launched
- Unix socket paths max out at 103 bytes, so session names stay short and br0wser never sets a long `AGENT_BROWSER_SOCKET_DIR`
- The dashboard (`agent-browser dashboard start`, port 4848) shows every session's live viewport and accepts clicks and typing. Opened in a T3 preview tab, it gives the user the agent's browser from the desktop app or the web

### Skills

- One `br0wser` skill with references. Several skills would compete to trigger, and references load only when needed
- The skill covers when to use br0wser and when to use T3 preview, starting and reusing sessions, background rules, sign-in handoff (`focus` locally, the dashboard in T3 preview), keeping logins, parallel test sessions, and browsers started by a debugger
- T3 tells agents to use its preview browser unless the user asks otherwise, and a skill description can't outweigh that. A line in the global or project instructions that names br0wser for persistent, background and signed-in browsing counts as the user asking
- Install copies agent-browser's `skill-data/core` references from the pinned dependency into `references/agent-browser/`. It rewrites `agent-browser <command>` to `br0wser <name> -- <command>` and drops the sections that conflict with br0wser: installing, sessions, profiles, connecting and closing. agent-browser's own skill isn't installed, since it tells agents to run `agent-browser` directly and skip the relay
- Install copies the skill to `~/.agents/skills/br0wser` and links `~/.claude/skills/br0wser` to it. Global installs live under a folder with a random id that may change on upgrade, so linking into the package could break. br0wser recopies the skill when the installed copy's version is behind, through a temp folder and a rename, since several agents may trigger it at once
- Agents reuse the session's current page with `open <url>` and open another page only when they need two at once. Every new page is a window, so they close the pages they opened when they're done
- Agents decide whether to `stop` a session when they finish. The profile keeps the login either way
- Sign-ins that need native UI, like passkeys, file pickers or `<select>` menus, use `focus` locally. The dashboard only streams page pixels
- Project skills stay in their projects and name the br0wser session they use: ESPN in FantasyFootball, CodeWarp testing in CodeWarp

### Parallel tests and auth

- One session name per test slot (`codewarp-1` to `codewarp-8`), each with its own Chrome and profile. Two browsers can't share one profile
- CodeWarp sessions sign in with a pairing link from `t3 auth pairing create`, since each dev server keeps its own auth state
- Other apps load a saved login file with agent-browser's `state load`, or keep a profile per slot that stays signed in between runs

## Focus test results

Run on December 21, 2026, macOS 27.2.1, agent-browser 0.45.1, Google Chrome stable. Chrome was launched with br0wser's `--background` mode unless noted. A sampler read the frontmost app every ~100 ms while the user kept working in other apps.

| Setup | Took focus |
| --- | --- |
| br0wser background launch, 6 runs | Never |
| agent-browser attached directly, Chrome never in front before: open, snapshot, fill, click, eval, screenshot, `tab new`, tab switch | Never |
| agent-browser attached directly: `window new` | Yes, and Chrome stayed in front |
| agent-browser attached directly, after Chrome had been in front once: `tab new`, tab switch | Yes |
| br0wser `focus` (control) | Yes, as intended |
| Through the relay, same Chrome after it had been in front: `tab new`, `window new`, tab switch, fill, click | Never |
| 5 sessions in parallel through relays, each with `tab new` and a switch back | Never, and every session kept its own page state |
| agent-browser launching its own headed Chrome | Yes, for the whole run |

Other findings:

- agent-browser sends `Target.createTarget` without `background` on `tab new` and `Page.bringToFront` on tab switches. Upstream has five open PRs for this and none merged
- The dashboard streamed a covered background window, worked inside a T3 preview tab, and typing there reached the page without bringing Chrome forward
- agent-browser prints `launched browser` when it attaches over `--cdp`, even though it launched nothing
- Pages in background windows reported `focus=true`. agent-browser doesn't turn on focus emulation for its sessions, so this is Chrome's own behaviour and nothing guarantees it. `test:focus` asserts it so a Chrome or agent-browser bump that changes it gets caught

What these runs don't prove yet:

- The sampler saw only the frontmost app, about 10 times a second. A shorter flash or a window ordered above the user's without activating the app would slip through
- The 5 sessions launched one at a time, so concurrent `start` is untested
- No Playwright client went through the relay
- No page-initiated opens: `target=_blank`, `window.open` or an OAuth popup

Rerun after the build with `test:browser`, `test:focus` and step-by-step scripts on the same Mac:

| Setup | Took focus |
| --- | --- |
| 5 concurrent `start`s, plus a second `start` of one of them | Never |
| Playwright through the relay: `newPage`, `goto`, `bringToFront`, click, `/json/new`, before and after a handoff | Never |
| Through the relay after a handoff: `tab new`, tab switches, fill, click | Never |
| Clicking a `target=_blank` link, a `window.open` button or a popup button, before any handoff | Yes, every time |

Chrome shows the window for a tab or window a page opens itself, so no CDP call is involved and the relay can't stop it. The user chose to document it, and the skill tells agents to open a link's URL with `open` or `tab new` instead of clicking it. Intercepting those opens with an injected script would cost pages their `window.opener` and break OAuth popups that report back to it.

## TODO

- [x] Fable reviews this plan. Resolve real objections before implementation
- [x] Session registry with `start`, `list`, `stop` and `focus`, a per-name lock, dynamic ports from `DevToolsActivePort`, and stale lock handling
- [x] Relay in its own module with the rewrites, Host and Origin checks, focus emulation for shared-window tabs, and respawn from the passthrough
- [x] `<name> -- <args>` passthrough to the pinned agent-browser with the namespace and denylist
- [x] Remove the page commands and their docs, with migration notes for the ESPN skill and the CodeWarp bench
- [x] Rewrite the skill and references. Install copies and rewrites agent-browser's references and recopies when the version changes
- [x] Focus tests: relay rewrites, `window new` and `tab new` after a handoff, concurrent `start` of 5 sessions, a Playwright client through the relay, `target=_blank`, `window.open`, an OAuth-style popup, `document.hasFocus()` in a background window, and relay respawn. Keep `test:browser` passive and put intentional focus checks in `test:focus`
- [x] Decide how to handle pages a site opens itself, which bring Chrome forward. Documented as a limit: the skill tells agents to open a link's URL with `open` or `tab new` instead of clicking it. The page-opened checks moved to `test:focus`
- [x] Run `test:browser` and `test:focus` on an unlocked desktop. All 7 passive tests and both focus tests pass
- [x] Run the relay from a sandboxed Codex command once. Fall back to launchd if it can't listen or gets killed
- [x] CLI tests for the registry, passthrough and skill install
- [x] Update README
- [x] Bump the version to 0.2.0 and check `br0wser --version`. Publishing is a remote action, so ask first
- [ ] After the release: the user adds the br0wser line to their global or project instructions. br0wser's PR doesn't touch them
- [ ] After the release: FantasyFootball and CodeWarp move to the new commands. See the follow-up notes below. br0wser's PR doesn't touch those repos

## How the build differs from the plan

- The relay turns on focus emulation for every page, since it can't tell from CDP which pages share a window. Attach sessions skip it, because the user drives that browser
- The relay port is picked once at registration. If another process takes it, the next respawn moves the session to a free port and saves it
- Install doesn't rewrite agent-browser's docs. `npm run docs:sync` generates `references/agent-browser/` at dev time and the result is committed with agent-browser's Apache license. `npm test` fails when the committed copy is out of date. Install only copies the skill folder
- The passthrough doesn't force an empty agent-browser config, so the user's config and plugins still load. Flags on the command line win over config defaults, so the session's `--cdp` and `--session` still apply
- The denylist also covers `--session`, `--namespace`, `-p`, `quit --all`, `exit --all`, and denied commands inside `batch`
- Codex's default sandbox denies listening, outbound localhost connections and Unix socket binds, so no browser tool works inside it, and launchd wouldn't help. The skill tells agents to run br0wser outside the sandbox. Outside it, the relay and Chrome survive a kill of the starter's process group, so launchd isn't needed
- `start <name> --attach <port>` registers a browser someone else launched, like a debugger's Chrome. br0wser never quits it. `start` also adopts a Chrome that already has the profile open with a debugging port and reports `status=adopted`
- Old flags and page commands fail with a message that names the new command
- The relay also refuses HTTP requests a browser marks as coming from a web page (`Origin`, or `Sec-Fetch-Site` other than `none`), and opens `/json/new` pages only for `PUT`, like Chrome. It reads `/json/<command>/<id>` paths the way Chrome does, so `/json/new/` gets the same handling
- The relay parses every text frame, so a method name written with JSON escapes is still caught. Legacy `Target.sendMessageToTarget` gets an error instead of being unwrapped, since commands inside it would skip the relay's checks and no current client sends it
- A relay exits once the registry moves its session to another port, so a respawn can't leave an old relay running
- `start` refuses a profile folder another session uses, and Chrome's default profile folder, where Chrome ignores the debugging port
- A session lock older than 3 minutes counts as stale even when its pid is alive, since that pid was reused
- The shared profile check runs under the starting session's lock only, so two different names started with the same folder at the same moment could both register it. Left alone, since it takes two simultaneous first starts
- The passthrough also denies `--restore`, `--session-name` and a `batch` with no commands (it would read them from stdin), checks batch items after `--`, and skips the optional `true` or `false` after a switch when it looks for the command
- Playwright moved to a dev dependency. Clients that used br0wser's copy depend on `playwright-core` themselves
- Memory Saver is checked through the pref after Chrome quits. No test discards a tab, since CDP has no call for it
- Pages a site opens itself bring Chrome to the front. The relay can't see them, so it's a documented limit, and agents open a link's URL themselves instead of clicking it

## Follow-up notes

For the agents that update these repos after the release. br0wser's PR changes neither.

- Install: `npm install -g @albro3459/br0wser@0.2.0`, then `br0wser install --skills agents`
- FantasyFootball: register the existing ESPN profile once with `br0wser start espn --user-data-dir <ESPN profile folder>`. Replace `br0wser eval ...` and the other page commands with `br0wser espn -- eval ...`, `br0wser espn -- open <url>`, `br0wser espn -- get text <selector>` and so on. Sign-in uses `br0wser focus espn`. Scripts that used `--endpoint` connect to the `endpoint=` line from `br0wser start espn`
- CodeWarp: register one session per test slot (`br0wser start codewarp-1` to `codewarp-8`). The bench connects Playwright with `chromium.connectOverCDP` to each slot's `endpoint=` and adds `playwright-core` to its own dependencies. Sessions sign in with a pairing link from `t3 auth pairing create`, opened with `br0wser codewarp-1 -- open <link>`
- Both: agents run br0wser outside the Codex sandbox, reuse the current page with `open`, and close pages they opened with `tab close`

## Open questions

- Why Chrome ignores activation until it has been in front once is unclear. The relay covers both cases, so the answer doesn't change the design

## Review

Fable reviewed the plan in two rounds. Its findings are folded into the design above:

- Page-opened tabs share a window and go hidden, and the relay blocks agent-browser's way of bringing them back. The relay now turns on focus emulation for them, and launch turns off Memory Saver
- The first relay prototype dropped Chrome's `Host` and `Origin` checks, which would let a web page reach a signed-in session. The relay now does both checks
- Auto-starting by name could open a blank or wrong profile. Only registered names start, and `start` is explicit
- Registry races and stale locks. Fixed with a per-name lock, atomic writes, dynamic Chrome ports and dead-pid locks treated as stale
- Relay robustness: crashes, `/json/new`, `hidden` targets, `Browser.close` and logged pairing links
- The passthrough needed a denylist and a namespace, and the copied docs needed rewriting so they don't steer agents around br0wser
- The test results proved less than claimed. Gaps are listed under the results and covered in the TODO
- A skill description can't outweigh T3's preview guidance, so the user's instructions need a line naming br0wser

Two pushbacks held. The dashboard in a T3 web preview loads the host's localhost, so it needs no `--allowed-origins`. `document.hasFocus()` was measured, though the reviewer showed it's Chrome's behaviour and not agent-browser's.
