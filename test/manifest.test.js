/**
 * 交付前清单校验：确认项目自洽、可被他人使用。
 * 用法: node test/manifest.test.js
 */
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const clientEntry = "lib/client.js";
const testEntries = [
  "test/manifest.test.js",
  "test/geometry.test.js",
  "test/lifecycle.test.js",
  "test/sidebar.test.js",
  "test/integration.windows.mjs",
  "test/e2e.host.mjs",
  "test/dispose.host.mjs",
  "test/safety.host.mjs",
];

let n = 0;
const ok = (label, fn) => { fn(); n++; console.log(`  PASS  ${label}`); };
const exists = (p) => existsSync(join(ROOT, p));

console.log("包清单");
ok("name 合法（支持可选 scope 与小写连字符）", () => assert.match(pkg.name, /^(@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9-]*$/));
if (pkg.name.startsWith("@")) {
  ok("scoped 包声明 publishConfig.access=public", () => assert.equal(pkg.publishConfig?.access, "public"));
}
ok("version 语义化", () => assert.match(pkg.version, /^\d+\.\d+\.\d+/));
ok("description 存在", () => assert.ok(pkg.description.length > 20));
ok("license 为 MIT", () => assert.equal(pkg.license, "MIT"));
ok("非 private（可发布）", () => assert.equal("private" in pkg, false));
ok("type 为 module", () => assert.equal(pkg.type, "module"));
// 刻意不声明 os 字段：npm 会据此在非 Windows 平台直接拒绝安装（EBADPLATFORM），
// 而 DSH 插件的惯例是运行时守卫——装上但静默不生效，这样跨平台共用同一份依赖图。
ok("未声明 os 字段（避免非 Windows 平台装不上）", () => assert.equal("os" in pkg, false));

console.log("\n发现与兼容字段");
ok("keywords 含 dsh-plugin（官方 CONTRIBUTING 要求）", () => assert.ok(pkg.keywords.includes("dsh-plugin")));
ok("keywords 含 dsh 与 deepseek-harness", () => {
  assert.ok(pkg.keywords.includes("dsh"));
  assert.ok(pkg.keywords.includes("deepseek-harness"));
});
ok("声明 engines.dsh", () => assert.equal(typeof pkg.engines.dsh, "string"));
ok("声明 engines.node", () => assert.equal(typeof pkg.engines.node, "string"));
ok("声明 repository / homepage / bugs", () => {
  assert.ok(pkg.repository.url.startsWith("git+https://"));
  assert.ok(pkg.homepage.startsWith("https://"));
  assert.ok(pkg.bugs.url.startsWith("https://"));
});

console.log("\n入口与 dsh 清单");
ok("main 指向存在的文件", () => { assert.ok(isValidMain(pkg.main)); });
function isValidMain(m) { assert.equal(typeof m, "string"); assert.ok(existsSync(join(ROOT, m))); return true; }
ok("exports 覆盖 . / client / cordis.patch.yml / package.json", () => {
  assert.deepEqual(Object.keys(pkg.exports).sort(), [".", "./client", "./cordis.patch.yml", "./package.json"]);
  assert.equal(pkg.exports["./client"], `./${clientEntry}`);
});
ok("dsh.bundle.patch 指向存在的文件", () => {
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  assert.ok(existsSync(join(ROOT, "cordis.patch.yml")));
});
ok("dsh.manifestVersion 为 1", () => assert.equal(pkg.dsh.manifestVersion, 1));
ok("dsh.displayName 为中文", () => assert.match(pkg.dsh.displayName, /[\u4e00-\u9fa5]/));
ok("dsh.client 声明 web 平台和所需的渲染、布局依赖", () => {
  assert.equal(pkg.dsh.client.platform, "web");
  assert.ok(Array.isArray(pkg.dsh.client.inject));
  assert.ok(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-renderer"));
  assert.ok(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-layout"));
});
ok("客户端入口存在，并以经典脚本注册同名模块", () => {
  assert.ok(exists(clientEntry), `${clientEntry} 缺失`);
  // 以 Script 解析，顶层 import/export 声明会直接报语法错误。
  const script = new Script(readFileSync(join(ROOT, clientEntry), "utf8"), { filename: clientEntry });
  const registrations = [];
  script.runInNewContext({ window: { __ModuleLoader__: { load: entry => registrations.push(entry) } } });
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].id, pkg.name);
  assert.equal(typeof registrations[0].factory, "function");
});

console.log("\n补丁内容");
ok("补丁插入行且引用本包名", () => {
  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  assert.ok(patch.includes("insert:"));
  assert.ok(patch.includes(pkg.name));
});

