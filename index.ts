import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, mkdirSync } from "node:fs";

import { tmpdir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import {
  createCustomCandidate,
  discoverBackends as discoverSystemBackends,
  formatBackend,
  isWindowsPlatform,
  resolveBackend,
  type BackendCandidate,
  type BackendId,
  type BackendSelection,
} from "./src/backends.ts";
import {
  createBackendStateStore,
  MAX_THRESHOLD_MS,
  MIN_THRESHOLD_MS,
  type BackendStateLoad,
  type BackendStateStore,
} from "./src/state.ts";
import {
  createBackendExecutor,
  createExecutionEnv,
  type ExecutionContextLike,
} from "./src/operations.ts";
import {
  DEFAULT_LOGS_MAX_BYTES,
  createTaskRegistry,
  type BgTaskSnapshot,
  type TaskRegistry,
} from "./src/registry.ts";
import { DEFAULT_THRESHOLD_MS, runBash } from "./src/exec.ts";

const DEFAULT_OUTPUT_DIR = join(tmpdir(), "pi-bash-bg");

export interface ExtensionDependencies {
  stateStore?: BackendStateStore;
  discoverBackends?: () => BackendCandidate[];
  outputDir?: string;
}

interface ActiveBackend {
  state: BackendStateLoad;
  candidates: BackendCandidate[];
  candidate?: BackendCandidate;
  error?: string;
}

function resolveThresholdMs(stored?: number): number {
  // The environment wins: it is the per-session escape hatch (and what the
  // tests use), while the state file holds the user's persistent choice.
  const fromEnv = Number(process.env.PI_BASH_BG_THRESHOLD_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.round(fromEnv);
  if (typeof stored === "number" && Number.isFinite(stored) && stored > 0) {
    return Math.round(stored);
  }
  return DEFAULT_THRESHOLD_MS;
}

/** "~30s" / "~1500ms" — quoted in tool descriptions and notifications. */
function thresholdLabel(thresholdMs: number): string {
  const seconds = thresholdMs / 1000;
  if (!Number.isInteger(seconds)) return `~${thresholdMs}ms`;
  return seconds >= 1 ? `~${seconds}s` : `~${thresholdMs}ms`;
}

/**
 * Parse a `/bash-bg` argument: bare seconds ("30"), an explicit unit
 * ("30s" / "1500ms"), or "default" / "reset" to clear the override.
 */
function parseThresholdArgument(argument: string): number | undefined {
  const text = argument.trim().toLowerCase().replace(/\s+/g, "");
  if (text === "default" || text === "reset" || text === "auto") {
    return undefined;
  }
  const match = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(text);
  if (!match) {
    throw new Error(`expected seconds like 30 or 30s, got: ${argument}`);
  }
  const value = Math.round(Number(match[1]) * (match[2] === "ms" ? 1 : 1000));
  if (value < MIN_THRESHOLD_MS || value > MAX_THRESHOLD_MS) {
    throw new Error(
      `expected ${MIN_THRESHOLD_MS / 1000}s-${MAX_THRESHOLD_MS / 1000}s, got: ${argument}`,
    );
  }
  return value;
}

const DEFAULT_WAKE_BATCH_MS = 15_000;

// A foreground wait longer than a day is a mistake, not a budget. Kept in the
// same spirit as the built-in bash tool, which rejects absurd timeouts too.
const MAX_FOREGROUND_TIMEOUT_SECONDS = 86_400;

// Upper bound on how long a settled task waits for its siblings before the
// wake-up message goes out on its own.
function wakeBatchMs(): number {
  const raw = Number(process.env.PI_BASH_BG_WAKE_BATCH_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WAKE_BATCH_MS;
}

function textResult(text: string, details?: unknown) {
  return { content: [{ type: "text", text } as const], details };
}

// Built per registration so the quoted wait matches what `/bash-bg` (or
// PI_BASH_BG_THRESHOLD_MS) actually configured.
function bashSchemaFor(waitLabel: string) {
  return Type.Object({
    command: Type.String({ description: "Shell command to execute" }),
    timeout: Type.Optional(
      Type.Number({
        description: `Hard budget in seconds (maximum 86400): when it expires the command is killed and its partial output is returned as an error. Omit it to use the configured foreground wait (${waitLabel}), which releases the command to a background task instead of killing it.`,
      }),
    ),
    background: Type.Optional(
      Type.Boolean({
        description:
          "Start as a background task immediately and return its task id",
      }),
    ),
  });
}

const bgRunSchema = Type.Object({
  command: Type.String({
    description: "Shell command to run in the background",
  }),
  name: Type.Optional(
    Type.String({ description: "Short human-readable task name" }),
  ),
});

const bgStatusSchema = Type.Object({
  taskId: Type.Optional(
    Type.String({
      description: "Task id or id prefix; omit to list all tasks",
    }),
  ),
});

const bgLogsSchema = Type.Object({
  taskId: Type.String({ description: "Task id or id prefix" }),
  maxBytes: Type.Optional(
    Type.Number({ description: "Max output bytes to return (default 20000)" }),
  ),
});

const bgKillSchema = Type.Object({
  taskId: Type.String({ description: "Task id or id prefix" }),
});

const bgWaitSchema = Type.Object({
  taskId: Type.String({ description: "Task id or id prefix" }),
  timeoutSeconds: Type.Number({
    description:
      "Wait budget in seconds (required, 1-3600; further ceiling enforced)",
  }),
});

function backendSyntax(candidate: BackendCandidate | undefined): string {
  if (!candidate) return "No supported shell backend is currently available.";
  if (candidate.kind === "powershell") {
    return `Write commands using ${candidate.label} PowerShell syntax; Bash-isms such as \`export X=1\`, \`cmd && cmd\` and \`$VAR\` do not work there.`;
  }
  return `Write commands using Bash syntax through ${candidate.label}.`;
}

function backendDescription(
  candidate: BackendCandidate | undefined,
  error: string | undefined,
  waitLabel: string,
): string {
  const target = candidate
    ? `${candidate.label} at ${candidate.path}`
    : "no supported backend";
  const failure = error ? ` ${error}` : "";
  return `Execute commands through ${target}. Returns stdout/stderr. A command still running after ${waitLabel} (no explicit \`timeout\`) converts to a background task: the result is 'background task created' with a taskId — follow up with bg_status/bg_logs/bg_kill. An explicit \`timeout\` is a hard budget that kills the command.${failure}`;
}

function backendPromptSnippet(
  candidate: BackendCandidate | undefined,
  waitLabel: string,
): string {
  if (!candidate) return "Shell backend unavailable";
  return `Execute ${candidate.kind === "powershell" ? "PowerShell" : "Bash"} commands (auto-backgrounds after ${waitLabel})`;
}

function annotateBackendWarning(text: string, warning: string | undefined): string {
  return warning ? `${warning}\n\n${text}` : text;
}


function backendKey(active: ActiveBackend): string {
  return `${active.state.selection.backend}:${active.candidate?.path ?? ""}:${active.error ?? ""}:${active.state.warning ?? ""}`;
}

function isAbsoluteCandidatePath(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value);
}

function selectionFromArgument(argument: string): BackendSelection {
  const lower = argument.toLowerCase();
  if (
    lower === "auto" ||
    lower === "pwsh7" ||
    lower === "gitbash" ||
    lower === "powershell51"
  ) {
    return { backend: lower as Exclude<BackendId, "custom"> };
  }
  if (lower === "cmd" || lower === "cmd.exe") {
    throw new Error("cmd.exe is not an allowed shell backend");
  }
  if (!isAbsoluteCandidatePath(argument)) {
    throw new Error(
      "Expected auto, pwsh7, gitbash, powershell51, or an absolute Bash/PowerShell path",
    );
  }
  const candidate = createCustomCandidate(argument);
  return { backend: "custom", shellPath: candidate.path };
}

export function createExtension(
  pi: ExtensionAPI,
  dependencies: ExtensionDependencies = {},
): void {
  const stateStore = dependencies.stateStore ?? createBackendStateStore();
  const discover = dependencies.discoverBackends ?? discoverSystemBackends;
  const outputDir = dependencies.outputDir ?? DEFAULT_OUTPUT_DIR;
  let registry: TaskRegistry | undefined;
  let activeKey = "";
  let active: ActiveBackend | undefined;
  let cachedCandidates: BackendCandidate[] | undefined;
  let cachedSelectionKey = "";
  let initialized = false;
  const notifiedWarnings = new Set<string>();

  // Wake-up: a task the agent left running in the background settles after the
  // turn ended, so Pi would sit idle until the user asks. Instead inject a
  // message that starts a fresh turn. Disable with PI_BASH_BG_WAKE=0.
  const wakeEnabled = process.env.PI_BASH_BG_WAKE !== "0";
  const wakeArmed = new Set<string>();
  const wakeObserved = new Set<string>();
  const activeWaits = new Map<string, number>();
  const wakeQueue = new Map<string, BgTaskSnapshot>();
  let wakeFlushTimer: NodeJS.Timeout | undefined;
  let wakeFirstQueuedAt = 0;
  let shuttingDown = false;

  function selectionKey(selection: BackendSelection): string {
    return `${selection.backend}:${selection.shellPath ?? ""}`;
  }

  function getRegistry(): TaskRegistry {
    if (!registry) {
      mkdirSync(outputDir, { recursive: true });
      registry = createTaskRegistry({ dir: outputDir });
    }
    return registry;
  }

  // POSIX needs no backend selection: the system Bash is the only backend, so a
  // Windows-era state file (pwsh7/gitbash/custom) must not leak into Linux runs.
  function effectiveState(stored: BackendStateLoad): BackendStateLoad {
    if (isWindowsPlatform()) return stored;
    // Keep the platform-neutral threshold override: only the backend choice is
    // Windows-specific.
    return {
      selection: { backend: "auto" },
      ...(stored.thresholdMs !== undefined
        ? { thresholdMs: stored.thresholdMs }
        : {}),
    };
  }

  function loadBackend(forceDiscovery = false): ActiveBackend {
    const state = effectiveState(stateStore.read());
    const currentSelectionKey = selectionKey(state.selection);
    const canReuse = Boolean(
      !forceDiscovery &&
        cachedCandidates &&
        cachedSelectionKey === currentSelectionKey &&
        active &&
        !active.error &&
        (!active.candidate || existsSync(active.candidate.path)),
    );
    if (canReuse) {
      return { ...active!, state, candidates: cachedCandidates! };
    }

    let candidates: BackendCandidate[] = [];
    try {
      candidates = discover();
    } catch (error) {
      cachedCandidates = candidates;
      cachedSelectionKey = currentSelectionKey;
      return {
        state,
        candidates,
        error: `Backend discovery failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    cachedCandidates = candidates;
    cachedSelectionKey = currentSelectionKey;
    try {
      return {
        state,
        candidates,
        candidate: resolveBackend(state.selection, candidates),
      };
    } catch (error) {
      return {
        state,
        candidates,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  function notifyWarning(ctx: any, warning: string | undefined): void {
    if (!warning || notifiedWarnings.has(warning)) return;
    if (ctx?.ui?.notify) {
      ctx.ui.notify(warning, "warning");
      notifiedWarnings.add(warning);
    }
  }

  // Remember that the agent already saw this task's terminal result, so the
  // wake-up hook stays quiet instead of repeating what the transcript holds.
  // Only a pending wake needs suppressing: recording every settled task would
  // grow this set for the whole life of the session.
  function observeIfSettled(idOrPrefix: string | undefined): void {
    if (!idOrPrefix) return;
    let task: BgTaskSnapshot;
    try {
      task = getRegistry().get(idOrPrefix);
    } catch {
      return;
    }
    if (task.status === "running") return;
    if (!wakeArmed.has(task.id) && !wakeQueue.has(task.id)) return;
    wakeArmed.delete(task.id);
    wakeObserved.add(task.id);
  }

  function armWake(taskId: string | undefined): void {
    if (!wakeEnabled || !taskId) return;
    const reg = getRegistry();
    let current: BgTaskSnapshot;
    try {
      current = reg.get(taskId);
    } catch {
      return;
    }
    // Already finished inside the tool call: the agent has the result inline.
    if (current.status !== "running") return;
    wakeArmed.add(current.id);
    void reg
      .settled(current.id)
      .then((task) => maybeWake(task))
      .catch(() => {
        wakeArmed.delete(current.id);
      });
  }

  async function maybeWake(task: BgTaskSnapshot): Promise<void> {
    // Let an in-flight bg_join / bg_logs deliver the terminal result first: the
    // agent that already sees the outcome must not be woken again. The task
    // stays in wakeArmed for this window so a batch flush does not split it
    // away from a sibling that is settling right now.
    await new Promise((resolve) => setTimeout(resolve, 200));
    wakeArmed.delete(task.id);
    refreshUi();
    if (shuttingDown) return;
    if (wakeObserved.delete(task.id)) return;
    if ((activeWaits.get(task.id) ?? 0) > 0) return;
    enqueueWake(task);
  }

  // Coalesce: several background tasks usually finish close together, and one
  // turn per task would interrupt the user N times. Queue settled tasks and
  // flush once nothing else that would wake the session is still running, with
  // PI_BASH_BG_WAKE_BATCH_MS as the upper bound so a long-lived task (a dev
  // server, say) cannot hold finished results hostage.
  function enqueueWake(task: BgTaskSnapshot): void {
    // The agent may have read the terminal result between settle and here.
    if (wakeObserved.delete(task.id)) return;
    if (wakeQueue.size === 0) wakeFirstQueuedAt = Date.now();
    wakeQueue.set(task.id, task);
    scheduleFlush();
  }

  function siblingsRunning(): boolean {
    // Do not consult wakeArmed here: a sibling that is still inside its own
    // bash call has not been armed yet, and flushing then splits the batch.
    try {
      return getRegistry()
        .list()
        .some((t) => t.status === "running");
    } catch {
      return false;
    }
  }

  function scheduleFlush(): void {
    if (wakeFlushTimer) return;
    // While the agent is mid-turn it may still read these results itself, and a
    // message sent now would be queued as a follow-up and arrive anyway. Hold
    // the batch until the session is idle.
    if (agentBusy()) {
      wakeFlushTimer = setTimeout(() => {
        wakeFlushTimer = undefined;
        scheduleFlush();
      }, 1000);
      return;
    }
    const budgetLeft = wakeBatchMs() - (Date.now() - wakeFirstQueuedAt);
    if (budgetLeft <= 0 || !siblingsRunning()) {
      // Small grace so a sibling that settles in the same instant joins the
      // same message instead of waking the session twice.
      wakeFlushTimer = setTimeout(() => {
        wakeFlushTimer = undefined;
        void flushWake();
      }, 300);
      return;
    }
    wakeFlushTimer = setTimeout(() => {
      wakeFlushTimer = undefined;
      scheduleFlush();
    }, Math.min(500, budgetLeft));
  }

  function agentBusy(): boolean {
    try {
      return uiCtx?.isIdle?.() === false;
    } catch {
      return false;
    }
  }

  async function flushWake(): Promise<void> {
    // Re-check at send time: a bg_join can land after the task was queued but
    // before the batch flush, and that agent already has the result.
    const tasks = [...wakeQueue.values()].filter(
      (task) => !wakeObserved.delete(task.id),
    );
    wakeQueue.clear();
    wakeFirstQueuedAt = 0;
    if (tasks.length === 0 || shuttingDown) return;
    if (agentBusy()) {
      // Lost the race against the agent reading these results itself: put them
      // back and try again once the turn ends.
      if (wakeQueue.size === 0) wakeFirstQueuedAt = Date.now();
      for (const task of tasks) wakeQueue.set(task.id, task);
      scheduleFlush();
      return;
    }
    const reg = getRegistry();
    const readTail = async (id: string, maxBytes: number) => {
      try {
        return (await reg.logs(id, maxBytes)).trim();
      } catch {
        // A missing log must not suppress the wake-up itself.
        return "";
      }
    };
    const parts: string[] = [];
    if (tasks.length === 1) {
      const task = tasks[0];
      parts.push(wakeHeader(task));
      parts.push(`name: ${task.name}`);
      parts.push(`command: ${task.command}`);
      parts.push("--- 日志末尾 ---");
      parts.push((await readTail(task.id, 4000)) || "(no output)");
    } else {
      const failed = tasks.filter((t) => t.status !== "done").length;
      parts.push(
        `${tasks.length} 个后台任务已结束` +
          (failed ? `（${failed} 个非 done）` : "（全部 done）") +
          "：",
      );
      for (const task of tasks) {
        parts.push(`- ${task.id} [${task.status}]${wakeExit(task)} · ${wakeSeconds(task)}s · ${task.name}`);
      }
      for (const task of tasks) {
        parts.push("");
        parts.push(`--- ${task.id} [${task.status}] 日志末尾 ---`);
        parts.push((await readTail(task.id, 1200)) || "(no output)");
      }
    }
    parts.push(
      "",
      "这些任务是在后台跑完后自动唤起的，请基于上面的结果继续（不必再 bg_status 轮询）。",
    );
    // A batch can be held until the session is idle: say so when the results
    // are already old, instead of implying they are fresh.
    const settledAt = Math.max(
      ...tasks.map((task) => task.endedAt ?? Date.now()),
    );
    const lagMs = Date.now() - settledAt;
    if (lagMs > 60_000) {
      parts.push(
        `（这些任务已在 ${Math.round(lagMs / 60_000)} 分钟前结束，结果可能已滞后）`,
      );
    }
    sendWakeMessage(parts.join("\n"));
  }

  function wakeSeconds(task: BgTaskSnapshot): number {
    return Math.max(
      0,
      Math.round(((task.endedAt ?? Date.now()) - task.startedAt) / 1000),
    );
  }

  function wakeExit(task: BgTaskSnapshot): string {
    return task.exitCode === null ? "" : ` exitCode=${task.exitCode}`;
  }

  function wakeHeader(task: BgTaskSnapshot): string {
    return (
      `后台任务已结束：${task.id} [${task.status}]` +
      wakeExit(task) +
      ` · ${wakeSeconds(task)}s`
    );
  }

  function sendWakeMessage(text: string): void {
    try {
      const maybe = pi.sendMessage(
        { customType: "bash-bg-wake", content: text, display: true },
        { triggerTurn: true, deliverAs: "followUp" },
      ) as unknown as Promise<void> | undefined;
      if (maybe && typeof maybe.catch === "function") maybe.catch(() => {});
    } catch {
      // Best effort: failing to wake must never break the task registry.
    }
  }

  // Live footer status + a widget below the editor so the user can see how many
  // shells are still running. The ctx is captured from tool calls because the
  // task registry callbacks do not receive one.
  let uiCtx: any;
  let uiTimer: NodeJS.Timeout | undefined;
  let uiShown = false;

  // The bash call currently waiting in the foreground, keyed by tool call id.
  // Tool calls run in parallel, so a single slot would let two waiting calls
  // clobber each other and leave f8 pointing at the wrong task.
  const foregroundTasks = new Map<string, string>();

  // Newest waiting call last: Map keeps insertion order, and a call that has
  // already settled (or been released) must not win.
  function lastWaitingForegroundTask():
    | { callId: string; taskId: string }
    | undefined {
    const reg = getRegistry();
    let found: { callId: string; taskId: string } | undefined;
    for (const [callId, taskId] of foregroundTasks) {
      try {
        if (reg.get(taskId).status !== "running") continue;
      } catch {
        continue;
      }
      found = { callId, taskId };
    }
    return found;
  }

  function captureUiCtx(ctx: any): void {
    if (ctx?.ui) uiCtx = ctx;
  }

  function refreshUi(): void {
    const ctx = uiCtx;
    if (!ctx?.ui?.setStatus) return;
    let tasks: BgTaskSnapshot[] = [];
    try {
      tasks = getRegistry().list();
    } catch {
      tasks = [];
    }
    const running = tasks.filter((t) => t.status === "running");
    try {
      if (running.length === 0) {
        if (uiShown) {
          ctx.ui.setStatus("bash-bg", undefined);
          ctx.ui.setWidget("bash-bg", undefined);
          uiShown = false;
        }
        if (uiTimer) {
          clearInterval(uiTimer);
          uiTimer = undefined;
        }
        return;
      }
      uiShown = true;
      const now = Date.now();
      const elapsed = (t: BgTaskSnapshot) =>
        Math.max(0, Math.round((now - t.startedAt) / 1000));
      ctx.ui.setStatus(
        "bash-bg",
        `\u2699 ${running.length} shell${running.length > 1 ? "s" : ""}`,
      );
      const lines = [
        `\u2699 ${running.length} background shell${running.length > 1 ? "s" : ""} running`,
      ];
      for (const task of running) {
        const name = task.name.replace(/\s+/g, " ").trim();
        const short = name.length > 52 ? `${name.slice(0, 51)}\u2026` : name;
        lines.push(`  ${task.id}  ${String(elapsed(task)).padStart(3)}s  ${short}`);
      }
      ctx.ui.setWidget("bash-bg", lines, { placement: "belowEditor" });
      if (!uiTimer) {
        uiTimer = setInterval(() => refreshUi(), 1000);
        uiTimer.unref?.();
      }
    } catch {
      // The UI is best effort; a render failure must not touch task state.
    }
  }

  function registerBashTool(
    candidate: BackendCandidate | undefined,
    error: string | undefined,
    warning?: string,
    thresholdMs: number = DEFAULT_THRESHOLD_MS,
  ): void {
    const diagnostic = [error, warning].filter(Boolean).join(" ") || undefined;
    const waitLabel = thresholdLabel(thresholdMs);
    pi.registerTool({
      name: "bash",
      label: "bash",
      description: backendDescription(candidate, diagnostic, waitLabel),
      promptSnippet: backendPromptSnippet(candidate, waitLabel),
      promptGuidelines: [
        backendSyntax(candidate),
        `Leave \`timeout\` unset by default: the foreground wait is ${waitLabel}, and a command still running then is released to a background task (follow up with bg_join) instead of being killed.`,
        "Never pass `timeout` as a safety net: it is a hard kill budget, not a longer wait. A command that outlives it is killed and its work is lost. Pass `timeout` only when the user asked for a deadline, or when you deliberately want a command abandoned if it hangs.",
        `Commands running longer than ${waitLabel} (no \`timeout\`) return 'background task created' with a taskId instead of blocking; follow up with bg_status/bg_logs/bg_join/bg_kill.`,
        "When a background task finishes after the turn ended, Pi is woken up automatically with the result; end the turn instead of polling, and never sleep-poll.",
        "Creating a background task is not success: read bg_join/bg_logs (or the wake-up message) for the exit code before reporting it as done.",
        "Run independent commands concurrently: one bash call per command in the same tool block. The wake-up coalesces the whole batch into a single message.",
        "The user can press f8 to release a foreground wait and let the command keep running in the background; mention it when a command is expected to be slow. Pressing f8 also cancels any `timeout` deadline, so the command is no longer killed afterwards.",
        "Background tasks belong to this Pi session: quitting Pi kills running tasks and the wake-up only fires while Pi runs. For work that must survive the process, use nohup, a scheduler, or CI.",
        "Aborting the bash foreground wait (ESC) kills the process tree; aborting bg_join only stops waiting and leaves the task running.",
      ],
      parameters: bashSchemaFor(waitLabel),
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        captureUiCtx(ctx);
        const current = ensureBackend(ctx);
        const reg = getRegistry();
        const cwd = ctx?.cwd ?? process.cwd();
        if (typeof params.timeout === "number" && Number.isFinite(params.timeout)) {
          if (params.timeout > MAX_FOREGROUND_TIMEOUT_SECONDS) {
            throw new Error(
              `Invalid timeout: maximum is ${MAX_FOREGROUND_TIMEOUT_SECONDS} seconds`,
            );
          }
        }
        const limitMs =
          typeof params.timeout === "number" &&
          Number.isFinite(params.timeout) &&
          params.timeout > 0
            ? params.timeout * 1000
            : resolveThresholdMs(current.state.thresholdMs);
        // An explicit `timeout` is a deadline the caller chose, so missing it is
        // a failure (kill); the configured wait is only a soft threshold that
        // releases the command to the background.
        const onTimeout: "detach" | "kill" =
          typeof params.timeout === "number" &&
          Number.isFinite(params.timeout) &&
          params.timeout > 0
            ? "kill"
            : "detach";
        try {
          const result = await runBash(reg, params.command, {
            cwd,
            thresholdMs: limitMs,
            onTimeout,
            background: params.background,
            signal: signal ?? undefined,
            executor: createBackendExecutor(current.candidate!),
            env: createExecutionEnv(ctx as ExecutionContextLike),
            onTaskStarted: (taskId) => {
              foregroundTasks.set(toolCallId, taskId);
            },
            onUpdate: onUpdate
              ? (update) => onUpdate(update as any)
              : undefined,
          });
          const output = annotateBackendWarning(result.text, current.state.warning);
          if (result.background) {
            armWake(result.taskId);
            refreshUi();
            return textResult(output, { taskId: result.taskId });
          }
          if (result.exitCode !== 0 && result.exitCode !== null) {
            throw new Error(
              `${output}\n\nCommand exited with code ${result.exitCode}`,
            );
          }
          return textResult(output);
        } finally {
          foregroundTasks.delete(toolCallId);
        }
      },
    });
  }

  function syncActive(
    ctx?: any,
    forceDiscovery = false,
  ): ActiveBackend {
    const next = loadBackend(forceDiscovery);
    const nextKey = backendKey(next);
    if (!active || activeKey !== nextKey) {
      active = next;
      activeKey = nextKey;
      if (initialized) {
        registerBashTool(
          next.candidate,
          next.error,
          next.state.warning,
          resolveThresholdMs(next.state.thresholdMs),
        );
      }

    }
    notifyWarning(ctx, next.state.warning);
    return next;
  }

  function ensureBackend(ctx?: any): ActiveBackend & { candidate: BackendCandidate } {
    const current = syncActive(ctx);
    if (!current.candidate) {
      throw new Error(
        current.error ??
          (isWindowsPlatform()
            ? "No shell backend available. Install PowerShell 7, Git Bash, or PowerShell 5.1."
            : "No shell backend available. Install bash or make it discoverable on PATH."),
      );
    }
    return current as ActiveBackend & { candidate: BackendCandidate };
  }

  async function applySelection(
    selection: BackendSelection,
    ctx: any,
  ): Promise<void> {
    const candidates = discover();
    const candidate = resolveBackend(selection, candidates);
    stateStore.write(selection);
    cachedCandidates = candidates;
    cachedSelectionKey = selectionKey(selection);
    const stored = stateStore.read();
    const next: ActiveBackend = {
      state: { selection, ...(stored.thresholdMs !== undefined ? { thresholdMs: stored.thresholdMs } : {}) },
      candidates,
      candidate,
    };
    active = next;
    activeKey = backendKey(next);
    registerBashTool(
      candidate,
      undefined,
      undefined,
      resolveThresholdMs(next.state.thresholdMs),
    );
    ctx?.ui?.notify?.(`bash backend: ${formatBackend(candidate)}`, "info");
  }

  function selectionOptions(
    loaded: ActiveBackend,
  ): { text: string; selection: BackendSelection }[] {
    const options: { text: string; selection: BackendSelection }[] = [];
    let autoCandidate: BackendCandidate | undefined;
    try {
      autoCandidate = resolveBackend("auto", loaded.candidates);
    } catch {
      // Keep auto visible even when no backend is installed.
    }
    const current = loaded.state.selection;
    const marker = (backend: BackendId) =>
      current.backend === backend ? "[current] " : "";
    options.push({
      text: `${marker("auto")}auto — ${
        autoCandidate ? formatBackend(autoCandidate) : "no available backend"
      }`,
      selection: { backend: "auto" },
    });
    const seen = new Set<string>();
    for (const candidate of loaded.candidates) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      options.push({
        text: `${marker(candidate.id)}${candidate.id} — ${formatBackend(candidate)}`,
        selection: { backend: candidate.id },
      });
    }
    if (current.backend === "custom" && current.shellPath) {
      options.push({
        text: `[current] custom — ${current.shellPath}`,
        selection: { ...current },
      });
    }
    return options;
  }

  pi.on("session_start", (_event: any, ctx: any) => {
    captureUiCtx(ctx);
    refreshUi();
  });

  // Flush a held wake-up as soon as the run settles instead of waiting for the
  // idle poll to notice; the poll stays as the fallback for hosts that never
  // emit agent_settled.
  pi.on("agent_settled", () => {
    if (wakeQueue.size === 0 || shuttingDown) return;
    // Drop the idle poll so the batch goes out now, not up to a second later.
    if (wakeFlushTimer) {
      clearTimeout(wakeFlushTimer);
      wakeFlushTimer = undefined;
    }
    scheduleFlush();
  });

  // Keyboard affordance for "stop waiting on this command": the row for a
  // foreground bash call shows the hint, and one keypress releases the wait.
  // A mouse button is not an option: in regular mode the terminal owns the
  // scrollback, so components never receive clicks. The key is F8 because
  // terminals do not reliably report ctrl+shift+<letter> as distinct from
  // ctrl+<letter>.
  if (typeof (pi as any).registerShortcut === "function") {
    pi.registerShortcut("f8", {
      description: "Move the waiting bash command to the background",
      handler: (ctx: any) => {
        const waiting = lastWaitingForegroundTask();
        if (!waiting) {
          ctx?.ui?.notify?.(
            "No bash command is waiting in the foreground.",
            "info",
          );
          return;
        }
        try {
          getRegistry().detach(waiting.taskId);
          foregroundTasks.delete(waiting.callId);
          ctx?.ui?.notify?.(
            `bash ${waiting.taskId} keeps running in the background`,
            "info",
          );
        } catch (error) {
          ctx?.ui?.notify?.(
            error instanceof Error ? error.message : String(error),
            "error",
          );
        }
        refreshUi();
      },
    });
  }

  // Append the detach hint to the built-in bash row without replacing its
  // rendering. The wrapper is defensive: any renderer shape mismatch falls back
  // to the inner component untouched.
  if (typeof (pi as any).registerToolRenderer === "function") {
    pi.registerToolRenderer((toolName: string, next: () => any) => {
      if (toolName !== "bash") return next();
      const base = next();
      const innerCall = base?.renderCall;
      const innerResult = base?.renderResult;

      // The inner renderers reuse `context.lastComponent` and mutate it
      // (`setText` / `clear`), so they must keep seeing their own component.
      // Handing them the wrapper below makes them throw on every other frame;
      // the host then falls back to the generic renderer and back again, which
      // shows up as flicker and a height jump on every repaint.
      const innerContext = (context: any, key: string) => {
        const state: any = context?.state;
        return { ...context, lastComponent: state ? state[key] : undefined };
      };

      // `next()` is undefined when nothing else renders bash (this extension
      // registers the tool itself and defines no renderCall), so fall back to
      // drawing the command line ourselves instead of silently losing the hint.
      const fallbackLines = (args: any, theme: any, width: number) => {
        const command = String(args?.command ?? "");
        const title = `$ ${command}`;
        const paint = (text: string) => {
          try {
            return theme?.fg?.("toolTitle", text) ?? text;
          } catch {
            return text;
          }
        };
        return [
          title.length > width
            ? `${paint(title.slice(0, Math.max(0, width - 1)))}…`
            : paint(title),
        ];
      };

      return {
        ...(base ?? {}),
        ...(innerCall || !base
          ? {
              renderCall(args: any, theme: any, context: any) {
                const state: any = context?.state;
                let inner: any;
                try {
                  inner = innerCall(
                    args,
                    theme,
                    innerContext(context, "bashBgCallComponent"),
                  );
                  if (state && inner) state.bashBgCallComponent = inner;
                } catch {
                  // Start from scratch next frame instead of throwing forever.
                  if (state) state.bashBgCallComponent = undefined;
                  inner = undefined;
                }
                return {
                  render(width: number) {
                    let lines: string[] = [];
                    try {
                      lines = inner
                        ? (inner.render?.(width) ?? [])
                        : fallbackLines(args, theme, width);
                    } catch {
                      lines = fallbackLines(args, theme, width);
                    }
                    // `durationMs` is undefined while the call runs; the shared
                    // state flag catches hosts that report it differently.
                    const running =
                      context?.executionStarted === true &&
                      context?.durationMs === undefined &&
                      state?.bashBgFinished !== true;
                    if (!running) return lines;
                    const hint = "  ⌨ f8 → background";
                    return [
                      ...lines,
                      hint.length > width ? hint.slice(0, width) : hint,
                    ];
                  },
                  invalidate() {
                    try {
                      inner?.invalidate?.();
                    } catch {
                      // Ignore: the hint does not depend on inner state.
                    }
                  },
                };
              },
            }
          : {}),
        ...(innerResult
          ? {
              renderResult(result: any, options: any, theme: any, context: any) {
                if (context?.state) context.state.bashBgFinished = true;
                // The result component is returned unwrapped, so the host hands
                // the inner renderer back its own component: pass it through.
                return innerResult(result, options, theme, context);
              },
            }
          : {}),
      };
    });
  }

  pi.on("session_shutdown", () => {
    shuttingDown = true;
    if (uiTimer) {
      clearInterval(uiTimer);
      uiTimer = undefined;
    }
    if (uiShown) {
      try {
        uiCtx?.ui?.setStatus?.("bash-bg", undefined);
        uiCtx?.ui?.setWidget?.("bash-bg", undefined);
      } catch {
        // Ignore UI teardown failures during shutdown.
      }
      uiShown = false;
    }
    wakeArmed.clear();
    wakeQueue.clear();
    if (wakeFlushTimer) {
      clearTimeout(wakeFlushTimer);
      wakeFlushTimer = undefined;
    }
    registry?.dispose();
    registry = undefined;
  });

  // POSIX systems need no backend selector: the system Bash is the only
  // backend, so /bash-select is registered on Windows only.
  if (isWindowsPlatform()) {
    pi.registerCommand("bash-select", {
      description:
        "Choose the shell backend for the bash tool (PowerShell 7 / Git Bash / PowerShell 5.1)",
      getArgumentCompletions(argumentPrefix: string) {
        const prefix = argumentPrefix.trim().toLowerCase();
        const loaded = syncActive();
        const values = [
          "auto",
          "pwsh7",
          "gitbash",
          "powershell51",
          ...loaded.candidates.map((candidate) => candidate.path),
          ...(loaded.candidate?.id === "custom" && loaded.candidate.path
            ? [loaded.candidate.path]
            : []),
        ];
        return [...new Set(values)]
          .filter((value) => value.toLowerCase().startsWith(prefix))
          .map((value) => ({
            value,
            label: value,
          }));
      },
      async handler(args: string, ctx: any) {
        const argument = args.trim();
        try {
          if (!argument) {
            const loaded = syncActive(ctx, true);
            const choices = selectionOptions(loaded);
            const selected = await ctx.ui.select(
              "Select bash backend",
              choices.map((choice) => choice.text),
            );
            if (!selected) return;
            const choice = choices.find((value) => value.text === selected);
            if (!choice) throw new Error("Unknown backend selection");
            await applySelection(choice.selection, ctx);
            return;
          }
          await applySelection(selectionFromArgument(argument), ctx);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx?.ui?.notify?.(`bash backend not changed: ${message}`, "error");
        }
      },
    });
  }

  // How long a bash call waits before it becomes a background task is a matter
  // of taste (a slow build wants 120s, an interactive session wants 15s), so it
  // is configurable and persisted instead of hard-coded.
  function applyThreshold(thresholdMs: number | undefined, ctx: any): void {
    stateStore.writeThreshold(thresholdMs);
    const stored = stateStore.read();
    const resolved = resolveThresholdMs(stored.thresholdMs);
    if (active) {
      active = { ...active, state: { ...active.state, ...stored } };
      activeKey = backendKey(active);
      registerBashTool(
        active.candidate,
        active.error,
        active.state.warning,
        resolved,
      );
    } else {
      registerBashTool(undefined, undefined, undefined, resolved);
    }
    const source =
      thresholdMs === undefined
        ? "default"
        : Number(process.env.PI_BASH_BG_THRESHOLD_MS) > 0
          ? "saved (PI_BASH_BG_THRESHOLD_MS still wins this session)"
          : "saved";
    ctx?.ui?.notify?.(`bash foreground wait: ${thresholdLabel(resolved)} (${source})`, "info");
  }

  pi.registerCommand("bash-bg", {
    description:
      "Set how long bash waits in the foreground before a command becomes a background task",
    getArgumentCompletions(argumentPrefix: string) {
      const prefix = argumentPrefix.trim().toLowerCase();
      return ["15", "30", "60", "120", "300", "default"]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({
          value,
          label: value === "default" ? "default (30s)" : `${value}s`,
        }));
    },
    async handler(args: string, ctx: any) {
      const argument = args.trim();
      try {
        if (!argument) {
          const current = resolveThresholdMs(stateStore.read().thresholdMs);
          const options = ["5s", "15s", "30s", "60s", "120s", "300s", "default"];
          const selected = await ctx.ui.select(
            `bash foreground wait is ${thresholdLabel(current)} — select a new one`,
            options,
          );
          if (!selected) return;
          applyThreshold(parseThresholdArgument(selected), ctx);
          return;
        }
        applyThreshold(parseThresholdArgument(argument), ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx?.ui?.notify?.(`bash foreground wait not changed: ${message}`, "error");
      }
    },
  });

  const initial = syncActive();
  registerBashTool(
    initial.candidate,
    initial.error,
    initial.state.warning,
    resolveThresholdMs(initial.state.thresholdMs),
  );
  initialized = true;

  pi.registerTool({
    name: "bg_run",
    label: "bg_run",
    description:
      "Start a shell command as a background task. Returns 'background task created' with a taskId immediately; follow up with bg_status/bg_logs/bg_kill. Safe to call several times in one tool block: finished tasks are coalesced into a single wake-up.",
    promptSnippet: "Run shell commands in the background",
    parameters: bgRunSchema,
    async execute(_toolCallId, params, _signal, onUpdate, ctx) {
      captureUiCtx(ctx);
      const current = ensureBackend(ctx);
      const reg = getRegistry();
      const result = await runBash(reg, params.command, {
        cwd: ctx?.cwd ?? process.cwd(),
        background: true,
        name: params.name,
        executor: createBackendExecutor(current.candidate),
        env: createExecutionEnv(ctx as ExecutionContextLike),
        onUpdate: onUpdate
          ? (update) => onUpdate(update as any)
          : undefined,
      });
      armWake(result.taskId);
      refreshUi();
      return textResult(
        annotateBackendWarning(result.text, current.state.warning),
        { taskId: result.taskId },
      );
    },
  });

  pi.registerTool({
    name: "bg_status",
    label: "bg_status",
    description: "Show background task status. Omit taskId to list all tasks.",
    parameters: bgStatusSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      captureUiCtx(ctx);
      const reg = getRegistry();
      if (params.taskId) {
        const t = reg.get(params.taskId);
        observeIfSettled(t.id);
        return textResult(
          [
            `taskId: ${t.id}`,
            `name: ${t.name}`,
            `status: ${t.status}`,
            `exitCode: ${t.exitCode ?? "-"}`,
            `command: ${t.command}`,
          ].join("\n"),
          { taskId: t.id, status: t.status },
        );
      }
      const tasks = reg.list();
      if (tasks.length === 0)
        return textResult("(no background tasks)", { count: 0 });
      return textResult(
        tasks.map((t) => `${t.id} [${t.status}] ${t.name}`).join("\n"),
        { count: tasks.length },
      );
    },
  });

  pi.registerTool({
    name: "bg_logs",
    label: "bg_logs",
    description: "Read bounded output of a background task.",
    parameters: bgLogsSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      captureUiCtx(ctx);
      const reg = getRegistry();
      const maxBytes =
        typeof params.maxBytes === "number" &&
        Number.isFinite(params.maxBytes) &&
        params.maxBytes > 0
          ? Math.min(Math.floor(params.maxBytes), 1_000_000)
          : DEFAULT_LOGS_MAX_BYTES;
      const logs = await reg.logs(params.taskId, maxBytes);
      const t = reg.get(params.taskId);
      observeIfSettled(t.id);
      return textResult(logs || "(no output yet)", {
        taskId: t.id,
        status: t.status,
      });
    },
  });

  pi.registerTool({
    name: "bg_kill",
    label: "bg_kill",
    description: "Stop a running background task.",
    parameters: bgKillSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      captureUiCtx(ctx);
      const reg = getRegistry();
      const before = reg.get(params.taskId);
      if (before.status !== "running") {
        observeIfSettled(before.id);
        return textResult(`task ${before.id} already ${before.status}`, {
          taskId: before.id,
          status: before.status,
        });
      }
      const after = await reg.kill(params.taskId);
      observeIfSettled(after.id);
      refreshUi();
      return textResult(`killed ${after.id}`, {
        taskId: after.id,
        status: after.status,
      });
    },
  });

  pi.registerTool({
    name: "bg_join",
    label: "bg_join",
    description:
      "Wait for a background shell task to reach a terminal state, then show its status plus output tail.",
    parameters: bgWaitSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      captureUiCtx(ctx);
      const reg = getRegistry();
      if (
        typeof params.timeoutSeconds !== "number" ||
        !Number.isFinite(params.timeoutSeconds)
      ) {
        throw new Error(
          "timeoutSeconds is required: pass an explicit wait budget in seconds (1-3600).",
        );
      }
      const timeoutMs =
        Math.min(Math.max(Math.floor(params.timeoutSeconds), 1), 3600) * 1000;
      if (signal?.aborted) throw new Error("Command aborted");
      let waitedId: string | undefined;
      try {
        waitedId = reg.get(params.taskId).id;
        activeWaits.set(waitedId, (activeWaits.get(waitedId) ?? 0) + 1);
      } catch {
        waitedId = undefined;
      }
      let onAbort: (() => void) | undefined;
      const abortPromise = signal
        ? new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error("Command aborted"));
            signal.addEventListener("abort", onAbort, { once: true });
          })
        : undefined;
      try {
        const t = abortPromise
          ? await Promise.race([
              reg.waitFor(params.taskId, timeoutMs),
              abortPromise,
            ])
          : await reg.waitFor(params.taskId, timeoutMs);
        // Mark observed before any further awaits: the wake-up hook runs on its
        // own timer and must not fire for a result the agent is about to see.
        observeIfSettled(t.id);
        const tail = await reg.logs(params.taskId, 2000);
        refreshUi();
        return textResult(
          [
            `taskId: ${t.id}`,
            `status: ${t.status}`,
            `exitCode: ${t.exitCode ?? "-"}`,
            "--- tail ---",
            tail.trim() || "(no output)",
          ].join("\n"),
          { taskId: t.id, status: t.status },
        );
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.startsWith("timed out waiting for task")
        ) {
          const t = reg.get(params.taskId);
          return textResult(`still running: ${t.id} [${t.status}] ${t.name}`, {
            taskId: t.id,
            status: t.status,
          });
        }
        throw err;
      } finally {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        if (waitedId) {
          const left = (activeWaits.get(waitedId) ?? 1) - 1;
          if (left <= 0) activeWaits.delete(waitedId);
          else activeWaits.set(waitedId, left);
        }
      }
    },
  });
}

export default function (pi: ExtensionAPI): void {
  createExtension(pi);
}
