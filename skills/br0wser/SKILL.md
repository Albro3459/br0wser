---
name: "br0wser"
description: "Use for browser work that needs a persistent or signed-in session, a browser that stays open between turns or threads, headed Chrome that works in the background without taking focus, or several browser sessions at once, like parallel web app tests. Also for joining a browser a debugger started. Runs agent-browser commands in named Chrome sessions."
---

# br0wser

br0wser keeps named Chrome sessions for agents. Each session is a headed Chrome with its own profile, so logins survive restarts. It runs behind the user's windows and never takes focus, and it keeps running after your turn ends, so any thread can come back to it by name. agent-browser does the page work: snapshots with refs, clicks, typing, waits, tabs, screenshots, network and console.

If `br0wser` isn't installed, ask the user before installing it with `npm install -g @albro3459/br0wser`.

## Workflow

1. Pick a session name. Use the one the project's instructions name, like `espn`. Otherwise use a short name for the task, and reuse it for later work on the same site. `br0wser list` shows existing sessions.
2. Start it. The first start registers the name and creates its profile at `~/.br0wser/profiles/<session>`. Later starts reuse the running browser or relaunch it with the same profile:

   ```bash
   br0wser start research
   ```

3. Run agent-browser commands in it. br0wser starts a stopped session on its own:

   ```bash
   br0wser research -- open https://example.com
   br0wser research -- snapshot -i
   br0wser research -- click @e3
   br0wser research -- fill @e5 "query"
   br0wser research -- wait --text "Results"
   ```

4. Reuse the session's current page with `open <url>`. Open another page with `tab new` only when you need two at once. Every new page is a window of its own in the background, so close the pages you opened with `tab close` when you're done with them.

   A page that opens a tab or window itself brings Chrome to the front, so don't click links that open new tabs. Read the link's URL with `get attr <ref> href` and open it with `open` or `tab new`. Sign-in popups also come forward, which is fine while the user is signing in.
5. When you finish, leave the session running for the next task or stop it with `br0wser stop <session>`. The profile keeps its logins either way.

Codex's sandbox blocks the local connections every browser tool needs, so br0wser fails there with `operation not permitted`. Run br0wser commands outside the sandbox, with escalated permissions.

Never run `agent-browser` directly. It would launch a browser that takes focus or attach to the wrong one. br0wser refuses agent-browser options that leave the session's browser, like `--session`, `--cdp`, `--headed`, `--profile`, `connect` and `window new`.

## Sign-in and handoff

When a site needs the user to sign in, finish MFA or check something:

- On this Mac, run `br0wser focus <session>` to bring the page forward, ask the user to take over, and wait until they say they're done. Then continue in the same session.
- From T3 Code in a browser, or from another machine, run `br0wser <session> -- dashboard start` and open `http://localhost:4848` in a T3 preview tab. The user can click and type in the page there.

Native UI, like passkeys, file pickers and some `<select>` menus, doesn't show in the dashboard. Use `focus` on this Mac for those.

Don't type passwords the user gave you in chat. Ask them to enter credentials themselves.

## More

- Several sessions at once, like parallel tests: give each its own name, like `app-1` to `app-8`. Each has its own Chrome and profile. Two sessions can't share a profile
- An existing Chrome profile, like one a project already signed in: `br0wser start <session> --user-data-dir <path>` the first time
- Playwright and other CDP clients: `br0wser start <session>` prints `endpoint=`. Connect to that, never to Chrome's own port, so new pages stay in the background
- A browser a debugger started with a debugging port: `br0wser start <session> --attach <port>`

Open [the CLI reference](references/cli.md) for every command and option. Open [workflows](references/workflows.md) for sign-in, the dashboard, parallel sessions, Playwright clients, debugger browsers and troubleshooting. agent-browser's own docs, with commands written for br0wser, are in [references/agent-browser](references/agent-browser/core.md): start with `core.md`, and use `commands.md` for every command and flag.
