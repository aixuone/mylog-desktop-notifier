# W44-剪贴板兼容（Electron 44 试验分支）

- 任务来源：张旭男 2026-12-16 反馈「截图后点击√不能完成截图并退出截图功能」
- 环境：`C:\ixuworkspace\wt-electron44-20261215`，分支 `test/electron-44`，Electron 44.12.2（升级试验，未发布）
- 执行人：AI（WorkBuddy）

## 根因（file:line）

1. Electron 44 主进程剪贴板 API 已切换为 W3C 风格（`node_modules/electron/electron.d.ts:7392-7460`）：
   - 有：`clipboard.read()/write(ClipboardItem[])/readText()/writeText()/has()/clear()`
   - 已移除：`clipboard.writeImage` / `clipboard.writeBuffer` / `clipboard.readImage`
   - `clipboard.write` 只接受 `ClipboardItem[]`，传旧 `{ image }` 抛 `clipboard.write expects an array of ClipboardItem`
2. 截图库 `@open-snapora/electron@1.0.7` `dist/main/index.cjs:1036-1076`（`copyPngToClipboard`）先调 `clipboard.write({ image })` → 抛错；回退分支 `writeImage/writeBuffer` 在 44 下均不存在 → 抛错返回。
   悬浮层渲染层 `dist/overlay/assets/main-APx_CW4z.js`（导出按钮处理）catch 后 `dispatch('export-failed')` 显示错误文本，不发送 `overlay:confirm` → 主进程 session 停在 editing，overlay 不隐藏，日志无 `[Screenshot] 完成/已取消/失败`。
3. 项目自身 `main.js` 也用到被移除 API：
   - `workbench-paste-screenshot` 的 `clipboard.readImage()`（原 main.js:4928）
   - `clipboard:copy-image` 的 `clipboard.writeImage(image)`（原 main.js:4945）

## 改动清单

- 新增 `lib/clipboardCompat.js`
  - `installClipboardCompat()`：44.x 上给 `clipboard` 补垫片（实测属性可写）：
    - `clipboard.write({ image })` → 自动转成 `[new ClipboardItem({ 'image/png': Blob })]` 再走原生 `write`
    - 补 `clipboard.writeImage(image)`（库/旧调用方零改动）
    - 旧版 Electron 直接 no-op
  - `writeClipboardImage(image)`：统一写图接口（Promise）
  - `readClipboardImage()`：统一异步读图接口（44 用 `clipboard.read()` → `item.getType('image/png')` → Blob → `nativeImage.createFromBuffer`；旧版走同步 `readImage()`）
- `main.js`
  - 顶部 require 并调用 `installClipboardCompat()`（须早于任何截图/剪贴板使用）
  - `workbench-paste-screenshot` 改 async + `readClipboardImage()`
  - `clipboard:copy-image` 改 async + `writeClipboardImage(image)`
  - 保留 44 试验用诊断：`before-quit`/`process exit` 写 `.test-userdata/exit-trace.log`；`SNAPORA_TEST_TRIGGER=1` 时开 `127.0.0.1:19800/capture` 供自动化触发截图（不影响正常使用，不进生产）
- 未改动 `node_modules/@open-snapora/electron` 源码（升级库不丢补丁）

## 校验结果（Electron 44.12.2 实测）

- 复现：CDP 连 overlay，拖拽框选后点「完成」，overlay 显示 `clipboard.write expects an array of ClipboardItem`，无 `[Screenshot] 完成` 日志。
- 修复后：点「完成」→ 日志 `[Screenshot] 完成 | 输出=copy | bounds=...`，overlay `visibilityState=hidden`、`data-state=waiting`（已退出截图并隐藏），无报错。
- `clipboard.read()` 读回含 `image/png`。
- 自身通道：`electronAPI.copyImage(pngBytes)` 返回 `{ok:true}`；`electronAPI.workbenchPasteScreenshot()` 返回图片文件名。
- 贴图右键复制同一函数 `copyPngToClipboard`（库 index.cjs:1261）走同一垫片，本次未单独手工点验。

## 风险 / 备注

- `clipboard.write` 垫片仅处理旧 `{ image }` 形态；若三方库再传 `{ text }` 等旧 Data 形态不转换（当前库无此用法）。
- 44 新 API 无同步 `readImage`，任何假定同步返回的旧代码需改走 `readClipboardImage()`（本项目已全部覆盖）。
- `html`/`rtf` 等复制能力如后续新需求需按 44 W3C ClipboardItem 形式实现。
- 该修复贴在 `test/electron-44`；若 Electron 44 验收通过，再按发布闸门同步。
