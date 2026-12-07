/**
 * 在 DSH 渲染进程里同步还原侧栏偏好，使用当前源的 localStorage。
 * 本文件由宿主拼入经典脚本，模块加载器提供独立作用域。
 */
window.__ModuleLoader__.load({
  id: "@yrt083/dsh-window-state",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const STORAGE_KEY = "dsh-window-state.sidebar.v1";
    const SCHEMA = 1;
    const SIDEBAR_MIN = 264;
    const SIDEBAR_MAX = 420;
    const SIDEBAR_DEFAULT = 280;
    const SIDEBAR_DRAWER_BREAKPOINT = 768;
    const SIDEBAR_AUTO_COLLAPSE = 1024;
    const RIGHTBAR_MIN = 300;
    const RIGHTBAR_MAX_RATIO = 0.7;
    const RIGHTBAR_DEFAULT_RATIO = 0.45;
    const RESTORE_WAIT_MS = 10_000;

    function isSidebarWidth(width) {
      return Number.isFinite(width) && width >= SIDEBAR_MIN && width <= SIDEBAR_MAX;
    }

    function isRightbarWidth(width) {
      return Number.isFinite(width) && width >= RIGHTBAR_MIN;
    }

    /** 先识别更高版本，再按当前 schema 校验。读取存储失败由调用方处理。 */
    function loadState(storage) {
      const raw = storage.getItem(STORAGE_KEY);
      let state;
      try { state = JSON.parse(raw); } catch { return null; }
      if (typeof state?.schema === "number" && state.schema > SCHEMA) return state;
      if (state?.schema !== SCHEMA || typeof state.sidebarCollapsed !== "boolean" ||
          (state.sidebarWidth !== null && !isSidebarWidth(state.sidebarWidth)) ||
          (state.rightbarWidth !== null && !isRightbarWidth(state.rightbarWidth))) return null;
      return state;
    }

    function readLayout(instance) {
      const info = instance.getSnapshot()?.layoutInfo;
      const { sidebar, rightbar, viewportWidth, narrowExpanded, rightbarShown } = info ?? {};
      if ((sidebar !== 0 && !isSidebarWidth(sidebar)) ||
          (rightbar !== null && !isRightbarWidth(rightbar)) ||
          !Number.isFinite(viewportWidth) || viewportWidth < 0 ||
          (narrowExpanded !== undefined && typeof narrowExpanded !== "boolean") ||
          (rightbarShown !== undefined && typeof rightbarShown !== "boolean")) {
        throw new Error("unexpected layout snapshot");
      }
      return { sidebar, rightbar, viewportWidth, narrowExpanded, rightbarShown };
    }

    function apply(ctx) {
      let warned = false;
      function warnLayout() {
        if (warned) return;
        warned = true;
        try { ctx?.logger?.warn?.("window-state: 无法使用 DSH 侧栏布局，已跳过当前布局"); } catch {}
      }
      let warnedStorage = false;
      function warnStorage() {
        if (warnedStorage) return;
        warnedStorage = true;
        try { ctx?.logger?.warn?.("window-state: 无法读写 localStorage，侧栏偏好可能无法跨启动保留"); } catch {}
      }

      try {
        ctx.effect(() => {
          let storage;
          let preference = null;
          try {
            storage = window.localStorage;
            if (storage) preference = loadState(storage);
            else warnStorage();
          } catch {
            storage = undefined;
            warnStorage();
          }
          if (preference?.schema > SCHEMA) return;

          const slots = ctx.slots;
          const entriesOfRoot = typeof slots?.entriesOfSlot === "function" ? slots.entriesOfSlot : slots?.entries;
          if (typeof entriesOfRoot !== "function" || typeof slots?.subscribe !== "function") {
            warnLayout();
            return;
          }

          let stopped = false;
          let binding = null;
          function disconnectStore() {
            const old = binding;
            binding = null;
            try { old?.removePointerListeners?.(); } catch { warnLayout(); }
            try { old?.unsubscribe?.(); } catch { warnLayout(); }
          }

          function bindStore() {
            if (stopped) return;
            try {
              const entries = entriesOfRoot.call(slots, "root");
              const entry = entries.find((candidate) => typeof candidate?.store?.create === "function");
              if (!entry) {
                disconnectStore();
                if (entries.length > 0) warnLayout();
                return;
              }

              const instance = entry.store.create();
              if (binding && binding.instance === instance) return;
              disconnectStore();
              const actions = instance?.actions;
              if (typeof instance?.getSnapshot !== "function" || typeof instance.subscribe !== "function" ||
                  typeof actions?.setSidebar !== "function" || typeof actions.toggleSidebar !== "function" ||
                  typeof actions.setRightbar !== "function") {
                warnLayout();
                return;
              }

              let previous = readLayout(instance);
              const saved = preference;
              preference ??= {
                schema: SCHEMA,
                sidebarWidth: previous.sidebar || null,
                sidebarCollapsed: previous.viewportWidth >= SIDEBAR_AUTO_COLLAPSE && previous.sidebar === 0,
                rightbarWidth: null,
              };
              const current = { instance, unsubscribe: null, removePointerListeners: null };
              binding = current;
              let writing = false;
              let pendingCollapse = saved?.sidebarCollapsed === true;
              let reapplyWideCollapse = false;
              let pendingRightbar = saved?.rightbarWidth != null;
              let reapplyRightbarTarget = null;
              let rightbarPointer = null;
              // 只在布局变化时检查期限，空闲时无需轮询或定时器。
              const restoreUntil = Date.now() + RESTORE_WAIT_MS;

              /** 宿主同步通知订阅者，调用结束后读取动作实际生效的值。 */
              function writeLayout(action) {
                writing = true;
                try {
                  action();
                  return readLayout(instance);
                } finally {
                  writing = false;
                }
              }

              function restoreCollapse(now) {
                if (now.viewportWidth < SIDEBAR_AUTO_COLLAPSE || (!pendingCollapse && !reapplyWideCollapse)) return now;
                pendingCollapse = false;
                reapplyWideCollapse = false;
                return preference.sidebarCollapsed && now.sidebar !== 0
                  ? writeLayout(() => actions.toggleSidebar()) : now;
              }

              function restoreRightbar(now, target) {
                return now.rightbar === target ? now : writeLayout(() => actions.setRightbar(target));
              }

              function rightbarIsClamped(now, target) {
                // 宿主先取整再按视口截断，记录可能来自上一次截断的上限。
                return now.rightbar < Math.min(target, Math.round(target));
              }

              function onLayoutChange({ rightbarDragEnded = false, rightbarDragCanceled = false } = {}) {
                if (binding !== current || writing) return;
                try {
                  let now = readLayout(instance);
                  const next = { ...preference };
                  const wide = now.viewportWidth >= SIDEBAR_AUTO_COLLAPSE;
                  const wasWide = previous.viewportWidth >= SIDEBAR_AUTO_COLLAPSE;
                  const sameDrawerMode = (now.viewportWidth < SIDEBAR_DRAWER_BREAKPOINT) ===
                    (previous.viewportWidth < SIDEBAR_DRAWER_BREAKPOINT);
                  const openingRightbar = now.rightbarShown === true && previous.rightbarShown !== true;

                  if (Date.now() >= restoreUntil) {
                    pendingCollapse = false;
                    pendingRightbar = false;
                  }

                  // 断点切换会重置窄屏覆盖层。仅把同一模式下的变化视为侧栏操作。
                  if (wide === wasWide && now.sidebar !== previous.sidebar) {
                    pendingCollapse = false;
                    if (wide) {
                      reapplyWideCollapse = false;
                      next.sidebarCollapsed = now.sidebar === 0;
                    }
                    if (now.sidebar !== 0) {
                      if (wide && previous.sidebar === 0 && now.sidebar === SIDEBAR_DEFAULT &&
                          preference.sidebarWidth !== null && preference.sidebarWidth !== SIDEBAR_DEFAULT) {
                        now = writeLayout(() => actions.setSidebar(preference.sidebarWidth));
                      }
                      next.sidebarWidth = now.sidebar;
                    } else if (wide) {
                      next.sidebarWidth ??= previous.sidebar;
                    }
                  }
                  // 窄屏打开右栏时，宿主也会收起左栏覆盖层。
                  if (!wide && !wasWide && sameDrawerMode && !openingRightbar &&
                      now.narrowExpanded !== previous.narrowExpanded) {
                    pendingCollapse = false;
                    if (now.narrowExpanded === true && now.sidebar === 0 &&
                        isSidebarWidth(preference.sidebarWidth) && preference.sidebarWidth !== SIDEBAR_DEFAULT) {
                      now = writeLayout(() => actions.setSidebar(preference.sidebarWidth));
                      // 抽屉临时借用宽屏侧栏宽度，返回宽屏时还原折叠，不受启动期限限制。
                      reapplyWideCollapse = preference.sidebarCollapsed;
                    }
                  }

                  const rightbarChanged = now.rightbar !== previous.rightbar;
                  // 覆盖零位移的 rAF 更新和同步松手派发，派发结束后照常接受 store 更新。
                  const activeRightbarPointer = rightbarPointer &&
                    (!rightbarPointer.upEvent || rightbarPointer.upEvent.eventPhase !== 0);
                  const draggingRightbar = activeRightbarPointer && rightbarPointer.moved;
                  if (rightbarChanged && activeRightbarPointer && !draggingRightbar) {
                    // 单击回滚到点击前的宽度；若被截断，保留目标等视口放宽。
                    const clickTarget = reapplyRightbarTarget ?? previous.rightbar;
                    if (clickTarget !== null) {
                      now = restoreRightbar(now, clickTarget);
                      reapplyRightbarTarget = rightbarIsClamped(now, clickTarget) ? clickTarget : null;
                    }
                  } else if (rightbarDragEnded || (rightbarChanged && !draggingRightbar)) {
                    pendingRightbar = false;
                    reapplyRightbarTarget = null;
                    const defaultWidth = Math.max(RIGHTBAR_MIN, Math.round(now.viewportWidth * RIGHTBAR_DEFAULT_RATIO));
                    const firstOpen = !rightbarDragEnded && previous.rightbar === null && now.rightbar === defaultWidth &&
                      (openingRightbar || now.rightbarShown === undefined);
                    // 首次打开由宿主按当前视口计算默认值，拖动后才记忆偏好。
                    if (now.rightbar !== null && !firstOpen) {
                      next.rightbarWidth = now.rightbar;
                    }
                  }

                  now = restoreCollapse(now);
                  // 调整视口本身只改变渲染列宽，layoutInfo.rightbar 仍是用户偏好。
                  const rightbarMax = Math.max(RIGHTBAR_MIN, now.viewportWidth * RIGHTBAR_MAX_RATIO);
                  const canRetryRightbar = rightbarDragCanceled ||
                    (now.viewportWidth > previous.viewportWidth && now.rightbar < rightbarMax);
                  const rightbarTarget = pendingRightbar ? preference.rightbarWidth : reapplyRightbarTarget;
                  if (rightbarTarget !== null && !draggingRightbar && canRetryRightbar) {
                    now = restoreRightbar(now, rightbarTarget);
                    pendingRightbar = pendingRightbar && rightbarIsClamped(now, rightbarTarget);
                    if (reapplyRightbarTarget !== null && !rightbarIsClamped(now, reapplyRightbarTarget)) {
                      reapplyRightbarTarget = null;
                    }
                  }
                  previous = now;

                  if (next.sidebarWidth === preference.sidebarWidth &&
                      next.sidebarCollapsed === preference.sidebarCollapsed &&
                      next.rightbarWidth === preference.rightbarWidth) return;
                  preference = next;
                  try { storage?.setItem(STORAGE_KEY, JSON.stringify(preference)); } catch { warnStorage(); }
                } catch {
                  disconnectStore();
                  warnLayout();
                }
              }

              const unsubscribe = instance.subscribe(() => onLayoutChange());
              if (typeof unsubscribe !== "function") throw new Error("missing layout unsubscribe");
              current.unsubscribe = unsubscribe;

              const document = globalThis.document;
              if (typeof document?.addEventListener === "function" && typeof document.removeEventListener === "function") {
                const captureHandlers = {
                  pointerdown(event) {
                    if (rightbarPointer && !rightbarPointer.upEvent) return;
                    if (event.button !== 0 || !event.target?.closest?.('[data-side="rightbar"]')) return;
                    rightbarPointer = {
                      pointerId: event.pointerId, originX: event.clientX,
                      startViewportWidth: previous.viewportWidth, moved: false, upEvent: null,
                    };
                  },
                  pointermove(event) {
                    if (rightbarPointer?.pointerId === event.pointerId && event.clientX !== rightbarPointer.originX) {
                      rightbarPointer.moved = true;
                    }
                  },
                  pointerup(event) {
                    if (rightbarPointer?.pointerId !== event.pointerId) return;
                    captureHandlers.pointermove(event);
                    rightbarPointer.upEvent = event;
                  },
                  pointercancel(event) {
                    if (rightbarPointer?.pointerId !== event.pointerId) return;
                    const { moved, startViewportWidth } = rightbarPointer;
                    rightbarPointer = null;
                    if (moved && previous.viewportWidth > startViewportWidth) {
                      onLayoutChange({ rightbarDragCanceled: true });
                    }
                  },
                };
                function finishRightbarPointer(event) {
                  if (rightbarPointer?.upEvent !== event) return;
                  const { moved } = rightbarPointer;
                  rightbarPointer = null;
                  // 冒泡到 document 时，宿主已提交最终宽度，即使值相同也要记忆。
                  if (moved) onLayoutChange({ rightbarDragEnded: true });
                }
                current.removePointerListeners = () => {
                  for (const [type, handler] of Object.entries(captureHandlers)) {
                    document.removeEventListener(type, handler, true);
                  }
                  document.removeEventListener("pointerup", finishRightbarPointer);
                  rightbarPointer = null;
                };
                for (const [type, handler] of Object.entries(captureHandlers)) {
                  document.addEventListener(type, handler, true);
                }
                document.addEventListener("pointerup", finishRightbarPointer);
              }
              if (pendingCollapse && previous.viewportWidth >= SIDEBAR_AUTO_COLLAPSE) {
                previous = restoreCollapse(previous);
              } else if (saved?.sidebarWidth != null && previous.sidebar !== saved.sidebarWidth &&
                         (!pendingCollapse || previous.sidebar !== 0)) {
                // 窄屏先恢复覆盖层宽度，不切换其展开状态，也不清除已生效的宽屏折叠。
                previous = writeLayout(() => actions.setSidebar(saved.sidebarWidth));
              }
              if (pendingRightbar) {
                previous = restoreRightbar(previous, preference.rightbarWidth);
                pendingRightbar = rightbarIsClamped(previous, preference.rightbarWidth);
              }
            } catch {
              disconnectStore();
              warnLayout();
            }
          }

          let unsubscribeRoot;
          try {
            unsubscribeRoot = slots.subscribe("root", bindStore);
            if (typeof unsubscribeRoot !== "function") throw new Error("missing root unsubscribe");
          } catch {
            stopped = true;
            disconnectStore();
            warnLayout();
            return;
          }
          bindStore();
          return () => {
            stopped = true;
            disconnectStore();
            try { unsubscribeRoot(); } catch { warnLayout(); }
          };
        }, "dsh-window-state: 侧栏状态记忆");
      } catch {
        warnLayout();
      }
    }

    exports.name = "dsh-window-state-client";
    exports.inject = ["slots", "layout"];
    exports.apply = apply;
    return module.exports;
  },
});
