# W48-验收目录迁移到 44 环境 + 同步 desktop-notifier + 更新 AI 协作规则

- 任务来源：张旭男 2026-12-16 指令：「以后你就是验收目录了。修改规则，让其他 AI 照着做，做好功能同步到你这让我验收。你先把你的现状和代码同步给 desktop-notifier，让它跟你一样，让他也跟着升升级。」
- 执行人：AI（WorkBuddy）

## 1. 验收目录变更
- 新验收目录（唯一）：`C:\ixuworkspace\wt-electron44-20261215`（分支 `test/electron-44`，Electron 44.12.2）
- 旧验收目录 `C:\ixuworkspace\wt-integration-20261211`（`pm-integration-20261211`）→ 停用，仅存档。

## 2. desktop-notifier 同步为 44 基线
- 目标仓库：`C:\ixuworkspace\mylog-pc\desktop-notifier`（与 44 worktree 共享 .git 对象）
- 原状态：分支 `feat/email-aliyun-inbox`（ahead origin 1 = e65aba0 通知窗位置记忆/多显示器归位等，**不在 44 中**）+ 两个未提交修改（R21 昵称表情，已在 44 中）。
- 操作：
  1. `git stash push -m "pre-sync-to-electron44 2026-12-16..."` 保存未提交修改（R21 已在 44 内）。
  2. `git checkout -b feat/electron-44 5a423e8`（checkout 到 `test/electron-44` 同一提交）。
  3. `npm install`（ELECTRON_MIRROR=npmmirror）→ postinstall 自动运行 `scripts/patch-snapora.cjs`（5 处补丁已应用）。
  4. electron 二进制 npm 未自动下载 → `cd node_modules/electron && ELECTRON_MIRROR=... node install.js`；实测 `electron 44.12.2 / node 24.23.0 / chrome 152.0.7977.169`。
  5. `node --check main.js`、`node scripts/verify-main-load.js` 通过。
- 保留的备份：本地分支 `feat/email-aliyun-inbox`（e65aba0）、stash 记录、未跟踪 docs/pm/W28+旧探针文件；**未 push、未改远端**。
- 差异结论：desktop-notifier 工作区与 44 验收目录一致（分支提交 5a423e8）；唯一未同步的是旧分支 e65aba0 的旧功能与未跟踪 docs/探针（未进 44 基线）。

## 3. 规则更新（让其他 AI 照做）
- `C:\Users\Administrator\.workbuddy\user-babbf2ca-0bde-4b9c-b428-5297586029da-personal\MEMORY.md`：
  - 重写「验收 → 发布 的标准流程」→ 新增「验收目录 = wt-electron44-20261215」：交付流程、44 专属不可覆盖清单、发布闸门、远端与打包事实、Electron 二进制补装命令。
  - 重写「验收环境必须预先启动」：验收目录/.test-userdata；web dev 地址修正为 `http://localhost:5173/`（带 `/mylog-pc/` 会命中 proxy '/mylog' 去线上旧构建）；mainPageUrl 要求；启动命令与校验项。
  - 备份：`MEMORY.md.bak-20261216`。
- 新建 `C:\ixuworkspace\mylog-pc\AGENTS.md`：给其他 AI/开发者的项目级规则（验收目录、交付流程、44 专属清单、验收环境启动）。
- 工作区长期记忆 `...\.workbuddy\memory\MEMORY.md` 写入同样要点；每日日志追加。

## 4. 校验
- desktop-notifier：`git branch` = `feat/electron-44` @5a423e8；package.json electron 44.12.2；node_modules/@open-snapora/electron 1.0.7；overlay 补丁标记存在；verify-main-load 通过。
- 44 验收环境实例仍在运行（Electron 44.12.2，主窗口 localhost:5173）。

## 风险 / 待确认
- desktop-notifier 未 push/未触发 GitHub Actions 打包；远端仍是旧 main。需要发布时说一声。
- e65aba0 旧功能（通知窗位置记忆/多显示器归位）不在 44 基线中，已保留在旧分支与 stash；若需合入 44 需单独评估冲突。
