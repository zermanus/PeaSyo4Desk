# Balatro 自动 Bot（PeaSyo4Desk）开发进度与路线图

> 分支：`balatro-auto` | 更新时间：2026-12-25  
> 目的：记录已完成的基础设施与后续待完成事项，方便后续开发对齐进度。

---

## 一、项目目标与核心约束

### 1. 三大游戏目标
1. **全卡组金注（Completionist+，15 个卡组）**：支持识别当前 PS5 存档任意进度（白注~金注），本地持久化记录并自动跳过已通关的卡组/注数，从当前未完成注数继续往金注推进。
2. **全挑战（20 个挑战）**：支持识别并跳过已完成挑战，覆盖 `Jokerless`、`Golden Needle`、`Cruelty` 等高难挑战的规则约束与特化策略。
3. **全小丑镀金（Completionist++，150 张小丑）**：支持识别并记录已获得金贴纸的小丑，前期用浮雕牌组（Anaglyph）刷负片标签铺量，后期切黄牌组（Yellow）在 Ante 6~8 定向 D 牌带挂件扫尾。

### 2. 技术与运行约束
- **零大模型 Token**：纯本地视觉识别 + 精确计分穷举 + 启发式/离线调优策略，不依赖任何云端 LLM API。
- **架构选择**：Electron 主进程调度 + **Rust Sidecar**（`balatro-sidecar/`，已接入现有构建与打包流程）。
- **串流模式限制**：**仅支持 FFmpeg 渲染模式**（小丑牌为回合制，无需 WebCodecs 低延迟；FFmpeg 模式支持进程内零拷贝读取后台解码后的 `NV12` 原始帧，不支持 WebCodecs）。
- **效率策略**：允许 **Ante 1 早筛重开（Fast Reset）**，以高胜率与最低平均耗时（每胜场/每贴纸时间）优先。
- **PS5 游戏内推荐设置（已在工具 UI 中内置检查清单）**：
  - 语言：**English**（英文，本地 OCR 与词表匹配最稳）
  - 分辨率：**1080p，关闭 HDR**（确保 FFmpeg 输出标准 SDR `NV12`）
  - **High Contrast Cards**：开启（黑桃/红桃/梅花/方块颜色高区分）
  - **CRT Bloom**：`0` / 关闭
  - **Screen Shake**：`0` / 关闭
  - **Game Speed**：`4x`
  - **Display Stake Stickers during Run**：开启

---

## 二、已完成工作清单（当前干净可编译节点）

### 1. Rust 工具链与打包集成
- [x] 安装 Windows Rust 工具链：`rustup` + `stable-x86_64-pc-windows-msvc`（`rustc 1.101.0` / `cargo 1.101.0`）
- [x] 新增构建脚本 [scripts/build-balatro-sidecar.js](scripts/build-balatro-sidecar.js)：编译 `balatro-daemon`（release）并复制到 `resources/balatro-sidecar/<platform>-<arch>/`（及可选 `assets/`）
- [x] 接入 [package.json](package.json)：新增 `build:sidecar`，并将 sidecar 构建串入 `build` 和 `flatpak-build`
- [x] 接入 [electron-builder.yml](electron-builder.yml)：在 `extraResources` 中打包 `resources/balatro-sidecar`
- [x] 更新 [.gitignore](.gitignore)：忽略 `balatro-sidecar/target/` 与 `resources/balatro-sidecar/`

### 2. FFmpeg 帧采集与手柄自动驾驶通道
- [x] [main/stream/session.ts](main/stream/session.ts)：
  - 新增按需零拷贝 `NV12` 帧采集接口：`setVideoFrameCaptureEnabled()` / `captureLatestVideoFrame()`（未启用时无拷贝开销）
  - 新增自动驾驶手柄输入状态：`setAutopilotControllerState()`、`getActiveStreamRunning()`
  - 新增**真实手柄输入即时接管暂停机制**：`setAutopilotHumanOverrideHandler()`
  - 在管道销毁与会话停止时自动清理帧缓存与自动驾驶状态
- [x] [main/stream/webcodecSession.ts](main/stream/webcodecSession.ts)：补齐兼容桩导出，保持接口类型一致
- [x] [main/stream/serviceManager.ts](main/stream/serviceManager.ts)：暴露 `getActiveMode()`、`isSessionActive()`、`setAutopilotControllerState()`、`setAutopilotHumanOverrideHandler()`、`setVideoFrameCaptureEnabled()`、`captureLatestVideoFrame()`，并在模式切换时保留接管回调

