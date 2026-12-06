import { StringDecoder } from "node:string_decoder";
import {
  DEFAULT_LOGS_MAX_BYTES,
  formatCreated,
  type TaskRegistry,
} from "./registry.ts";
import type { BackendExecutor } from "./operations.ts";

/**
 * How long a bash call waits in the foreground before it converts to a
 * background task.
 *
 * 30s rather than 5s: a command that needed only a few more seconds used to
 * cost the agent an extra model round trip (the `background task created`
 * receipt, then a `bg_join` to collect the result). Waiting inline is free in
 * that case — the model is blocked on the same command either way — so only
 * genuinely long work (dev servers, big builds) should pay for the detach.
 *
 * Override per session with PI_BASH_BG_THRESHOLD_MS, or persistently with
 * `/bash-bg <seconds>`.
 */
export const DEFAULT_THRESHOLD_MS = 30_000;
/** How often streamed output is pushed to the tool UI. */
const UPDATE_THROTTLE_MS = 100;
/** Size of the rolling output window pushed to the tool UI. */
const UPDATE_TAIL_BYTES = 8_000;

function tailOf(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buffer = Buffer.from(text, "utf8");
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString("utf8");
}

export interface RunBashOptions {
  cwd: string;
  thresholdMs?: number;
  background?: boolean;
  name?: string;
  signal?: AbortSignal;
  executor?: BackendExecutor;
  env?: NodeJS.ProcessEnv;
  onUpdate?: (update: RunBashUpdate) => void;
  /** Called once the task exists, so the caller can offer a detach action. */
  onTaskStarted?: (taskId: string) => void;
}

export interface RunBashUpdate {
  content: [{ type: "text"; text: string }];
}
export interface RunBashResult {
  background: boolean;
  taskId?: string;
  text: string;
  exitCode: number | null;
}

export async function runBash(
  registry: TaskRegistry,
  command: string,
  opts: RunBashOptions,
): Promise<RunBashResult> {
  const thresholdMs = opts.thresholdMs ?? DEFAULT_THRESHOLD_MS;
  // Decode across chunk boundaries: a raw chunk can end mid-character, and a
  // per-chunk toString() would turn the rest of that character into garbage.
  const decoder = new StringDecoder("utf8");
  let streamedTail = "";
  let acceptingOutput = true;
  let updateTimer: NodeJS.Timeout | undefined;
  let lastUpdateAt = 0;
  const emitUpdate = () => {
    if (!opts.onUpdate || !acceptingOutput) return;
    lastUpdateAt = Date.now();
    try {
      opts.onUpdate({ content: [{ type: "text", text: streamedTail }] });
    } catch {
      // A UI update failure must not fail the shell task.
    }
  };
  // The tool UI renders the latest partial result, not an append log, so send
  // a bounded snapshot of everything seen so far.
  const scheduleUpdate = () => {
    if (!opts.onUpdate || !acceptingOutput) return;
    const delay = UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
    if (delay <= 0) {
      if (updateTimer) {
        clearTimeout(updateTimer);
        updateTimer = undefined;
      }
      emitUpdate();
      return;
    }
    updateTimer ??= setTimeout(() => {
      updateTimer = undefined;
      emitUpdate();
    }, delay);
    updateTimer.unref?.();
  };
  const stopUpdates = () => {
    acceptingOutput = false;
    if (updateTimer) {
      clearTimeout(updateTimer);
      updateTimer = undefined;
    }
  };
  const task = await registry.start(command, {
    cwd: opts.cwd,
    name: opts.name,
    executor: opts.executor,
    env: opts.env,
    onData: opts.onUpdate
      ? (data) => {
          if (!acceptingOutput) return;
          streamedTail = tailOf(
            streamedTail + decoder.write(data),
            UPDATE_TAIL_BYTES,
          );
          scheduleUpdate();
        }
      : undefined,
  });
  if (opts.background) {
    opts.onTaskStarted?.(task.id);
    // The tool call returns now; the task keeps writing to its log on its own.
    stopUpdates();
    return {
      background: true,
      taskId: task.id,
      text: formatCreated(task),
      exitCode: null,
    };
  }
  opts.onTaskStarted?.(task.id);
  if (opts.signal?.aborted) {
    await registry.kill(task.id);
    throw new Error("Command aborted");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = opts.signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("Command aborted"));
        opts.signal!.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  try {
    const outcome = abortPromise
      ? await Promise.race([
          registry.waitForeground(task.id, thresholdMs),
          abortPromise,
        ])
      : await registry.waitForeground(task.id, thresholdMs);
    if (outcome.detached) {
      return {
        background: true,
        taskId: task.id,
        text: `${formatCreated(task)}\n(foreground wait released by the user; the command keeps running)`,
        exitCode: null,
      };
    }
    const finished = outcome.task;
    // Read one byte past the limit to detect truncation, then describe it: a
    // silently shortened result hides the error that usually sits at the top.
    const probe = await registry.logs(task.id, DEFAULT_LOGS_MAX_BYTES + 1);
    const truncated = Buffer.byteLength(probe, "utf8") > DEFAULT_LOGS_MAX_BYTES;
    const output = (
      truncated
        ? await registry.logs(task.id, DEFAULT_LOGS_MAX_BYTES)
        : probe
    ).trim();
    if (finished.status === "failed" && finished.exitCode === null) {
      throw new Error(
        output ||
          "Command failed before exiting (spawn error or killed by a signal). See the task log for details.",
      );
    }
    return {
      background: false,
      text: truncated
        ? `${output}\n\n[Showing the last ${Math.round(DEFAULT_LOGS_MAX_BYTES / 1024)}KB of output. Full log: ${finished.outputPath}]`
        : output || "(no output)",
      exitCode: finished.exitCode,
    };
  } catch (err) {
    if (err instanceof Error && err.message === "Command aborted") {
      await registry.kill(task.id);
      throw err;
    }
    if (
      err instanceof Error &&
      err.message.startsWith("timed out waiting for task")
    ) {
      return {
        background: true,
        taskId: task.id,
        text: formatCreated(task),
        exitCode: null,
      };
    }
    throw err;
  } finally {
    // The tool call is over: stop pushing partial output, the task (if it was
    // converted to background) keeps writing to its log on its own.
    stopUpdates();
    if (opts.signal && onAbort)
      opts.signal.removeEventListener("abort", onAbort);
  }
}
