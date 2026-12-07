# 窗口状态记忆 · @yrt083/dsh-window-state

[English](./README.en.md) | 中文

让 **DeepSeek Harness 桌面版**记住主窗口的尺寸、位置与最大化状态，以及左侧栏的宽度和折叠状态、右侧栏的宽度。

## 平台

- **主窗口状态仅 Windows 支持。** 通过 Win32 的 `user32.dll` 读写。
- **侧栏状态支持 Windows、macOS 和 Linux。** 通过 DSH 渲染进程中的 `localStorage` 同步读写。

## 安装与更新

从 npm 安装（推荐，可在 DSH 内置插件管理器中自动检查并一键更新）：

```sh
dsh plugin --profile desktop add @yrt083/dsh-window-state
```

或在 DSH 设置面板的插件管理页直接输入 `@yrt083/dsh-window-state` 安装。**安装后需重启 DSH。**

- **更新**：从 npm 安装后，后续新版本可直接在 DSH 设置 → 插件管理中点击更新。
- **从旧版迁移**：如果你之前通过本地路径或 GitHub 安装过 `dsh-window-state`，请先卸载旧版，再安装 `@yrt083/dsh-window-state`（状态文件 `~/.dsh/window-state.json` 通用，不会丢失）。

从源码安装（开发调试）：

```sh
git clone https://github.com/yrt083/dsh-window-state.git
cd dsh-window-state
npm install
dsh plugin --profile desktop add .
```

## 使用

装上即可，没有配置项。

### 主窗口

- **第一次运行**：沿用当前窗口，开始记录。
- **之后**：窗口尺寸、位置或最大化状态变化时自动记录（每半秒检查一次）。
- **下次启动**：恢复上次的小窗口尺寸、位置与最大化状态，并跨轮询验证。失败或被启动流程重置回默认态时最多重试 10 秒；还原生效后若检测到用户主动缩放、移动或取消最大化，会立即放行并开始记录，不会把窗口弹回旧状态。

支持开机后先在后台运行、稍后再打开窗口。前 90 秒每半秒查找一次主窗口，之后每 5 秒继续查找，直到窗口出现或插件停用；隐藏的窗口不会被强行显示，也不会覆盖旧记录。

启动验证完成后，正常退出 DSH 时会再记录一次最终值。Windows 关机或重启跳过插件清理时，会使用最近一次轮询保存的状态。关机前最后半秒内的调整仍可能丢失。

每次更新先将临时文件写入并刷新到磁盘，再替换旧记录。还原失败或临时文件写入被中断时，不会用启动默认值覆盖上一次完整记录。10 秒内仍无法验证还原结果时，插件会记录警告，并停止记录该窗口以保留旧状态。主窗口被销毁并重新创建时，会从最新成功保存的状态重新还原。

想重置，删掉状态文件：

```powershell
Remove-Item "$env:USERPROFILE\.dsh\window-state.json"
```

### 侧边栏

- **左侧栏**记住上次展开的宽度（264–420 px，默认 280 px）。在宽度至少 1024 px 的布局中，还会记住是否折叠。折叠后再展开时会恢复上次展开的宽度。
- **右侧栏**首次打开时由 DSH 按当时视口宽度的 45%（至少 300 px）设置默认宽度。拖动调整后会记住宽度。恢复时由 DSH 按当前视口限制宽度，最小为 300 px，上限为视口宽度的 70%（至少 300 px）。

侧栏偏好单独保存在桌面渲染进程 `dsh-app://app/` 的 `localStorage` 中，键为 `dsh-window-state.sidebar.v1`。损坏的记录视为无记录，更高版本的记录会原样保留。要重置侧栏，在 DSH 的开发者工具控制台运行下面的命令，再立即重新加载页面或重启 DSH。

```js
localStorage.removeItem("dsh-window-state.sidebar.v1");
```

## 状态文件