### 3. Rust Sidecar Workspace（`balatro-sidecar/`）
- [x] `crates/balatro-core`
  - [catalog.rs](balatro-sidecar/crates/balatro-core/src/catalog.rs)：完整 **15 卡组 / 8 注数 / 20 挑战 / Boss 盲注 / 150 张小丑** 数据表
  - [cards.rs](balatro-sidecar/crates/balatro-core/src/cards.rs)：牌面、增强、版本、蜡封、贴纸（永恒/易腐剩余回合/租借/金贴纸）及卡组生成工具
  - [scoring.rs](balatro-sidecar/crates/balatro-core/src/scoring.rs)：完整牌型识别与结算链路（牌面/增强/版本/红蜡封/重触发含 Photochad 修正、手牌留存钢铁/男爵/哑剧、蓝图/头脑风暴解析、等离子平方计分）、1~5 张出牌穷举与小丑站位自动优化
  - [deck_tracker.rs](balatro-sidecar/crates/balatro-core/src/deck_tracker.rs)：牌库追踪、蒙特卡洛弃牌 EV、翻面牌 Boss 按点数排序夹逼反推
  - [progress.rs](balatro-sidecar/crates/balatro-core/src/progress.rs)：15 卡组 / 20 挑战 / 150 小丑本地持久化进度结构、`merge_visual_*`、`next_deck_goal()`、`next_challenge_goal()` 与 `summary()`
- [x] `crates/balatro-vision`
  - [nv12.rs](balatro-sidecar/crates/balatro-vision/src/nv12.rs)：NV12 → RGB ROI 解码、均值/灰度网格采样与 PPM 调试图导出
  - [settle.rs](balatro-sidecar/crates/balatro-vision/src/settle.rs)：动画静止检测器（`AnimationSettleDetector`）
  - [color.rs](balatro-sidecar/crates/balatro-vision/src/color.rs)：高对比度四花色与注数/金贴纸 HSV 颜色分类器
  - [cursor.rs](balatro-sidecar/crates/balatro-vision/src/cursor.rs)：手柄高亮焦点槽位检测
  - [screen.rs](balatro-sidecar/crates/balatro-vision/src/screen.rs)：基于归一化 ROI 颜色锚点的界面分类器
  - [ocr.rs](balatro-sidecar/crates/balatro-vision/src/ocr.rs)：`OcrEngine` 扩展 Trait 与英文 Tooltip 解析器（识别牌名、动态数值、永恒/易腐剩余回合/租借、版本、价格）
- [x] `crates/balatro-policy`
  - [config.rs](balatro-sidecar/crates/balatro-policy/src/config.rs)：`BotGoalMode`、`FastResetConfig`（默认开启）、可序列化 `PolicyWeights`、`BotConfig`
  - [engine.rs](balatro-sidecar/crates/balatro-policy/src/engine.rs)：三大目标策略 Profile（含等离子/黑/绿/方格/废弃/彩绘/古怪特化，Jokerless/Golden Needle/Cruelty 特化，C++ 浮雕→黄牌组扫尾切换、商店评分与贴纸约束、Ante 1 早筛判定）
- [x] `crates/balatro-sim`：[lib.rs](balatro-sidecar/crates/balatro-sim/src/lib.rs) / [main.rs](balatro-sidecar/crates/balatro-sim/src/main.rs)：快速模拟验证器与自检
- [x] `crates/balatro-daemon`：[main.rs](balatro-sidecar/crates/balatro-daemon/src/main.rs)：stdio JSON-RPC 守护进程（支持 `ping`、`get_state`、`set_config`、`load_progress`、`update_progress`、`get_progress`、`reset_session`、`run_self_check`、`ingest_frame_nv12`）

