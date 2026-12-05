import { formatCreated, type TaskRegistry } from "./registry.ts";
import type { BackendExecutor } from "./operations.ts";

export const DEFAULT_THRESHOLD_MS = 5000;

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
  const task = await registry.start(command, {
    cwd: opts.cwd,
    name: opts.name,
    executor: opts.executor,
    env: opts.env,
    onData: opts.onUpdate
      ? (data) => {
          try {
            opts.onUpdate!({
              content: [{ type: "text", text: data.toString("utf8") }],
            });
          } catch {
            // A UI update failure must not fail the shell task.
          }
        }
      : undefined,
  });
  if (opts.background) {
    opts.onTaskStarted?.(task.id);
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
    const output = (await registry.logs(task.id)).trim();
    if (finished.status === "failed" && finished.exitCode === null) {
      throw new Error(output || "Command failed to start");
    }
    return {
      background: false,
      text: output || "(no output)",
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
    if (opts.signal && onAbort)
      opts.signal.removeEventListener("abort", onAbort);
  }
}