`$DSH_HOME/window-state.json`（默认 `~/.dsh/window-state.json`）：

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

文件损坏或缺少必需字段时，插件视为"无记录"，沿用当前窗口而不套用可疑数据。更高版本 schema 的文件不会被还原，也不会被覆盖。

## 可调参数

`lib/index.js` 顶部：

| 常量 | 默认 | 含义 |
|---|---|---|
| `POLL_MS` | `500` | 检查间隔（毫秒） |
| `WAIT_MS` | `90000` | 等待主窗口多久后改为低频查找（毫秒） |
| `DISCOVERY_RETRY_MS` | `5000` | 长时间等待主窗口时的查找间隔（毫秒） |
| `RESTORE_SETTLE_MS` | `4000` | 还原状态稳定多久后开始记录（毫秒） |
| `RESTORE_WAIT_MS` | `10000` | 每个窗口的还原重试时限（毫秒） |

`lib/geometry.js` 顶部的 `MIN_W` / `MIN_H` 决定多大的窗口才被视为主窗口。

## 安全边界

插件**只操作宿主自己的窗口**：目标窗口所属进程的可执行文件必须与插件进程的 `process.execPath` 相同，否则一律跳过；写窗口前会再校验一次（句柄可能被系统复用）。

这条门禁是必需的，不是锦上添花：早期版本在找不到宿主窗口时会退回到「标题含 DeepSeek 的最大窗口」，结果是浏览器只要打开一个标题含 "DeepSeek" 的页面，就会被误认成主窗口并被改写几何。按标题猜测的逻辑已彻底移除。

## 已知限制

- **窗口会以默认尺寸短暂闪现一次。** 插件只能在窗口出现后调整它；创建时的默认尺寸硬编码在官方 `app.asar` 里。
- **不跟踪全屏**，只记录正常态与最大化。
- **强杀、崩溃或断电时**，最后一次调整可能丢失（此时以轮询记录为准）。
- 不含窗口吸附或分屏逻辑，不改变 Windows 的贴靠行为。
- 若官方桌面版未来自己实现了窗口状态持久化，本插件应卸载。
- 窄屏的左栏覆盖层由 DSH 管理，右栏的显示和全屏状态也由 DSH 决定。侧栏的实际显示宽度还受当前布局可用空间影响。
- 启动时若视口太窄，插件最多等 10 秒补恢复左栏折叠态和受限的右栏宽度。超时后保留之前的记录。侧栏记录存放在本地，会随 DSH 站点数据一起清除。

## 开发

```sh
npm test              # 全部八套
npm run test:manifest # 包清单与发布入口（任意平台）
npm run test:unit     # 几何计算（任意平台）
npm run test:lifecycle # 还原与关机回归测试（任意平台）
npm run test:sidebar  # 侧栏状态记忆（任意平台）
npm run test:windows  # FFI 与窗口行为
npm run test:e2e      # 端到端加载
npm run test:dispose  # 退出前记录
npm run test:safety   # 不误伤其他程序（安全边界）
```

`test:manifest`、`test:unit`、`test:lifecycle` 和 `test:sidebar` 在任意平台可跑。生命周期测试使用隔离的文件系统、Win32 模拟与虚拟时钟，VM 模块参数可能产生实验性功能警告。侧栏测试在 Node.js 中执行真实客户端脚本，模拟 DSH 布局和本地存储。其余四套需要真实 Windows 与 DSH 环境——插件只操作 `execPath` 相同的进程，用系统 node 运行时它会（正确地）拒绝任何 DSH 窗口，因此这些套件会跳过依赖真实窗口的断言：

```powershell
$env:ELECTRON_RUN_AS_NODE=1
& "<DSH 安装目录>\DeepSeek Harness.exe" test/safety.host.mjs
```

## 社区

感谢 [LINUX DO](https://linux.do) 社区提供开放、友善的技术交流平台

## 许可

MIT