### 4. Electron 主进程服务、IPC 与串流 UI
- [x] [main/balatro/types.ts](main/balatro/types.ts)：共享配置、进度表、状态快照与动作宏类型定义
- [x] [main/balatro/sidecarClient.ts](main/balatro/sidecarClient.ts)：Sidecar 路径解析、进程托管与 newline JSON-RPC 客户端
- [x] [main/balatro/controllerMacros.ts](main/balatro/controllerMacros.ts)：离散手柄按键脉冲与重开宏执行器
- [x] [main/balatro/botService.ts](main/balatro/botService.ts)：单例调度服务、FFmpeg 模式强校验、`config.json`/`progress.json` 持久化、人类接管暂停、调试帧保存
- [x] [main/ipc/balatro.ts](main/ipc/balatro.ts)、[main/ipc.ts](main/ipc.ts)、[main/application.ts](main/application.ts)：IPC 通道注册与退出时资源回收
- [x] [renderer/components/stream/BalatroBotModal.tsx](renderer/components/stream/BalatroBotModal.tsx)、[renderer/components/ActionBar.tsx](renderer/components/ActionBar.tsx)、[renderer/pages/[locale]/stream.tsx](renderer/pages/%5Blocale%5D/stream.tsx) 与 `zh` / `en` / `zht` 三语 `stream.json`：
  - FFmpeg 渲染模式说明与 WebCodecs 模式禁用告警
  - PS5 游戏内设置检查清单卡片
  - 4 种目标模式切换、Fast Reset 开关
  - 15 卡组 / 20 挑战 / 150 小丑贴纸可搜索、可手动修正且带 `Auto` 标记的进度面板
  - 实时识别状态、原因展示、人类接管提示、保存调试帧与打开数据目录按钮

### 5. 当前已验证结果
- **Rust 单元测试**：`cargo test --workspace --manifest-path balatro-sidecar/Cargo.toml` — **15/15 通过**（core 7 / policy 3 / sim 1 / vision 4）
- **Release 编译与打包**：`node scripts/build-balatro-sidecar.js` — 成功产出 `resources/balatro-sidecar/win32-x64/balatro-daemon.exe`
- **JSON-RPC 冒烟测试**：`ping`、`get_state`、`run_self_check` 返回正常（Yellow / Plasma 金注 Ante 1 模拟正常）
- **TypeScript 检查**：
  - `renderer/tsconfig.json`：**0 错误**
  - 根 `tsconfig.json`：本次新增/修改文件 **0 错误**（仓库原有 `main/ipc/app.ts(745,22)` 存在一处既有 `NetworkInterfaceInfoIPv4.broadcast` 类型错误，未改动）

---

## 三、待完成开发路线图（分阶段）

### Stage 1：实机帧样本采集与视觉标定
- [ ] 在 FFmpeg + 1080p SDR + 推荐游戏设置下，使用 UI **保存调试帧** 采集全关键界面样本：
  - 主菜单、卡组选择（含未解锁/不同注数徽章/金注徽章）、挑战列表（含已完成标记）
  - 收藏页小丑图鉴（含未解锁/无贴纸/不同颜色贴纸/金贴纸）
  - 盲注选择页、出牌阶段（不同手牌张数、翻面牌、被禁用牌、蜡封/增强/版本）、结算页、商店页、卡包页、失败/通关页
- [ ] 基于真实 NV12 样本精细标定 `screen.rs` 的归一化 ROI 与判定阈值，补齐所有 `ScreenState` 分支与回归测试
- [ ] 完成手牌槽位分割、点数模板匹配（`2..A`）、增强/蜡封/版本视觉识别、高对比度花色采样点标定
- [ ] 精确标定光标焦点高亮检测（`cursor.rs`），支持闭环校验“实际选中张数与高亮位置”

### Stage 2：本地离线 OCR 与完整状态提取
- [ ] 在 `balatro-vision` 接入轻量英文 ONNX OCR（推荐 PP-OCRv4 English 识别模型 + 固定 Tooltip 文本框裁剪，模型随 `balatro-sidecar/assets/` 打包）实现 `OcrEngine`
- [ ] 跑通**光标逐格遍历 + Tooltip OCR**：
  - 商店小丑 / 卡牌 / 优惠券 / 卡包读取（牌名、价格、永恒/易腐剩余回合/租借、版本）
  - 已持有小丑读取（动态叠加筹码/倍率/乘倍、易腐剩余回合、是否已镀金）
  - 左上角 HUD 读取（金币、目标分、当前分、剩余出牌/弃牌、Ante、Boss 盲注名）