console.log("\n文件完整性");
for (const f of pkg.files) {
  if (f.includes("*")) continue;
  ok(`files 声明的 ${f} 存在`, () => assert.ok(existsSync(join(ROOT, f)), `${f} 缺失`));
}
ok("存在 .gitignore", () => assert.ok(existsSync(join(ROOT, ".gitignore"))));
// 测试不进发布包：使用者从 npm 装到 node_modules 后不会去跑测试，
// 那些断言是给贡献者（clone 仓库）用的。发布包只带运行所需文件。
ok("files 白名单不含 test（发布包只带运行所需）", () => {
  assert.ok(pkg.files.every(f => !/^(?:\.\/)?test(?:[/\\]|$)/.test(f)));
});
ok("存在全部测试入口", () => {
  for (const f of testEntries) {
    assert.ok(exists(f), `${f} 缺失`);
  }
});
ok("scripts.test 覆盖全部八套测试，侧栏测试可单独运行", () => {
  const commands = pkg.scripts.test.split(/\s*&&\s*/);
  for (const f of testEntries) {
    assert.ok(commands.some(command => command.startsWith("node ") && command.endsWith(` ${f}`)),
      `scripts.test 未覆盖 ${f}`);
  }
  assert.equal(pkg.scripts["test:sidebar"], "node test/sidebar.test.js");
});

console.log("\n依赖策略");
// koffi 必须留在 devDependencies：放进 dependencies 会让 pnpm 因
// `ERR_PNPM_IGNORED_BUILDS` 以退出码 1 结束，而 DSH 把该错误归类为安装失败
// （见 dsh-plugin-manager 的 install-failure.js）。运行时改从宿主借——
// dsh-desktop-host 自带 koffi，其入口路径即 process.argv[1]。
ok("koffi 不在 dependencies 中（否则 pnpm 安装会报 build-blocked 失败）", () => {
  assert.equal("dependencies" in pkg ? pkg.dependencies.koffi : undefined, undefined);
});
ok("koffi 声明在 devDependencies 供本地测试", () => {
  assert.match(pkg.devDependencies.koffi, /^\^\d+\.\d+\.\d+$/);
});
ok("无任何运行时 dependencies（全靠宿主提供能力）", () => {
  assert.equal(pkg.dependencies, undefined);
});
ok("未声明 optionalDependencies 藏 koffi（实测同样触发 build-blocked）", () => {
  assert.equal(pkg.optionalDependencies, undefined);
});

console.log("\n文档一致性");
const zh = readFileSync(join(ROOT, "README.md"), "utf8");
const en = readFileSync(join(ROOT, "README.en.md"), "utf8");
ok("中英文 README 互链", () => {
  assert.ok(zh.includes("./README.en.md"));
  assert.ok(en.includes("./README.md"));
});
ok("README 未残留旧字段名（maximized 而非 isMaximized）", () => {
  assert.ok(!zh.includes("isMaximized"));
  assert.ok(!en.includes("isMaximized"));
});
ok("README 说明主窗口与侧栏各自支持的平台", () => {
  assert.match(zh, /主窗口状态仅 Windows/);
  assert.match(en, /main window state is Windows only/i);
  assert.match(zh, /侧栏状态支持 Windows、macOS 和 Linux/);
  assert.match(en, /sidebar preferences work on Windows, macOS, and Linux/i);
});
ok("README 分别说明主窗口状态文件、侧栏存储键和重置方法", () => {
  for (const doc of [zh, en]) {
    assert.ok(doc.includes("$DSH_HOME/window-state.json"));
    assert.ok(doc.includes('localStorage.removeItem("dsh-window-state.sidebar.v1")'));
    assert.ok(doc.includes("dsh-app://app/"));
  }
});
ok("README 测试命令与清单一致", () => {
  assert.match(zh, /npm test\s+# 全部八套/);
  assert.match(en, /npm test\s+# all eight suites/);
  for (const name of Object.keys(pkg.scripts).filter(name => name.startsWith("test:"))) {
    assert.ok(zh.includes(`npm run ${name}`) && en.includes(`npm run ${name}`), `README 缺少 ${name}`);
  }
});

console.log("\n源码卫生");
const serverSources = ["lib/index.js", "lib/win32.js", "lib/geometry.js"];
const readSources = files => files.map(f => readFileSync(join(ROOT, f), "utf8")).join("\n");
const src = readSources([...serverSources, clientEntry]);
ok("无遗留的调试输出", () => {
  assert.doesNotMatch(src, /\bconsole\s*(?:\?\.|\.)\s*(?:log|debug)\s*(?:\?\.)?\s*\(/);
});
ok("无误提交的绝对路径", () => {
  assert.doesNotMatch(src, /\b[A-Za-z]:[\\/]|["'`]\\{2,}[\w.-]+\\+[\w.$-]+/, "源码里不应含 Windows 绝对路径");
  assert.doesNotMatch(src, /["'`]\/[\w.-]|\/(?:Users|home)\//, "源码里不应含 POSIX 绝对路径");
});
ok("无用户名字样泄漏", () => {
  const username = (process.env.USERNAME || process.env.USER || "").toLowerCase();
  if (username) {
    const escapedName = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sourcePaths = src.toLowerCase().replace(/\\+/g, "/");
    const profilePath = new RegExp(`\\b(?:users|home)/${escapedName}(?=/|["'\`\\s]|$)`);
    assert.doesNotMatch(sourcePaths, profilePath, "源码里不应含本机用户目录");
  }
});
ok("无 TODO / FIXME 遗留", () => assert.ok(!/\b(TODO|FIXME|XXX)\b/.test(src)));
ok("导出契约完整", () => {
  const server = readSources(serverSources);
  assert.match(server, /export const name/);
  assert.match(server, /export const inject/);
  assert.match(server, /export function apply/);
});

console.log(`\nmanifest.test.js: ${n} 项通过`);
