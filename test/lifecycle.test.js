import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as geometry from "../lib/geometry.js";

const source = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
const defaults = { x: 0, y: 0, width: 1280, height: 820, maximized: false };
const saved = { schema: 1, x: 80, y: 60, width: 1100, height: 700, maximized: true };
const stateOf = ({ x, y, width, height, maximized }) => ({ x, y, width, height, maximized });

// Run the actual plugin with a fake clock, filesystem and Win32 boundary.
// No native window or real DSH state is touched, on any platform.
async function harness(initial = saved) {
  let time = 0;
  let tick, dispose, temporary;
  const h = {
    disk: initial === null ? null : { ...initial },
    current: { ...defaults },
    handle: 1,
    exists: true,
    own: true,
    visible: true,
    reject: false,
    ignore: false,
    failWrite: false,
    failRename: false,
    flags: 0,
    showCmd: null,
    inputTime: 1000,
    dpiDelta: 0,
    attempts: 0,
    scans: 0,
    commits: 0,
    writeOptions: [],
    logs: [],
    stopped: false,
    interval: null,
    userInput() { if (h.inputTime !== null) h.inputTime += 100; },
    poll(ms = 2000) { time += ms; if (!h.stopped) tick(); },
    dispose() { dispose(); },
    temporaryExists() { return temporary !== undefined; },
  };
  const b = {
    IsWindowVisible: () => h.visible,
    GetAncestor: hwnd => hwnd,
    GA_ROOT: 2,
    IsWindow: hwnd => h.exists && hwnd === h.handle,
    IsZoomed: () => h.showCmd === null && h.current.maximized,
  };
  const context = vm.createContext({
    process: { platform: "win32", execPath: "host.exe", pid: 123, env: {}, argv: [] },
    Date: class extends Date { static now() { return time; } },
    setInterval(fn, ms) { tick = fn; h.interval = ms; return 1; },
    clearInterval() { h.stopped = true; },
  });
  const dependencies = {
    "node:module": { createRequire: () => () => ({}) },
    "node:fs": {
      readFileSync() {
        if (h.disk === null) throw new Error("ENOENT");
        return JSON.stringify(h.disk);
      },
      writeFileSync(path, body, options) {
        assert.match(path, /\.123\.tmp$/);
        h.writeOptions.push(options);
        temporary = "partial";
        if (h.failWrite) throw new Error("interrupted write");
        temporary = body;
      },
      renameSync(from, to) {
        assert.match(from, /\.123\.tmp$/);
        assert.match(to, /window-state\.json$/);
        if (h.failRename) throw new Error("rename failed");
        h.disk = JSON.parse(temporary);
        temporary = undefined;
        h.commits++;
      },
      unlinkSync() { temporary = undefined; },
      mkdirSync() {},
      existsSync: () => false,
    },
    "node:path": { dirname: () => ".", join: (...parts) => parts.join("/") },
    "node:os": { homedir: () => "home" },
    "./geometry.js": geometry,
    "./win32.js": {
      bindUser32: () => b,
      readPlacement: () => h.exists ? {
        rcNormalPosition: geometry.geometryToRect(h.current),
        showCmd: h.showCmd ?? (h.current.maximized ? 3 : 1),
        flags: h.flags,
      } : null,
      writePlacement(_b, hwnd, rect, showCmd) {
        assert.equal(h.own, true, "never write a foreign window");
        assert.equal(hwnd, h.handle);
        h.attempts++;
        if (h.reject) return false;
        if (!h.ignore) {
          const g = geometry.rectToGeometry(rect);
          h.current = { ...g, width: g.width + h.dpiDelta, maximized: showCmd === 3 };
        }
        return true;
      },
      isOnScreen: () => true,
      workAreaOf: () => ({ left: 0, top: 0, right: 1920, bottom: 1080 }),
      lastInputTime: () => h.inputTime,
      windowPid: () => 1,
      processImagePath: () => h.own ? "host.exe" : "browser.exe",
      normalizeExePath: path => path,
      enumTopLevel: (_b, visitor) => { h.scans++; if (h.exists) visitor(h.handle); },
      SW_NORMAL: 1,
      SW_MAXIMIZE: 3,
    },
  };
  const mod = new vm.SourceTextModule(source, {
    context,
    initializeImportMeta(meta) { meta.url = "file:///plugin/lib/index.js"; },
  });
  await mod.link(specifier => {
    const values = dependencies[specifier];
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await mod.evaluate();
  mod.namespace.apply({
    logger: { info: message => h.logs.push(message), warn: message => h.logs.push(message) },
    effect(fn) { dispose = fn(); },
  });
  return h;
}

let passed = 0;
async function test(label, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${label}`);
}
const settle = h => { h.poll(); h.poll(); h.poll(); };

await test("restoration is verified across polls, then unchanged windows do not write", async () => {
  const h = await harness();
  h.poll();
  assert.equal(h.commits, 0);
  assert.equal(h.logs.some(m => m.includes("已恢复")), false);
  h.poll(); h.poll();
  assert.equal(h.logs.some(m => m.includes("已恢复")), true);
  assert.deepEqual(stateOf(h.disk), stateOf(saved));
  const count = h.commits;
  h.poll(); h.dispose();
  assert.equal(h.commits, count);
});

await test("failed Win32 restore retries without saving defaults or reporting success", async () => {
  const h = await harness();
  h.reject = true;
  h.poll(); h.poll();
  assert.equal(h.attempts, 2);
  assert.equal(h.commits, 0);
  assert.equal(h.logs.some(m => m.includes("已恢复")), false);
  h.reject = false;
  settle(h);
  assert.deepEqual(stateOf(h.current), stateOf(saved));
  assert.equal(h.logs.some(m => m.includes("已恢复")), true);
});

await test("success return without the requested placement is not accepted", async () => {
  const h = await harness();
  h.ignore = true;
  h.poll(); h.poll();
  assert.equal(h.attempts, 2);
  assert.equal(h.commits, 0);
  h.dispose();
  assert.deepEqual(h.disk, saved);
});

await test("startup resetting the size causes another restore before recording", async () => {
  const h = await harness();
  h.poll();
  h.current = { ...defaults };
  h.poll();
  assert.equal(h.attempts, 2);
  assert.equal(h.commits, 0);
  h.poll(); h.poll();
  assert.deepEqual(stateOf(h.disk), stateOf(saved));
});

await test("persistent restore failure times out and preserves state even on dispose", async () => {
  const h = await harness();
  h.reject = true;
  for (let i = 0; i < 8; i++) h.poll();
  assert.equal(h.attempts, 5);
  assert.equal(h.commits, 0);
  assert.equal(h.logs.some(m => m.includes("超时")), true);
  h.dispose();
  assert.deepEqual(h.disk, saved);
});

await test("dispose before the first poll cannot save an unrestored default window", async () => {
  const h = await harness();
  h.dispose();
  assert.deepEqual(h.disk, saved);
  assert.equal(h.commits, 0);
});

await test("dispose during startup verification preserves the previous record", async () => {
  const h = await harness();
  h.poll();
  h.current = { ...defaults };
  h.dispose();
  assert.deepEqual(h.disk, saved);
});

await test("a replacement window restores the latest persisted user adjustment", async () => {
  const h = await harness();
  settle(h);
  h.current = { x: 120, y: 90, width: 1200, height: 900, maximized: false };
  h.poll();
  const latest = stateOf(h.disk);
  h.handle = 2;
  h.current = { ...defaults };
  settle(h);
  assert.deepEqual(h.current, latest);
  assert.deepEqual(stateOf(h.disk), latest);
});

await test("dispose cannot save a replacement window that has not been restored", async () => {
  const h = await harness();
  settle(h);
  h.handle = 2;
  h.current = { ...defaults };
  h.dispose();
  assert.deepEqual(stateOf(h.disk), stateOf(saved));
});

await test("a later replacement gets a fresh window-discovery deadline", async () => {
  const h = await harness();
  settle(h);
  h.poll(120_000);
  h.exists = false;
  h.poll();
  assert.equal(h.stopped, false);
  h.exists = true;
  h.handle = 2;
  h.current = { ...defaults };
  settle(h);
  assert.deepEqual(stateOf(h.current), stateOf(saved));
});

await test("a main window opened long after Windows login is still restored and recorded", async () => {
  const h = await harness();
  h.visible = false;
  h.poll(91_000);
  h.poll(120_000);
  assert.equal(h.stopped, false, "background startup must not permanently stop discovery");
  assert.deepEqual(h.disk, saved, "hidden startup defaults must not overwrite the record");
  assert.equal(h.attempts, 0, "do not show a hidden window by restoring it");
  h.visible = true;
  h.poll(5000); h.poll(); h.poll();
  assert.deepEqual(stateOf(h.current), stateOf(saved));
  h.current = { x: 100, y: 80, width: 1080, height: 780, maximized: false };
  h.poll();
  assert.deepEqual(stateOf(h.disk), h.current);
  h.dispose();
});

await test("a missing window can appear after the discovery timeout on the first run", async () => {
  const h = await harness(null);
  h.exists = false;
  h.poll(91_000);
  h.poll(120_000);
  assert.equal(h.stopped, false);
  assert.equal(h.disk, null);
  h.exists = true;
  h.poll(5000);
  assert.deepEqual(stateOf(h.disk), defaults);
  h.dispose();
});

await test("a replacement appearing after a long wait restores the latest user size", async () => {
  const h = await harness();
  settle(h);
  h.current = { x: 100, y: 80, width: 1080, height: 780, maximized: false };
  h.poll();
  const latest = stateOf(h.disk);
  h.exists = false;
  h.poll();
  h.poll(91_000);
  h.poll(120_000);
  assert.equal(h.stopped, false);
  h.exists = true;
  h.handle = 2;
  h.current = { ...defaults };
  h.poll(5000); h.poll(); h.poll();
  assert.deepEqual(stateOf(h.current), latest);
  assert.deepEqual(stateOf(h.disk), latest);
  h.dispose();
});

await test("disposing while waiting for a late window stops discovery without changing state", async () => {
  const h = await harness();
  h.visible = false;
  h.poll(91_000);
  h.dispose();
  h.visible = true;
  h.poll(120_000);
  assert.equal(h.stopped, true);
  assert.equal(h.attempts, 0);
  assert.deepEqual(h.disk, saved);
});

await test("long background waits reduce window scans and emit only one warning", async () => {
  const h = await harness();
  h.visible = false;
  h.poll(91_000);
  assert.equal(h.scans, 1);
  for (let i = 0; i < 9; i++) h.poll(500);
  assert.equal(h.scans, 1);
  h.poll(500);
  assert.equal(h.scans, 2);
  h.poll(5000);
  assert.equal(h.scans, 3);
  assert.equal(h.logs.length, 1);
  h.dispose();
});

await test("normal exit captures a final adjustment even when the window is hidden", async () => {
  const h = await harness();
  settle(h);
  h.current = { x: 110, y: 100, width: 1150, height: 750, maximized: false };
  h.visible = false;
  h.dispose();
  assert.deepEqual(stateOf(h.disk), h.current);
});

await test("Windows restart preserves a recent resize even without dispose and despite a startup reset", async () => {
  const first = await harness();
  settle(first);
  const resized = { x: 150, y: 90, width: 1000, height: 800, maximized: false };
  first.current = { ...resized };
  let untilShutdown = 800;
  while (untilShutdown >= first.interval) {
    first.poll(first.interval);
    untilShutdown -= first.interval;
  }
  assert.deepEqual(stateOf(first.disk), resized);
  const second = await harness(first.disk);
  second.poll();
  second.current = { ...defaults };
  settle(second);
  assert.deepEqual(second.current, resized);
  assert.deepEqual(stateOf(second.disk), resized);
  assert.equal(second.logs.some(message => message.includes("已恢复")), true);
});

await test("a minimized maximized window retains its maximized restore state", async () => {
  const h = await harness();
  settle(h);
  h.showCmd = 2;
  h.flags = 2; // WPF_RESTORETOMAXIMIZED
  h.poll(); h.dispose();
  assert.equal(h.disk.maximized, true);
});

await test("recycled foreign handles are never restored or recorded", async () => {
  const h = await harness();
  settle(h);
  const count = h.commits;
  h.own = false;
  h.current = { ...defaults };
  h.poll(); h.dispose();
  assert.equal(h.commits, count);
  assert.equal(h.attempts, 1);
});

await test("first run records the current window without restoring", async () => {
  const h = await harness(null);
  h.poll();
  assert.deepEqual(stateOf(h.disk), defaults);
  assert.equal(h.attempts, 0);
});

await test("newer schemas are neither applied nor overwritten", async () => {
  const initial = { ...saved, schema: 2 };
  const h = await harness(initial);
  settle(h); h.dispose();
  assert.deepEqual(h.disk, initial);
  assert.equal(h.attempts, 0);
});

for (const failure of ["failWrite", "failRename"]) {
  await test(`${failure}: atomic save preserves the old record and retries`, async () => {
    const h = await harness();
    settle(h);
    const before = { ...h.disk };
    h.current = { ...defaults, width: 1050 };
    h[failure] = true;
    h.poll();
    assert.deepEqual(h.disk, before);
    assert.equal(h.temporaryExists(), false);
    h[failure] = false;
    h.poll();
    assert.deepEqual(stateOf(h.disk), h.current);
    assert.ok(h.writeOptions.every(options => options.flush === true));
  });
}

await test("invalid geometry cannot corrupt a valid record", async () => {
  const h = await harness();
  settle(h);
  h.current = { ...defaults, width: 0 };
  h.poll(); h.dispose();
  assert.deepEqual(stateOf(h.disk), stateOf(saved));
});

await test("unmaximizing right after restart is never bounced back to maximized", async () => {
  const h = await harness();
  h.poll(500);
  assert.equal(h.attempts, 1);
  assert.deepEqual(stateOf(h.current), stateOf(saved));
  // User immediately unmaximizes during the 4s verification window; normal size stays saved's small size.
  h.userInput();
  h.current = { ...stateOf(saved), maximized: false };
  h.poll(500);
  assert.equal(h.attempts, 1, "must not re-maximize after user unmaximizes");
  assert.equal(h.current.maximized, false);
  assert.deepEqual(stateOf(h.disk), { ...stateOf(saved), maximized: false });
  // Further resizing works freely too.
  h.userInput();
  h.current = { x: 140, y: 100, width: 960, height: 640, maximized: false };
  h.poll(500);
  assert.equal(h.attempts, 1);
  assert.deepEqual(stateOf(h.disk), h.current);
  h.dispose();
});

await test("unmaximizing when normal size equals startup default is respected on user input", async () => {
  const sameRectMaximized = { ...defaults, schema: 1, maximized: true };
  const h = await harness(sameRectMaximized);
  h.poll(500);
  assert.equal(h.attempts, 1);
  assert.equal(h.current.maximized, true);
  // User clicks Restore: state matches defaults, but user input occurred and geometry was already default.
  h.userInput();
  h.current = { ...defaults };
  h.poll(500);
  assert.equal(h.attempts, 1, "must not bounce back when user unmaximizes default-sized window");
  assert.equal(h.current.maximized, false);
  assert.deepEqual(stateOf(h.disk), defaults);
  h.dispose();
});

await test("startup unmaximizing without user input still re-restores maximized state", async () => {
  const sameRectMaximized = { ...defaults, schema: 1, maximized: true };
  const h = await harness(sameRectMaximized);
  h.poll(500);
  assert.equal(h.attempts, 1);
  // Startup flow unmaximizes without any user input.
  h.current = { ...defaults };
  h.poll(500);
  assert.equal(h.attempts, 2);
  assert.equal(h.current.maximized, true);
  h.poll(2000); h.poll(2000);
  assert.deepEqual(stateOf(h.disk), stateOf(sameRectMaximized));
  h.dispose();
});

await test("resizing a normal window right after restart is immediately accepted", async () => {
  const normalSaved = { schema: 1, x: 90, y: 70, width: 1000, height: 700, maximized: false };
  const h = await harness(normalSaved);
  h.poll(500);
  assert.equal(h.attempts, 1);
  h.userInput();
  const resized = { x: 90, y: 70, width: 1200, height: 760, maximized: false };
  h.current = { ...resized };
  h.poll(500);
  assert.equal(h.attempts, 1, "must not snap back to saved size");
  assert.deepEqual(stateOf(h.current), resized);
  assert.deepEqual(stateOf(h.disk), resized);
  h.dispose();
});

await test("startup reset to default geometry still re-restores even if mouse moved", async () => {
  const h = await harness();
  h.poll(500);
  assert.equal(h.attempts, 1);
  h.userInput(); // e.g. user moved mouse while app was launching
  h.current = { ...defaults }; // host reset window back to startup default geometry
  h.poll(500);
  assert.equal(h.attempts, 2);
  assert.deepEqual(stateOf(h.current), stateOf(saved));
  h.poll(2000); h.poll(2000);
  assert.deepEqual(stateOf(h.disk), stateOf(saved));
  h.dispose();
});

await test("user unmaximize right before exit saves even before the next poll", async () => {
  const h = await harness();
  h.poll(500);
  h.userInput();
  const unmaximized = { ...stateOf(saved), maximized: false };
  h.current = { ...unmaximized };
  h.dispose();
  assert.deepEqual(stateOf(h.disk), unmaximized);
});

await test("DPI rounding of 1-2px after writePlacement settles without retrying or timing out", async () => {
  const h = await harness();
  h.dpiDelta = 1;
  h.poll(500);
  assert.equal(h.attempts, 1);
  h.poll(2000);
  h.poll(2000);
  assert.equal(h.attempts, 1, "must not hammer writePlacement for 1px DPI rounding");
  assert.equal(h.logs.some(m => m.includes("已恢复")), true);
  assert.equal(h.logs.some(m => m.includes("超时")), false);
  // User can still unmaximize freely afterwards and it gets persisted.
  h.userInput();
  h.current = { ...h.current, maximized: false };
  h.poll(500);
  assert.equal(h.disk.maximized, false);
  h.dispose();
});

await test("without GetLastInputInfo, non-default user unmaximize still works while default resets retry", async () => {
  const h = await harness();
  h.inputTime = null;
  h.poll(500);
  h.current = { ...defaults };
  h.poll(500);
  assert.equal(h.attempts, 2);
  const unmaximized = { ...stateOf(saved), maximized: false };
  h.current = { ...unmaximized };
  h.poll(500);
  assert.equal(h.attempts, 2);
  assert.deepEqual(stateOf(h.disk), unmaximized);
  h.dispose();
});

console.log(`\nlifecycle.test.js: ${passed} passed`);
