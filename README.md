![pi-bash-bg](assets/pi-bash-bg-title.png)

<div align="center">

*长命令转后台，工具循环不再被前台等待占住。*

<img src="https://img.shields.io/badge/version-0.4.0-EB0404?labelColor=181818" alt="Version: 0.4.0">
<img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-181818" alt="platform: Windows | Linux">
<img src="https://img.shields.io/badge/license-MIT-FDFDFD?labelColor=181818" alt="License: MIT">

<br>
<br>

<a href="#快速开始">快速开始</a> ｜
<a href="#核心思路">核心思路</a> ｜
<a href="#工具语义">工具</a> ｜
<a href="#shell-后端">Shell 后端</a> ｜
<a href="#项目结构">项目结构</a> ｜
<a href="#支持范围">支持范围</a>

</div>

---

> [!IMPORTANT]
> 两个平台共用同一套后台语义，后端模型不同：Windows 默认 `auto` 自动解析 PowerShell / Git Bash，需要时用 `/bash-select` 覆盖；Linux 固定使用系统 Bash，不注册 `/bash-select`。

内置 `bash` 没有默认超时，长命令会一直占住当前工具调用；传 `timeout` 也只是在超时后杀掉命令。本扩展把**等待预算**和**进程寿命**分开，并按调用意图分两种语义：

- **不传 `timeout`**：前台等约 30s（`/bash-bg` 可改），到点**转后台**并返回 `background task created` + `taskId`，命令继续运行。模型没承诺任何预算，就不该因为它慢而擦掉它。
- **传了 `timeout: 60`**：这是模型自己立的**硬预算**，到点**杀掉**进程，但会把已经产生的输出一起返回，当作失败交给模型纠错。和内置 `bash` 语义一致。

为什么默认不是 5s：只差几秒就结束的命令，5s 转后台会让 Agent 多跑一轮模型请求（先拿到 `background task created`，再 `bg_join` 收结果）。等待本身是免费的 —— 模型反正卡在同一条命令上 —— 所以只有真正的长任务（dev server、大构建）才值得付转后台的代价。

## 核心思路

| 情况 | 内置 `bash` | 本扩展 |
| --- | --- | --- |
| 不传 `timeout` 的长命令 | 等到命令结束 | 约 30s 后转后台，返回 `taskId`，命令继续跑 |
| 传了 `timeout` 且超时 | 杀掉命令并报错，输出全丢 | 同样杀掉，但带回已产生的输出与重试建议 |
| 传了 `timeout` 但按了 `f8` | —— | 转后台、**取消 deadline**，命令不再按时被杀 |

两种语义都不重新执行命令，也都不会把“慢”当成失败（只有显式 `timeout` 到期才算失败）。

| 想知道什么 | 应检查什么 |
| --- | --- |
| 命令是否进入后台？ | `background task created` 回执与 `taskId` |
| 任务是否结束？ | `bg_status` 或有界等待 `bg_join` 的状态 |
| 实际做了什么？ | `bg_logs` 日志及命令自身的输出；创建任务不等于执行成功 |

## 当前功能

- 覆盖内置 `bash`：短命令同步返回，长命令自动转后台。前台等待默认 30s，`/bash-bg` 可改（`5s` ~ `24h`）；显式 `timeout` 是硬预算，到点杀进程但保留已产生的输出。
- 后台任务完成时自动唤起新一轮对话（`bash-bg-wake`），不必轮询等结果；同批多个任务合并成一条消息。
- 运行中的后台 shell 在页脚状态（`⚙ 2 shells`）与编辑器下方的小组件里实时可见，带 taskId、已跑秒数和命令摘要。
- 前台等待时按 `f8` 可随时把命令扔到后台，当前对话继续；bash 命令行下会提示这个按键。
- 使用约定随工具注入（`promptGuidelines`）：**不要把 `timeout` 当保险**（它是杀死预算，不是更久的等待）、并发派活、不要 `sleep` 轮询、创建任务不等于成功。因此**不依赖外部 AGENTS.md**，扩展没加载时这些约束也不会碍事。
- 显式创建、查询、读日志、等待或终止后台任务。
- 前台取消时清理任务树；保留 Pi 的 PATH 与会话环境变量。
- Windows：`auto` 按固定顺序解析后端，可用 `/bash-select` 覆盖并持久保存。
- Linux：固定使用系统 Bash，无需也没有 `/bash-select`。

