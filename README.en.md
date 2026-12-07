# @yrt083/dsh-window-state

English | [中文](./README.md)

Remembers the **DeepSeek Harness Desktop** main window's size, position and maximized state, the left sidebar's width and collapsed state, and the right sidebar's width.

## Platform

- **Main window state is Windows only.** It uses Win32's `user32.dll`.
- **Sidebar preferences work on Windows, macOS, and Linux.** DSH's renderer reads and writes them synchronously using `localStorage`.

## Install & Update

From npm (recommended; supports version checks and one-click updates in DSH's built-in plugin manager):

```sh
dsh plugin --profile desktop add @yrt083/dsh-window-state
```

Or install `@yrt083/dsh-window-state` from the Plugins page in DSH settings. **Restart DSH afterwards.**

- **Updates**: Once installed from npm, newer releases can be checked and updated directly in DSH Settings → Plugins.
- **Migrating from an earlier copy**: If you previously installed `dsh-window-state` from a local path or GitHub, uninstall the old package first and install `@yrt083/dsh-window-state` instead (`~/.dsh/window-state.json` is preserved and shared).

From source (for development):

```sh
git clone https://github.com/yrt083/dsh-window-state.git
cd dsh-window-state
npm install
dsh plugin --profile desktop add .
```

## Usage

Nothing to configure.

### Main window

- **First run**: keeps the current window and starts recording.
- **After that**: size, position and maximized state are recorded whenever they change (checked every half second).
- **Next launch**: restores the last normal-window size, position and maximized state and verifies across polls. Failed attempts and startup resets back to default bounds are retried for up to 10 seconds; if the user resizes, moves, or unmaximizes the window after restoration takes effect, the plugin immediately accepts and records the change instead of snapping it back.

Background startup is supported, even when the window is opened much later after login. The plugin searches every half second for the first 90 seconds, then every 5 seconds until the window appears or the plugin is disabled. Hidden windows are not forced open and do not overwrite the previous record.

After startup verification, DSH saves the final geometry when it exits normally. If Windows shuts down or restarts without running plugin cleanup, the most recent periodic save is used. Adjustments in the last half second can still be lost.

State updates are flushed to a temporary file before replacing the previous record. A failed restore or an interrupted temporary-file write does not overwrite the last complete record with startup defaults. If restoration cannot be verified within 10 seconds, the plugin logs a warning and stops recording that window to preserve the previous state. A replacement main window is restored from the latest successfully saved state.

To reset, delete the state file:

```powershell
Remove-Item "$env:USERPROFILE\.dsh\window-state.json"
```

### Sidebars

- **Left sidebar** remembers its last expanded width (264–420 px, default 280 px). At viewport widths of 1024 px and above, it also remembers whether it was collapsed. Reopening the sidebar restores its last expanded width.
- **Right sidebar** starts at 45% of the viewport width (at least 300 px) when first opened. The plugin remembers the width after you resize it. On restore, DSH limits the width to a minimum of 300 px and a maximum of 70% of the viewport (also at least 300 px).

Sidebar preferences are stored separately under `dsh-window-state.sidebar.v1` in the desktop renderer's `dsh-app://app/` `localStorage`. Invalid records are treated as missing, and records written by newer schema versions are preserved. To reset the sidebars, run this command in DSH's developer tools console, then reload the page or restart DSH immediately.

```js
localStorage.removeItem("dsh-window-state.sidebar.v1");
```

## State file

`$DSH_HOME/window-state.json` (defaults to `~/.dsh/window-state.json`):

```json
{
  "schema": 1,
  "x": 234,
  "y": 234,
  "width": 1920,
  "height": 1023,
  "maximized": false,
  "savedAt": "2026-09-29T12:00:00.000Z"
}
```

A corrupt file or missing required fields is treated as "no record": the plugin keeps the current window rather than applying questionable data. A file written by a newer schema version is neither applied nor overwritten.

## Tuning

At the top of `lib/index.js`:

| Constant | Default | Meaning |
|---|---|---|
| `POLL_MS` | `500` | Check interval in milliseconds |
| `WAIT_MS` | `90000` | How long to wait before switching to less frequent window discovery (milliseconds) |
| `DISCOVERY_RETRY_MS` | `5000` | Window discovery interval after a long wait (milliseconds) |
| `RESTORE_SETTLE_MS` | `4000` | How long the restored state must remain stable before recording |
| `RESTORE_WAIT_MS` | `10000` | Maximum restoration retry time per window |

`MIN_W` / `MIN_H` in `lib/geometry.js` set how large a window must be to count as the main window.

## Safety boundary

The plugin **only touches the host's own windows**: the target window's owning process must have the same executable as the plugin process's `process.execPath`, otherwise it is skipped outright. The check runs again immediately before writing (a handle can be recycled).

This guard is a requirement, not a nicety: an earlier version fell back to "the largest window whose title contains DeepSeek" when it could not find the host window, which meant any browser showing a page with "DeepSeek" in its title was mistaken for the main window and had its geometry rewritten. Title-based guessing has been removed entirely.

## Limitations

- **The window briefly appears at the default size.** The plugin can only adjust it once it exists; the creation-time default is hard-coded in the official `app.asar`.
- **Fullscreen is not tracked**, only normal and maximized.
- **After a force-kill, crash or power loss**, the last adjustment may be lost (the periodic record is what survives).
- No snapping or split-screen logic; Windows snap behaviour is unchanged.
- If the official desktop app ever implements window-state persistence itself, this plugin should be removed.
- DSH controls the left sidebar overlay on narrow screens and whether the right sidebar is shown or fullscreen. The rendered widths also depend on the space available in the current layout.
- At startup, the plugin waits up to 10 seconds for a wider viewport to finish restoring a collapsed left sidebar or a clamped right sidebar width. After the timeout, the previous record is preserved. Sidebar preferences are local and are cleared with DSH's site data.

## Development

```sh
npm test              # all eight suites
npm run test:manifest # package manifest and entry points (any platform)
npm run test:unit     # geometry (any platform)
npm run test:lifecycle # restore/shutdown regression tests (any platform)
npm run test:sidebar  # sidebar persistence (any platform)
npm run test:windows  # FFI and window behaviour
npm run test:e2e      # end-to-end load
npm run test:dispose  # record-on-exit
npm run test:safety   # never touches other applications
```

`test:manifest`, `test:unit`, `test:lifecycle` and `test:sidebar` run anywhere. The lifecycle suite uses an isolated filesystem, a Win32 simulation and a fake clock. Its VM module flag may emit an experimental warning. The sidebar suite runs the actual client script in Node.js with a simulated DSH layout and local storage. The other four need real Windows and DSH — the plugin only touches processes whose executable matches `execPath`, so under plain node it correctly refuses every DSH window and those suites skip the assertions that need a real window:

```powershell
$env:ELECTRON_RUN_AS_NODE=1
& "<DSH install dir>\DeepSeek Harness.exe" test/safety.host.mjs
```

## Community

Thanks to [LINUX DO](https://linux.do) for providing an open and friendly platform for technical exchange

## License

MIT
