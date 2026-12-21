# Workflows

## Keep a login

A session's profile keeps cookies and site data like a normal Chrome profile, so a site stays signed in until its own session expires. Sign in once, then reuse the session by name:

```bash
br0wser start espn
br0wser espn -- open https://fantasy.espn.com
br0wser espn -- snapshot -i
```

If the page shows a login form, hand off to the user. A project can keep a profile it already signed in by passing its folder the first time:

```bash
br0wser start espn --user-data-dir ~/.config/espn-fantasy/chrome
```

## Hand off to the user

On this Mac:

```bash
br0wser focus espn
```

Then ask the user to sign in or finish MFA and tell you when they're done. Don't run commands in the session meanwhile. When they're back, continue with a fresh `snapshot`.

From T3 Code in a browser or on another machine, use the agent-browser dashboard. It streams the session's page and accepts clicks and typing:

```bash
br0wser espn -- dashboard start
```

Open `http://localhost:4848` in a T3 preview tab. The dashboard runs on the machine that runs br0wser, and T3's preview loads that machine's localhost. Stop it with `br0wser espn -- dashboard stop`. Passkeys, file pickers and native menus don't stream, so those need `focus` on the Mac.

## Pages and windows

Every page an agent opens is its own window behind the user's windows. Pages a site opens itself land in their opener's window, like `target=_blank` links, or in a window of their own, like sign-in popups. br0wser keeps all of them rendering at full speed and reporting focus, so clicks and timers behave like they do in a front window.

Chrome brings itself to the front when a page opens a tab or window, and that never goes through the relay. Instead of clicking a link that opens a new tab, read its URL and open it yourself:

```bash
br0wser research -- get attr @e4 href
br0wser research -- tab new https://example.com/terms
```

Reuse the current page with `open <url>`. Use `tab new` only when you need a second page at once, and `tab close` the pages you opened when you're done.

## Parallel sessions

Give each parallel job its own session. Each gets its own Chrome and profile:

```bash
for slot in 1 2 3 4 5; do br0wser start "app-$slot" & done; wait
br0wser app-1 -- open http://localhost:3000
br0wser app-2 -- open http://localhost:3000
```

Two sessions can't share a profile, since Chrome locks it. To sign several sessions in:

- Keep a profile per slot that stays signed in between runs
- Or sign one session in, save its state, and load it in the others:

  ```bash
  br0wser app-1 -- state save ~/.br0wser/app-auth.json
  br0wser app-2 -- state load ~/.br0wser/app-auth.json
  ```

State files hold session tokens. Keep them under `~/.br0wser`, out of the repo and shared temp folders.

## Playwright and other CDP clients

`br0wser start <session>` prints the relay's `endpoint`. Connect there:

```js
const browser = await chromium.connectOverCDP("http://127.0.0.1:59063");
const page = browser.contexts()[0].pages()[0];
```

Run `br0wser start <session>` before each run: it starts Chrome or the relay if either stopped. The relay keeps new pages in background windows and ignores `bringToFront` and `Browser.close`, so a script can't take focus or quit the session. `browser.close()` only disconnects.

Never connect to Chrome's own debugging port. Pages opened there take focus.

## Share a debugger's browser

For a Chrome that VS Code or another debugger started with `--remote-debugging-port`:

```bash
br0wser start debug --attach 9222
br0wser debug -- tab list
br0wser debug -- snapshot -i
```

br0wser never launches or quits that browser, and `stop` leaves it running. If a command stalls, check whether the debugger paused at a breakpoint.

## Troubleshooting

- `operation not permitted` or `EPERM`: Codex's sandbox blocks local ports and sockets, which br0wser, agent-browser and Chrome's debugging port all need. Run the command outside the sandbox, with escalated permissions. The relay and Chrome keep running after that command ends
- `No session named "x"`: run `br0wser start x` once. br0wser won't run commands in a name it never registered, so a typo can't open a blank profile
- `Chrome pid N is using <profile> without a debugging port`: a Chrome that br0wser didn't start has the profile open, maybe the user's own. Ask the user to quit it
- A session that won't start: check `~/.br0wser/sessions/<session>.relay.log`, then `br0wser list`
- `Session name ... is too long for agent-browser's socket path`: pick a shorter name
- agent-browser errors like `Failed to connect`: run `br0wser <session> -- doctor`