## 快速开始

### 1. 准备与加载

需要 Pi 和 Bash（Linux），或 PowerShell 7 / Git Bash / Windows PowerShell 5.1 之一（Windows）。下面在本仓库根目录执行：

```bash
npm ci
pi install -l .     # 只对当前项目生效
# 或：pi install ./   # 用户级，写入 ~/.pi/agent/settings.json
```

`-l` 把包声明写入当前项目的 `.pi/settings.json`，加载前需要信任该项目。本地包的依赖由调用者安装。

Linux 无需选择步骤，重新打开 Pi 后 `bash` 工具即通过系统 Bash 执行。Windows 的 `auto` 通常也已够用。

### 2. 运行并观察

让 Agent 使用 `bash` 工具运行下面的命令。先把前台等待临时调成 5s，省得等满 30s：

```text
/bash-bg 5
```

```bash
node -e 'setTimeout(() => console.log(1), 7000)'
```

超过前台等待后应返回 `taskId`。随后让 Agent 使用 `bg_join`，显式给出等待预算，再用 `bg_logs` 读取输出。这里的 `bg_*` 是 Pi 工具，不是 Shell 可执行文件。用完记得 `/bash-bg default` 复原。

## Shell 后端

后端由扩展直接启动，使用 `shell: false`。因此 `bash` 工具中的命令必须按当前后端的语法书写。

### Linux

- 只有一种后端：系统 Bash。发现顺序为 `PATH` 中的 `bash`，其次是 `/bin/bash`、`/usr/bin/bash`、`/usr/local/bin/bash`、`/opt/homebrew/bin/bash`、`/run/current-system/sw/bin/bash`。
- 用 `bash --version` 探测；探测失败或不是 Bash 的候选会被跳过。
- 不接受相对路径；`cmd.exe` 相关规则不适用。
- 后端选择与 `/bash-select` 在 Linux 上不参与：即使存在 Windows 时期写下的 `pi-bash-bg.json`，其中的后端也会被忽略并使用 `auto`；`/bash-bg` 的等待时长与平台无关，在 Linux 上照常生效。
- 前台取消与 `bg_kill` 通过杀掉子进程所属进程组（`detached` + 进程组信号）清理整棵任务树。

### Windows

`bash` 工具支持以下执行后端，默认 `auto` 优先级为：

1. PowerShell 7
2. Git Bash
3. Windows PowerShell 5.1

`cmd.exe` 不是可用后端，也不会作为回退。没有任何支持的后端时，工具会返回明确的安装/路径错误。

`C:\Windows\System32\bash.exe`（以及 `WindowsApps` 下的应用执行别名）是 WSL 启动器，不是 Git Bash：它跑的是 Linux 二进制，路径语义是 Linux 的。它仍然可用，但会被标记为 `WSL Bash`，不会伪装成 Git Bash。

### 选择后端（仅 Windows）

`auto` 默认即可用；需要固定到某个后端时再选择。

交互选择：

```text
/bash-select
```

非交互选择：

```text
/bash-select auto
/bash-select pwsh7
/bash-select gitbash
/bash-select powershell51
/bash-select C:\\absolute\\path\\to\\bash.exe
```

选择立即覆盖当前会话中的 `bash` 工具元数据和执行后端，不需要 `/reload`。选择会写入扩展状态文件：

```text
<PI_CODING_AGENT_DIR>\pi-bash-bg.json
```

如果未设置 `PI_CODING_AGENT_DIR`，默认位置是用户目录下的 `.pi\agent\pi-bash-bg.json`。状态文件采用版本化 JSON 和临时文件加 rename 的原子写入；文件损坏、后端失效或路径指向 `cmd.exe` 时会发出 warning 并回退到 `auto`。

自定义路径必须指向 Bash 或 PowerShell executable。`cmd.exe`、不存在的路径和无法分类的程序都会被拒绝。

## 工具语义

入口（创建后台任务）：

