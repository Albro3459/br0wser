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

Each new page gets its own window so it stays visible to Chrome. Only agents use these browsers, so the extra windows don't matter. A background tab in an existing window reports `hidden`, and a click there took about 6 seconds. Tabs a page opens itself (`target=_blank`, `window.open`) still land in the opener's window. The relay keeps its own connection to the browser, watches for page targets that share a window, and turns on `Emulation.setFocusEmulationEnabled` for them. That one call is all agent-browser's `tab keep live` does.

Safety and upkeep:

- Rejects HTTP requests and upgrades whose `Host` isn't `127.0.0.1` or `localhost` on the relay port, and upgrades that carry an `Origin`. Chrome does both on its own port, and a relay that skipped them would let a web page reach a signed-in session
- Handles a down Chrome or a malformed frame without crashing
- Logs no URLs or params, since pairing links are credentials
- The passthrough health-checks the relay and respawns it on its registered port under a lock, so ten parallel commands start one relay. agent-browser redials a dropped socket. Playwright clients don't go through the passthrough, so they run `br0wser start <name>` first, which does the same check
- A respawned relay reads the current targets and turns focus emulation back on, since emulation ends with the connection that set it
- Relays are child processes, unlike Chrome, which launchd owns. If a sandboxed agent command (Codex) can't listen or kills the relay when it exits, run relays under launchd instead

The relay works for any CDP client, so Playwright scripts like the CodeWarp bench and the ESPN capture script get the same guarantee.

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
- The ESPN skill tells agents to `stop` the session after a capture. The profile keeps the login, and a page left running for weeks with throttling off drains the battery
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

## TODO

- [x] Fable reviews this plan. Resolve real objections before implementation
- [ ] Session registry with `start`, `list`, `stop` and `focus`, a per-name lock, dynamic ports from `DevToolsActivePort`, and stale lock handling
- [ ] Relay in its own module with the rewrites, Host and Origin checks, focus emulation for shared-window tabs, and respawn from the passthrough
- [ ] `<name> -- <args>` passthrough to the pinned agent-browser with the namespace and denylist
- [ ] Remove the page commands and their docs, with migration notes for the ESPN skill and the CodeWarp bench
- [ ] Rewrite the skill and references. Install copies and rewrites agent-browser's references and recopies when the version changes
- [ ] Focus tests: relay rewrites, `window new` and `tab new` after a handoff, concurrent `start` of 5 sessions, a Playwright client through the relay, `target=_blank`, `window.open`, an OAuth-style popup, a discarded tab, `document.hasFocus()` in a background window, and relay respawn. Keep `test:browser` passive and put intentional focus checks in `test:focus`
- [ ] Run the relay from a sandboxed Codex command once. Fall back to launchd if it can't listen or gets killed
- [ ] CLI tests for the registry, passthrough and skill install
- [ ] Update README
- [ ] Bump the version and check `br0wser --version`. Publishing is a remote action, so ask first
- [ ] Ask the user before adding the br0wser line to global or project instructions
- [ ] Follow-up in FantasyFootball, which runs on the other Mac: move the ESPN skill to `br0wser espn -- eval ...` and stop the session after a capture
- [ ] Follow-up in CodeWarp: the bench uses `br0wser start` or depends on `playwright-core` itself, plus a testing skill that signs sessions in with pairing links

## Open questions

- Why Chrome ignores activation until it has been in front once is unclear. The relay covers both cases, so the answer doesn't change the design
- Focus emulation keeps a shared-window tab at full speed for as long as the relay holds it. The reviewer suggested holding it only while a client is connected, with br0wser passing `--idle-timeout` (like 10 minutes) so attached daemons disconnect. That resets `t<N>` tab ids after idle. Stopping sessions after a capture handles battery for now, so this waits until it's needed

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