- [ ] 跑通**任意已有进度自动扫描同步**：
  - 卡组选择页遍历 15 个卡组，识别最高已通关注数并写入 `progress.json`
  - 挑战列表页遍历 20 个挑战，识别已完成状态并写入 `progress.json`
  - 收藏小丑页（及局内）扫描 150 张小丑右上角贴纸颜色，自动标记金贴纸到 `progress.json`

### Stage 3：Ante 1~8 全流程模拟器与金注高胜率调优
- [ ] 将 `balatro-sim` 从 Ante 1 冒烟验证扩展为完整 **Ante 1~8 回合/盲注/商店/经济/塔罗/星球/幻灵/优惠券/Boss 盲注** 无头模拟器（必要时可对照或移植开源 Rust 模拟器如 `jackdaw` 的完整效果表）
- [ ] 补齐 `scoring.rs` 中剩余小丑与特殊交互（如成长类、概率类 `Oops! All 6s`、Boss 限制 `The Eye`/`The Mouth`/`Crimson Heart`/`Verdant Leaf`/`Amber Acorn` 等）
- [ ] 使用进化算法 / CMA-ES / 贝叶斯优化在离线模拟器里批量跑万局，自动调优 `PolicyWeights` 与 `FastResetConfig`
- [ ] 分项验收指标：
  - 15 卡组金注（重点关注 Black / Plasma / Green / Nebula / Erratic）胜率达标
  - 高难挑战（`Jokerless` / `Golden Needle` / `Cruelty`）通关率验证
  - C++ 模式（Anaglyph 前期铺量 → Yellow 后期定向带挂件）单位小时平均镀金数验证

### Stage 4：全自动菜单导航与实机闭环挂机
- [ ] 菜单自动导航：主菜单 → 选模式 → 自动跳过已完成卡组/注数/挑战 → 开局
- [ ] 局内出牌与弃牌闭环：
  - 精确按 `solve_best_play()` 结果逐张选中目标手牌并出牌（每次移动后校验光标位置，防串流丢键）
  - 根据 `solve_best_discard()` 结果执行弃牌并保护蓝蜡封/钢铁卡
  - 遇翻面牌 Boss 自动执行“按点数/按花色排序”切换并调用 `deduce_flipped_cards()` 反推
  - 出牌前自动调整小丑站位（`optimize_joker_order()`，按住选中并左右移动）
- [ ] 商店闭环：扫描全部槽位 → 经济与风险评估（\$25 利息线、Boss 反制、C++ 挂件安全冗余检查）→ 购买/D 牌/卖牌（卖牌前强制二次校验目标牌名）→ 下一回合
- [ ] 结算与异常处理：通关自动更新 `progress.json`、早筛重开闭环、卡死检测（连续 N 秒界面无变化自动重对齐或安全暂停并记录调试帧）

---

## 四、常用开发与调试命令

> PowerShell 5.1 提示：命令串联请使用 `;` 而非 `&&`；执行 `cargo` 前如新终端尚未生效 PATH，先加 `$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"`。

```powershell
# 1. 运行 Rust 全部单元测试
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo test --workspace --manifest-path balatro-sidecar/Cargo.toml

# 2. 编译 Release 版 balatro-daemon 并复制到 resources/balatro-sidecar/
node scripts/build-balatro-sidecar.js

# 3. 运行离线模拟器 CLI
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
cargo run --release --manifest-path balatro-sidecar/Cargo.toml --bin balatro-sim

# 4. 检查 TypeScript 编译
& ".\node_modules\.bin\tsc.cmd" --noEmit
& ".\node_modules\.bin\tsc.cmd" --noEmit -p renderer/tsconfig.json

# 5. 开发模式启动 / 完整打包
yarn dev
yarn build
```

### 本地数据与调试文件目录
运行后相关文件默认存储在 Electron `userData` 下：
- `%APPDATA%\peasyo4desk\balatro-auto\config.json`：Bot 模式、Fast Reset 与策略权重配置
- `%APPDATA%\peasyo4desk\balatro-auto\progress.json`：15 卡组 / 20 挑战 / 150 小丑本地进度表与统计
- `%APPDATA%\peasyo4desk\balatro-auto\latest-frame.nv12`：实时分析复用的最新一帧缓存
- `%APPDATA%\peasyo4desk\balatro-auto\debug-frames\`：通过 UI“保存调试帧”导出的 NV12 样本帧