- `bash {command, timeout?, background?}`（覆盖内置）：`background: true` 直接建任务；否则前台等到 `timeout ?? 配置值`（默认 30s）。
  - 没传 `timeout`：到点转后台，返回 `background task created`，命令继续跑（软阈值）。
  - 传了 `timeout`（秒，上限 86400）：硬预算，到点 `taskkill` 整个进程树，并抛错带回已产生的输出、日志路径与重试建议（软硬两种语义都和内置 `bash` 的“超时=失败”对齐，但不丢输出）。
  - 非零退出码（前台）仍抛错，与内置一致。
- `bg_run {command, name?}`：显式建后台任务，立即返回 `taskId`，不受前台阈值影响。

组织（查询/收尾）：`bg_status {taskId?}`、`bg_logs {taskId, maxBytes?}`、`bg_kill {taskId}`、`bg_join {taskId, timeoutSeconds}`。`bg_join` 的等待上限是强制的：`timeoutSeconds` 必填，服务端钳制在 1~3600 秒；等待超时返回 `still running`，不会杀任务。

中断：

- 中止 `bash` 的前台等待（ESC/signal）会杀掉任务树、不泄漏，并抛出 `Command aborted`。
- 中止 `bg_join` 只停止等待，任务继续运行，之后仍可用 `bg_status` / `bg_kill`。
- **不想等但又不想杀**：前台等待中按 `f8`，等待立即释放并返回 `background task created`，命令继续跑，之后照常用 `bg_join` / 唤起取回结果。多个前台等待并发时，`f8` 每次释放其中最新的一条。如果这次调用带了 `timeout`，`f8` 会**取消这个 deadline**（回执里明确写出），命令不再在到点时被杀 —— 否则“保住这条命令”的按键反而会杀掉它。

> 为什么是快捷键而不是鼠标按钮：常规模式下终端拥有 scrollback，组件收不到点击事件（只有 fullscreen 模式才路由鼠标）。所以交互一律留键盘路径，bash 命令行下会显示 `⌨ f8 → background` 提示。

