import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Script } from "node:vm";

const client = new Script(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
  filename: "lib/client.js",
});
const storageKey = "dsh-window-state.sidebar.v1";
const preference = overrides => ({
  schema: 1, sidebarWidth: 280, sidebarCollapsed: false, rightbarWidth: null, ...overrides,
});

// DSH 0.2.2-rc.5 @deepseek-ai/dsh-client-ui-layout: src/client/stores.ts and columns.ts.
// Match the six layout actions and the store's synchronous, change-only notifications.
function createLayoutStore(viewportWidth = 1280) {
  let layoutInfo = {
    sidebar: 280, viewportWidth, narrowExpanded: false, rightbar: null,
    rightbarShown: false, rightbarTrack: false, rightbarFullscreen: false, rightbarInstant: false,
  };
  let snapshot = { panelInfo: { activePanelId: null }, layoutInfo };
  const listeners = new Set();
  const calls = [];
  const clampWidth = (px, min, max) => Math.min(max, Math.max(min, Math.round(px)));
  const mutations = {
    setSidebar(draft, px) {
      draft.rightbarInstant = false;
      draft.sidebar = clampWidth(px, 264, 420);
    },
    toggleSidebar(draft) {
      draft.rightbarInstant = false;
      if (draft.viewportWidth < 1024) draft.narrowExpanded = !draft.narrowExpanded;
      else draft.sidebar = draft.sidebar === 0 ? 280 : 0;
    },
    setViewportWidth(draft, width) {
      if (draft.viewportWidth === width) return;
      draft.rightbarInstant = false;
      if ([768, 1024].some(breakpoint => (draft.viewportWidth < breakpoint) !== (width < breakpoint))) {
        draft.narrowExpanded = false;
      }
      draft.viewportWidth = width;
    },
    setRightbar(draft, px) {
      draft.rightbarInstant = false;
      draft.rightbar = clampWidth(px, 300, Math.max(300, draft.viewportWidth * 0.7));
    },
    openRightbar(draft, track, fullscreen) {
      if (!draft.rightbarShown || draft.rightbarTrack !== track || draft.rightbarFullscreen !== fullscreen) {
        draft.rightbarInstant = draft.rightbarFullscreen && !fullscreen;
      }
      if (!draft.rightbarShown && draft.viewportWidth < 1024) draft.narrowExpanded = false;
      draft.rightbar ??= Math.max(300, Math.round(draft.viewportWidth * 0.45));
      draft.rightbarShown = true;
      draft.rightbarTrack = track;
      draft.rightbarFullscreen = fullscreen;
    },
    closeRightbar(draft) {
      if (draft.rightbarShown) draft.rightbarInstant = draft.rightbarFullscreen;
      draft.rightbarShown = false;
      draft.rightbarTrack = false;
      draft.rightbarFullscreen = false;
    },
  };
  const actions = Object.fromEntries(Object.entries(mutations).map(([name, mutate]) => [name, (...args) => {
    calls.push([name, ...args]);
    const draft = { ...layoutInfo };
    mutate(draft, ...args);
    if (Object.keys(draft).every(key => Object.is(draft[key], layoutInfo[key]))) return;
    layoutInfo = draft;
    snapshot = { ...snapshot, layoutInfo };
    for (const listener of listeners) listener();
  }]));
  return {
    actions,
    calls,
    getSnapshot: () => snapshot,
    get layout() { return layoutInfo; },
    get subscriberCount() { return listeners.size; },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function createPointerDocument() {
  const listeners = new Map();
  return {
    addEventListener(type, listener, capture = false) {
      const key = `${type}:${capture}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(listener);
    },
    removeEventListener(type, listener, capture = false) {
      listeners.get(`${type}:${capture}`)?.delete(listener);
    },
    get listenerCount() {
      return [...listeners.values()].reduce((count, handlers) => count + handlers.size, 0);
    },
    dispatch(type, clientX, hostHandler) {
      const handle = {};
      const event = {
        button: 0, pointerId: 1, clientX, eventPhase: 1,
        target: { closest: selector => selector === '[data-side="rightbar"]' ? handle : null },
      };
      for (const listener of listeners.get(`${type}:true`) ?? []) listener(event);
      event.eventPhase = 2;
      hostHandler?.(event);
      event.eventPhase = 3;
      for (const listener of listeners.get(`${type}:false`) ?? []) listener(event);
      event.eventPhase = 0;
    },
  };
}

function grabRightbar(document, store, base, originX = 1000) {
  const onDrag = event => store.actions.setRightbar(base - (event.clientX - originX));
  document.dispatch("pointerdown", originX);
  return {
    move: (x, renderFrame = false) => document.dispatch("pointermove", x, renderFrame ? onDrag : undefined),
    release: (x = originX) => document.dispatch("pointerup", x, onDrag),
    cancel: () => document.dispatch("pointercancel", originX),
  };
}

function harness(t, {
  store = createLayoutStore(), raw = null, storageErrorAt = null,
  configureCtx = () => {}, document, asyncRoot = false,
} = {}) {
  let clock = 0;
  let disposeEffect;
  const registrations = [];
  const values = new Map(raw === null ? [] : [[storageKey, raw]]);
  const writes = [];
  const warnings = [];
  const rootListeners = new Set();
  // The official layout registers a handle whose create() returns the shared root instance.
  const entriesFor = instance => instance === null ? [] : [{ store: { create: () => instance } }];
  let rootEntries = entriesFor(store);
  const window = {
    __ModuleLoader__: { load: entry => registrations.push(entry) },
    get localStorage() {
      if (storageErrorAt === "getter") throw new DOMException("Storage access denied", "SecurityError");
      return {
        getItem(key) {
          if (storageErrorAt === "read") throw new DOMException("Storage read denied", "SecurityError");
          return values.get(key) ?? null;
        },
        setItem(key, value) {
          if (storageErrorAt === "write") throw new DOMException("Storage full", "QuotaExceededError");
          writes.push([key, value]);
          values.set(key, value);
        },
      };
    },
  };
  const globals = { window, Date: class extends Date { static now() { return clock; } } };
  if (document) globals.document = document;
  client.runInNewContext(globals);
  assert.equal(registrations.length, 1);
  const registration = registrations[0];
  const plugin = registration.factory();
  const ctx = {
    slots: {
      entriesOfSlot: slot => slot === "root" ? rootEntries : [],
      subscribe(slot, listener) {
        if (slot !== "root") throw new Error(`Unexpected slot: ${slot}`);
        rootListeners.add(listener);
        return () => rootListeners.delete(listener);
      },
    },
    layout: {},
    logger: { warn: message => warnings.push(message) },
    effect(fn) { disposeEffect = fn(); },
  };
  configureCtx(ctx);
  let rootNotificationQueued = false;
  function notifyRoot() {
    rootNotificationQueued = false;
    for (const listener of rootListeners) listener();
  }
  const dispose = () => {
    const cleanup = disposeEffect;
    disposeEffect = undefined;
    cleanup?.();
  };
  t.after(dispose);
  return {
    store, registration, plugin, writes, warnings, dispose,
    start: () => plugin.apply(ctx),
    advance: ms => { clock += ms; },
    setStore(instance) {
      rootEntries = entriesFor(instance);
      if (!asyncRoot) notifyRoot();
      else if (!rootNotificationQueued) {
        rootNotificationQueued = true;
        queueMicrotask(notifyRoot);
      }
    },
    get rootSubscriberCount() { return rootListeners.size; },
    get raw() { return values.get(storageKey) ?? null; },
    get saved() { return JSON.parse(this.raw); },
  };
}

test("经典脚本注册包名，factory 提供 Cordis 导出", t => {
  const { registration, plugin } = harness(t);
  assert.equal(registration.id, "@yrt083/dsh-window-state");
  assert.equal(plugin.name, "dsh-window-state-client");
  assert.deepEqual(Array.from(plugin.inject), ["slots", "layout"]);
  assert.equal(typeof plugin.apply, "function");
});

test("无记录时沿用初始布局，记忆拖拽和宽屏折叠，偏好未变时不写入", t => {
  const store = createLayoutStore();
  store.actions.setSidebar(310);
  const initial = store.getSnapshot();
  const h = harness(t, { store });
  h.start();
  assert.equal(store.getSnapshot(), initial);
  assert.deepEqual(store.calls, [["setSidebar", 310]]);
  assert.equal(h.raw, null);

  store.actions.setSidebar(340);
  assert.deepEqual(h.saved, preference({ sidebarWidth: 340 }));
  store.actions.toggleSidebar();
  assert.equal(store.layout.sidebar, 0);
  assert.deepEqual(h.saved, preference({ sidebarWidth: 340, sidebarCollapsed: true }));
  store.actions.toggleSidebar();
  assert.equal(store.layout.sidebar, 340);
  assert.deepEqual(h.saved, preference({ sidebarWidth: 340 }));

  store.actions.openRightbar(true, false);
  store.actions.setRightbar(690);
  assert.deepEqual(h.saved, preference({ sidebarWidth: 340, rightbarWidth: 690 }));
  assert.equal(h.writes.length, 4);
  store.actions.setSidebar(340);
  store.actions.setRightbar(690);
  store.actions.closeRightbar();
  store.actions.setViewportWidth(1240);
  assert.equal(h.writes.length, 4);
  assert.ok(h.writes.every(([key]) => key === storageKey));
});

test("重启恢复展开左栏和右栏宽度，右栏打开时保留恢复值", t => {
  const first = harness(t);
  first.start();
  first.store.actions.setSidebar(356);
  first.store.actions.openRightbar(true, false);
  first.store.actions.setRightbar(610);
  first.dispose();

  const second = harness(t, { raw: first.raw });
  second.start();
  assert.equal(second.store.layout.sidebar, 356);
  assert.equal(second.store.layout.rightbar, 610);
  assert.equal(second.store.layout.rightbarShown, false);
  second.store.actions.openRightbar(true, false);
  assert.equal(second.store.layout.rightbar, 610);
  assert.equal(second.writes.length, 0);
});

test("重启恢复宽屏左栏折叠，取消折叠时用上次的 340 px", t => {
  const raw = JSON.stringify(preference({ sidebarWidth: 340, sidebarCollapsed: true }));
  const h = harness(t, { raw });
  h.start();
  assert.equal(h.store.layout.sidebar, 0);
  assert.equal(h.raw, raw);
  assert.equal(h.writes.length, 0);
  h.store.actions.toggleSidebar();
  assert.equal(h.store.layout.sidebar, 340);
  assert.deepEqual(h.saved, preference({ sidebarWidth: 340 }));
  assert.equal(h.writes.length, 1);
});

test("右栏首次打开采用 DSH 默认宽度，拖拽后才保存", t => {
  const h = harness(t, { store: createLayoutStore(1282) });
  h.start();
  const { actions } = h.store;
  actions.openRightbar(true, false);
  assert.equal(h.store.layout.rightbar, 577);
  assert.equal(h.raw, null);
  actions.closeRightbar();
  actions.setViewportWidth(1600);
  actions.openRightbar(true, false);
  assert.equal(h.store.layout.rightbar, 577);
  assert.equal(h.writes.length, 0);
  actions.setRightbar(752);
  assert.deepEqual(h.saved, preference({ rightbarWidth: 752 }));
  assert.equal(h.writes.length, 1);
});

const clampedRightbarRecord = JSON.stringify(preference({ rightbarWidth: 1000 }));

test("视口及时变宽时，右栏从 896 px 补恢复到 1000 px", t => {
  const h = harness(t, { raw: clampedRightbarRecord });
  h.start();
  const { actions } = h.store;
  assert.equal(h.store.layout.rightbar, 896);
  actions.openRightbar(true, false);
  assert.equal(h.raw, clampedRightbarRecord);
  // 即使左栏变化触发持久化，也应继续保存原来的右栏偏好。
  actions.setSidebar(329);
  assert.deepEqual(h.saved, preference({ sidebarWidth: 329, rightbarWidth: 1000 }));
  h.advance(9_999);
  actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 1000);
  assert.equal(h.writes.length, 1);
});

test("恢复等待期内拖拽右栏会取消补恢复并立即保存新宽度", t => {
  const h = harness(t, { raw: clampedRightbarRecord });
  h.start();
  assert.equal(h.store.layout.rightbar, 896);
  h.advance(1_000);
  h.store.actions.openRightbar(true, false);
  h.store.actions.setRightbar(700);
  assert.deepEqual(h.saved, preference({ rightbarWidth: 700 }));
  h.store.actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 700);
  assert.equal(h.writes.length, 1);
});

test("视口超过恢复期限才变宽时，右栏保留当前宽度和原记录", t => {
  const h = harness(t, { raw: clampedRightbarRecord });
  h.start();
  assert.equal(h.store.layout.rightbar, 896);
  h.advance(10_001);
  h.store.actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 896);
  assert.equal(h.raw, clampedRightbarRecord);
  assert.equal(h.writes.length, 0);
});

test("单击受挤压的右栏分隔线保留 1000 px 偏好和待补恢复", t => {
  const document = createPointerDocument();
  const h = harness(t, { raw: clampedRightbarRecord, document });
  h.start();
  const { actions } = h.store;
  actions.openRightbar(true, false);
  assert.equal(h.store.layout.rightbar, 896);

  const click = grabRightbar(document, h.store, 600);
  click.move(1000, true); // 纵向移动会触发宿主的 rAF，横向位移仍为零。
  click.release();
  assert.ok(h.store.calls.some(([action, width]) => action === "setRightbar" && width === 600));
  assert.equal(h.raw, clampedRightbarRecord);
  assert.equal(h.store.layout.rightbar, 896);
  assert.equal(h.writes.length, 0);
  actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 1000);
});

test("无存档时单击被挤压的右栏，放宽后补回首次打开的 864 px 且不落盘", t => {
  const document = createPointerDocument();
  const store = createLayoutStore(1920);
  const h = harness(t, { store, document });
  h.start();
  const { actions } = store;
  actions.openRightbar(true, false);
  assert.equal(store.layout.rightbar, 864);

  actions.setViewportWidth(1100);
  grabRightbar(document, store, 420).release();
  assert.equal(store.layout.rightbar, 770);
  actions.setViewportWidth(1920);
  assert.equal(store.layout.rightbar, 864);
  assert.equal(h.raw, null);
  assert.equal(h.writes.length, 0);
});

test("启动恢复超时后单击右栏，放宽仍保留 896 px 和原来的 1000 px 存档", t => {
  const document = createPointerDocument();
  const h = harness(t, { raw: clampedRightbarRecord, document });
  h.start();
  const { actions } = h.store;
  actions.openRightbar(true, false);
  assert.equal(h.store.layout.rightbar, 896);

  h.advance(10_001);
  grabRightbar(document, h.store, 600).release();
  assert.equal(h.store.layout.rightbar, 896);
  actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 896);
  assert.equal(h.raw, clampedRightbarRecord);
  assert.equal(h.writes.length, 0);
});

test("恢复完成后，缩窄并单击受挤压的右栏，超过 10 秒仍会补回 1000 px", t => {
  const document = createPointerDocument();
  const store = createLayoutStore(1920);
  const h = harness(t, { store, raw: clampedRightbarRecord, document });
  h.start();
  const { actions } = store;
  actions.openRightbar(true, false);
  assert.equal(store.layout.rightbar, 1000);

  actions.setViewportWidth(1280);
  grabRightbar(document, store, 600).release();
  assert.equal(store.layout.rightbar, 896);
  h.advance(10_001);
  actions.setViewportWidth(1920);
  assert.equal(store.layout.rightbar, 1000);
  assert.equal(h.raw, clampedRightbarRecord);
  assert.equal(h.writes.length, 0);

  actions.setViewportWidth(1280);
  grabRightbar(document, store, 600).release();
  const drag = grabRightbar(document, store, 600);
  drag.move(704, true);
  drag.release(704);
  actions.setViewportWidth(1920);
  assert.equal(store.layout.rightbar, 896);
  assert.equal(h.saved.rightbarWidth, 896);
  assert.equal(h.writes.length, 1);
});

test("拖拽右栏触及 896 px 上限，宽度未变也保存新偏好并取消补恢复", t => {
  const document = createPointerDocument();
  const h = harness(t, { raw: clampedRightbarRecord, document });
  h.start();
  const { actions } = h.store;
  actions.openRightbar(true, false);
  const before = h.store.getSnapshot();
  assert.equal(before.layoutInfo.rightbar, 896);

  const drag = grabRightbar(document, h.store, 600);
  drag.move(800);
  drag.release(680);
  assert.deepEqual(h.store.calls.at(-1), ["setRightbar", 920]);
  assert.equal(h.store.getSnapshot(), before);
  assert.deepEqual(h.saved, preference({ rightbarWidth: 896 }));
  actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 896);
  assert.equal(h.writes.length, 1);
});

test("触顶拖拽未松手时放宽视口会暂停补恢复，松手后保存 896 px", t => {
  const document = createPointerDocument();
  const h = harness(t, { raw: clampedRightbarRecord, document });
  h.start();
  const { actions } = h.store;
  actions.openRightbar(true, false);
  const drag = grabRightbar(document, h.store, 600);
  drag.move(704, true);
  assert.equal(h.store.layout.rightbar, 896);

  actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 896);
  assert.equal(h.raw, clampedRightbarRecord);
  drag.release(704);
  assert.equal(h.store.layout.rightbar, 896);
  assert.equal(h.saved.rightbarWidth, 896);
  actions.setViewportWidth(2000);
  assert.equal(h.store.layout.rightbar, 896);
  assert.equal(h.writes.length, 1);
});

test("触顶拖拽期间放宽视口，取消手势后补回 1000 px", t => {
  const document = createPointerDocument();
  const h = harness(t, { raw: clampedRightbarRecord, document });
  h.start();
  const { actions } = h.store;
  actions.openRightbar(true, false);
  const drag = grabRightbar(document, h.store, 600);
  drag.move(704, true);
  assert.equal(h.store.layout.rightbar, 896);

  actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 896);
  drag.move(680, true);
  assert.equal(h.store.layout.rightbar, 920);
  assert.equal(h.raw, clampedRightbarRecord);
  drag.cancel();
  assert.equal(h.store.layout.rightbar, 1000);
  assert.equal(h.raw, clampedRightbarRecord);
  assert.equal(h.writes.length, 0);
});

test("取消右栏手势后，下一次单击仍保留待补恢复", t => {
  const document = createPointerDocument();
  const h = harness(t, { raw: clampedRightbarRecord, document });
  h.start();
  const drag = grabRightbar(document, h.store, 600);
  drag.move(800);
  drag.cancel();
  grabRightbar(document, h.store, 600).release();
  assert.equal(h.writes.length, 0);
  h.store.actions.setViewportWidth(1920);
  assert.equal(h.store.layout.rightbar, 1000);
});

const collapsedRecord = JSON.stringify(preference({ sidebarCollapsed: true }));

test("窄屏启动不切换左栏，10 秒内到达 1024 px 才自动折叠", t => {
  const h = harness(t, { store: createLayoutStore(800), raw: collapsedRecord });
  h.start();
  assert.equal(h.store.layout.narrowExpanded, false);
  assert.deepEqual(h.store.calls, []);
  h.advance(9_999);
  h.store.actions.setViewportWidth(1023);
  assert.equal(h.store.layout.sidebar, 280);
  h.store.actions.setViewportWidth(1024);
  assert.equal(h.store.layout.sidebar, 0);
  assert.equal(h.store.layout.narrowExpanded, false);
  assert.equal(h.raw, collapsedRecord);
  assert.equal(h.writes.length, 0);
});

test("窄屏用户主动展开会取消待折叠，变宽时保留上次的 340 px", t => {
  const raw = JSON.stringify(preference({ sidebarWidth: 340, sidebarCollapsed: true }));
  const h = harness(t, { store: createLayoutStore(740), raw });
  h.start();
  assert.equal(h.store.layout.narrowExpanded, false);
  assert.ok(h.store.calls.every(([action]) => action !== "toggleSidebar"));
  h.store.actions.toggleSidebar();
  assert.equal(h.store.layout.narrowExpanded, true);
  // AppFrame.tsx derives its drawer width from the stored sidebar, with a 48 px gutter.
  const { sidebar, viewportWidth } = h.store.layout;
  assert.equal(Math.min(sidebar || 280, Math.max(0, viewportWidth - 48)), 340);
  h.advance(1_000);
  h.store.actions.setViewportWidth(1280);
  assert.equal(h.store.layout.narrowExpanded, false);
  assert.equal(h.store.layout.sidebar, 340);
  assert.equal(h.raw, raw);
  assert.equal(h.writes.length, 0);
});

test("窄屏超过恢复期限才变宽时，保留展开状态和原记录", t => {
  const h = harness(t, { store: createLayoutStore(800), raw: collapsedRecord });
  h.start();
  h.advance(10_001);
  h.store.actions.setViewportWidth(1280);
  assert.equal(h.store.layout.sidebar, 280);
  assert.equal(h.raw, collapsedRecord);
  assert.equal(h.writes.length, 0);
});

test("宽屏折叠后窄屏抽屉恢复 340 px，超过 10 秒返回宽屏也重新折叠", t => {
  const h = harness(t);
  h.start();
  const { actions } = h.store;
  actions.setSidebar(340);
  actions.toggleSidebar();
  assert.equal(h.store.layout.sidebar, 0);
  actions.setViewportWidth(740);
  actions.toggleSidebar();
  assert.equal(h.store.layout.narrowExpanded, true);
  assert.equal(h.store.layout.sidebar, 340);
  assert.deepEqual(h.saved, preference({ sidebarWidth: 340, sidebarCollapsed: true }));
  assert.equal(h.writes.length, 2);

  h.advance(10_001);
  actions.setViewportWidth(1280);
  assert.equal(h.store.layout.narrowExpanded, false);
  assert.equal(h.store.layout.sidebar, 0);
  assert.equal(h.writes.length, 2);
  actions.toggleSidebar();
  assert.equal(h.store.layout.sidebar, 340);
  assert.deepEqual(h.saved, preference({ sidebarWidth: 340 }));
  actions.setSidebar(360);
  actions.setViewportWidth(740);
  actions.setViewportWidth(1280);
  assert.equal(h.store.layout.sidebar, 360);
});

test("从 800 px 缩到 740 px 自动关闭抽屉，保留 10 秒内的宽屏折叠恢复", t => {
  const store = createLayoutStore(800);
  store.actions.toggleSidebar();
  assert.equal(store.layout.narrowExpanded, true);
  const h = harness(t, { store, raw: collapsedRecord });
  h.start();
  store.actions.setViewportWidth(740);
  assert.equal(store.layout.narrowExpanded, false);
  h.advance(9_999);
  store.actions.setViewportWidth(1280);
  assert.equal(store.layout.sidebar, 0);
  assert.equal(h.raw, collapsedRecord);
  assert.equal(h.writes.length, 0);
});

for (const sidebarCollapsed of [false, true]) {
  test(`跨越 768 和 1024 px 响应式断点不改写宽屏折叠偏好 (${sidebarCollapsed})`, t => {
    const raw = JSON.stringify(preference({ sidebarWidth: 340, sidebarCollapsed }));
    const h = harness(t, { raw });
    h.start();
    const { actions } = h.store;
    actions.setViewportWidth(800);
    actions.toggleSidebar();
    assert.equal(h.store.layout.narrowExpanded, true);
    actions.setViewportWidth(768);
    assert.equal(h.store.layout.narrowExpanded, true);
    actions.setViewportWidth(767);
    assert.equal(h.store.layout.narrowExpanded, false);
    actions.toggleSidebar();
    actions.openRightbar(true, false);
    assert.equal(h.store.layout.narrowExpanded, false);
    actions.closeRightbar();
    actions.toggleSidebar();
    actions.setViewportWidth(1024);
    assert.equal(h.store.layout.narrowExpanded, false);
    assert.equal(h.store.layout.sidebar, sidebarCollapsed ? 0 : 340);
    assert.equal(h.raw, raw);
    assert.equal(h.writes.length, 0);
  });
}

test("损坏 JSON 和非法字段按无记录处理，拖拽后可写入有效记录", t => {
  const invalid = [
    "{broken",
    JSON.stringify(preference({ sidebarWidth: 421 })),
    JSON.stringify(preference({ sidebarCollapsed: "true" })),
    JSON.stringify(preference({ rightbarWidth: 299 })),
  ];
  for (const raw of invalid) {
    const h = harness(t, { raw });
    h.start();
    assert.deepEqual(h.store.calls, []);
    assert.equal(h.raw, raw);
    assert.equal(h.writes.length, 0);
    h.store.actions.setSidebar(350);
    assert.deepEqual(h.saved, preference({ sidebarWidth: 350 }));
    assert.equal(h.writes.length, 1);
  }
});

test("更高版本的记录既不恢复，也不覆盖原字节", t => {
  const raw = ' { "schema": 99, "sidebarWidth": 355, "sidebarCollapsed": true, "rightbarWidth": 650 } ';
  const h = harness(t, { raw });
  h.start();
  assert.deepEqual(h.store.calls, []);
  assert.equal(h.store.layout.sidebar, 280);
  assert.equal(h.store.layout.rightbar, null);
  h.store.actions.setSidebar(310);
  h.store.actions.setRightbar(570);
  assert.equal(h.raw, raw);
  assert.equal(h.writes.length, 0);
});

test("root 延迟注册后恢复偏好，HMR 换绑，ctx.effect 卸载释放全部订阅", t => {
  const h = harness(t, { store: null, raw: JSON.stringify(preference({ sidebarWidth: 345 })) });
  h.start();
  assert.equal(h.rootSubscriberCount, 1);
  assert.equal(h.warnings.length, 0);
  const oldStore = createLayoutStore();
  h.setStore(oldStore);
  assert.equal(oldStore.layout.sidebar, 345);
  assert.equal(oldStore.subscriberCount, 1);
  h.setStore(oldStore);
  assert.equal(oldStore.subscriberCount, 1);
  oldStore.actions.setSidebar(353);
  assert.equal(h.saved.sidebarWidth, 353);

  const newStore = createLayoutStore();
  h.setStore(newStore);
  assert.equal(oldStore.subscriberCount, 0);
  assert.equal(newStore.subscriberCount, 1);
  assert.equal(newStore.layout.sidebar, 353);
  oldStore.actions.setSidebar(375);
  assert.equal(h.writes.length, 1);
  newStore.actions.setSidebar(369);
  assert.equal(h.saved.sidebarWidth, 369);
  assert.equal(h.writes.length, 2);

  h.dispose();
  assert.equal(h.rootSubscriberCount, 0);
  assert.equal(newStore.subscriberCount, 0);
  newStore.actions.setSidebar(400);
  oldStore.actions.setSidebar(400);
  const lateStore = createLayoutStore();
  h.setStore(lateStore);
  lateStore.actions.setSidebar(400);
  assert.equal(lateStore.subscriberCount, 0);
  assert.equal(h.writes.length, 2);
});

test("root 微任务合并换绑，卸载释放当前绑定并忽略排队通知", async t => {
  const document = createPointerDocument();
  const raw = JSON.stringify(preference({ sidebarWidth: 345 }));
  const h = harness(t, { raw, document, asyncRoot: true });
  h.start();
  const listenerCount = document.listenerCount;
  assert.ok(listenerCount > 0);
  const skippedStore = createLayoutStore();
  const newStore = createLayoutStore();
  h.setStore(null);
  h.setStore(skippedStore);
  h.setStore(newStore);
  assert.equal(h.store.subscriberCount, 1);
  assert.equal(newStore.subscriberCount, 0);

  await Promise.resolve();
  assert.equal(h.store.subscriberCount, 0);
  assert.deepEqual(skippedStore.calls, []);
  assert.equal(newStore.subscriberCount, 1);
  assert.equal(newStore.layout.sidebar, 345);
  assert.equal(document.listenerCount, listenerCount);
  h.store.actions.setSidebar(360);
  assert.equal(h.writes.length, 0);
  newStore.actions.setSidebar(365);
  assert.equal(h.saved.sidebarWidth, 365);

  const lateStore = createLayoutStore();
  h.setStore(lateStore);
  h.dispose();
  assert.equal(h.rootSubscriberCount, 0);
  assert.equal(document.listenerCount, 0);
  assert.equal(newStore.subscriberCount, 0);
  await Promise.resolve();
  assert.equal(lateStore.subscriberCount, 0);
  assert.deepEqual(lateStore.calls, []);
  assert.equal(document.listenerCount, 0);
  assert.equal(h.writes.length, 1);
});

test("root 或 store.subscribe 返回非函数时降级，迟到通知也不会写入", async t => {
  let notifyRoot;
  const root = harness(t, { configureCtx: ctx => {
    ctx.slots.subscribe = (_slot, listener) => { notifyRoot = listener; return undefined; };
  } });
  assert.doesNotThrow(root.start);
  queueMicrotask(notifyRoot);
  await Promise.resolve();
  assert.equal(root.store.subscriberCount, 0);
  assert.deepEqual(root.store.calls, []);
  assert.equal(root.warnings.length, 1);

  let notifyLayout;
  const store = createLayoutStore();
  store.subscribe = listener => { notifyLayout = listener; return {}; };
  const raw = JSON.stringify(preference({ sidebarWidth: 345 }));
  const layout = harness(t, { store, raw });
  assert.doesNotThrow(layout.start);
  assert.deepEqual(store.calls, []);
  store.actions.setSidebar(370);
  queueMicrotask(notifyLayout);
  await Promise.resolve();
  assert.equal(layout.raw, raw);
  assert.equal(layout.warnings.length, 1);

  const newStore = createLayoutStore();
  layout.setStore(newStore);
  assert.equal(newStore.subscriberCount, 1);
  assert.equal(newStore.layout.sidebar, 345);
});

test("不兼容的宿主 API 或布局快照仅写 warn，调用方不收到异常", t => {
  const missingSlots = harness(t, { configureCtx: ctx => { delete ctx.slots; } });
  assert.doesNotThrow(missingSlots.start);
  assert.match(missingSlots.warnings[0], /window-state/);
  assert.equal(missingSlots.store.subscriberCount, 0);
  assert.equal(missingSlots.writes.length, 0);

  const badStore = createLayoutStore();
  badStore.getSnapshot = () => ({ layoutInfo: { sidebar: -1 } });
  const invalidLayout = harness(t, { store: badStore });
  assert.doesNotThrow(invalidLayout.start);
  assert.doesNotThrow(() => invalidLayout.setStore(badStore));
  assert.match(invalidLayout.warnings[0], /window-state/);
  assert.equal(invalidLayout.warnings.length, 1);
  assert.equal(badStore.subscriberCount, 0);
  assert.equal(invalidLayout.writes.length, 0);
});

for (const [storageErrorAt, error] of [
  ["getter", "SecurityError"], ["read", "SecurityError"], ["write", "QuotaExceededError"],
]) {
  test(`localStorage ${storageErrorAt} 抛出 ${error} 时仅写 warn，侧栏仍可操作`, t => {
    const h = harness(t, { storageErrorAt });
    assert.doesNotThrow(h.start);
    assert.doesNotThrow(() => {
      h.store.actions.setSidebar(340);
      h.store.actions.toggleSidebar();
      h.store.actions.toggleSidebar();
    });
    assert.equal(h.store.layout.sidebar, 340);
    assert.equal(h.raw, null);
    assert.equal(h.writes.length, 0);
    assert.match(h.warnings[0], /localStorage/);
    assert.equal(h.warnings.length, 1);
  });
}