输出落盘：系统临时目录下的 `pi-bash-bg/<id>.log`（Linux 通常 `/tmp/pi-bash-bg`，Windows 为 `%TEMP%\pi-bash-bg`），`bg_logs` 默认返回最后 20KB（按 UTF-8 字节截断，不切断字符），只读取文件尾部，不把整个日志读进内存。前台结果被截断时会附上 `[Showing the last 20KB of output. Full log: <path>]`，不会静默丢失开头。日志写盘失败（临时目录被清理、磁盘满、文件被占用）只会让日志降级为 `(log unavailable: …)`，不影响命令本身，也不会让进程崩掉。子进程环境默认带 `PYTHONUNBUFFERED=1`（外层显式设置优先）。同时保留核心 shell 语义：PATH 前置 Pi bin 目录，并在有会话上下文时注入 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`。

### 会话边界

后台任务属于当前 Pi 会话，不是常驻服务：

- `session_shutdown` 时运行中的任务会被终止，因此自动唤起只在 Pi 进程存活期间生效（结束一轮对话可以，退出 Pi 不行）。
- 任务表在内存中，重启后 `bg_status` 不再认识旧的 `taskId`；日志文件仍留在临时目录。
- 已结束的任务保留 30 分钟或最近 200 个（先到者为准），超出后连同日志文件一起回收；启动时还会清理 24 小时前的孤儿日志。

## 完成回调（自动唤起）

任务在后台跑完后，不需要人再催一句：只要这一轮对话已经结束，扩展会用 `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` 注入一条 `bash-bg-wake` 消息，Pi 随即开新一轮 turn，把任务状态、退出码、耗时和日志末尾交给模型。

行为约定：

- 只对“转后台时仍在运行”的任务挂回调；在前台等待内就跑完的命令照旧同步返回，不会多一条消息。
- **一批任务合并成一条消息。** 任务 settle 后先进队列，等注册表里没有其他 running 任务了才一次性发出（同批多任务 = 一次打断，而不是 N 次），每条带状态汇总 + 各自日志末尾。会话空闲时立刻发出；仍在跑一轮对话时以 `followUp` 排队，`agent_settled` 后立即冲刷。
- 长命任务不会扣住已完成的兄弟：等待上限由 `PI_BASH_BG_WAKE_BATCH_MS` 控制（默认 15s），超过就把手上已有的结果先发出去。
- 已经拿到终态结果的任务不再唤起：`bg_join` 等到了终态、或 `bg_logs` / `bg_status {taskId}` 看到 `done`/`failed`/`killed` 之后，回调自动作废。`bg_join` 返回 `still running`（等待超时）不算看到结果，后续完成时仍会唤起。注意 `bg_status` 的**列表形式**（不传 `taskId`）只报状态、不带日志，不会取消唤起。
- `bg_kill` 视为已处理，不唤起。
- 一轮对话还在进行时同样安全：消息以 `followUp` 投递，不会插进正在执行的工具调用中间。

## 配置

前台等待时长（`bash` 工具转后台前的等待）：

```text
/bash-bg            # 交互选择 5s / 15s / 30s / 60s / 120s / 300s / default
/bash-bg 60         # 60 秒
/bash-bg 1500ms     # 显式毫秒
/bash-bg default    # 回到内置默认（30s）
```

选择立即生效（重新注册 `bash` 工具，描述与 `promptGuidelines` 同步更新），并写入扩展状态文件，重启后仍然有效。取值范围 1s~24h。

优先级（只有第一项到期会**杀**进程，其他三项到期都是转后台）：

```text
显式 timeout  >  PI_BASH_BG_THRESHOLD_MS  >  /bash-bg 持久值  >  30s 内置默认
```

- `PI_BASH_BG_THRESHOLD_MS`：`bash` 的前台等待毫秒数，优先级高于 `/bash-bg` 的持久值（适合单次会话或脚本）。不影响 `bg_run`。
- `PI_BASH_BG_WAKE=0`：关闭完成回调（默认开启）。
- `PI_BASH_BG_WAKE_BATCH_MS`：合并唤起的最长等待（默认 15000）。
- 界面状态无法关闭：有任务在跑就显示，全部结束后自动清空。
- `PI_CODING_AGENT_DIR`：Pi agent 状态目录；扩展状态文件位于该目录下的 `pi-bash-bg.json`（后端选择与 `/bash-bg` 的等待时长都在里面，前者在 Linux 上被忽略）。

## 项目结构

```text
pi-bash-bg/
├── index.ts          # 工具与 /bash-select、/bash-bg 注册（/bash-select 仅 Windows）
├── src/
│   ├── backends.ts   # 平台感知的后端发现与选择
│   ├── exec.ts       # 前台等待 / 后台转换
│   ├── operations.ts
│   ├── registry.ts   # 任务与日志
│   └── state.ts      # 后端状态存储
├── tests/
├── docs/plans/bash-select.md
├── docs/plans/linux-support.md
└── assets/           # README 标题图
```

## 支持范围

| 场景 | 当前边界 |
| --- | --- |
| Linux + 系统 Bash | 支持；固定 `auto`，无 `/bash-select` |
| Windows + PowerShell 7 / Git Bash / Windows PowerShell 5.1 | 支持；`auto` 默认可用，`/bash-select` 可覆盖 |
| Windows + WSL 的 `bash.exe` | 可用但标记为 `WSL Bash`；路径与命令语义是 Linux 的 |
| `cmd.exe` | 不支持，不作为回退 |
| 会话结束 | 运行中任务被终止，任务表不跨会话 |
| 软阈值到期（未传 `timeout`） | 不杀任务，转后台，也不表示任务成功 |
| 硬预算到期（传了 `timeout`） | 杀掉进程树、视为失败，但带回已产生的输出 |
| 命令语法 | 必须匹配当前后端，工具名 `bash` 不意味着固定使用 Bash |

## 设计文档

- 后端选择方案见 [bash-select 设计](docs/plans/bash-select.md)。
- Linux 适配方案见 [linux-support 设计](docs/plans/linux-support.md)。

## 参与开发

<a id="测试"></a>

在安装依赖后运行：

```bash
npm test
```

测试包含后端解析/状态单元测试、后台任务回归测试、扩展命令测试，以及当前机器已安装后端的真实执行测试。Windows 专属用例在 Linux 上标记为 skip，Linux 专属用例在 Windows 上标记为 skip。

## 许可证

`package.json` 声明为 MIT；当前 checkout 未附独立 `LICENSE` 文件。

---

<div align="center">

**等待有界，任务可查，结果以实际输出为准。**

</div>
