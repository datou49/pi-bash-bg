import {
  createWriteStream,
  readdirSync,
  statSync,
  unlinkSync,
  type WriteStream,
} from "node:fs";
import { open } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { BackendExecutor, ExecutionResult } from "./operations.ts";

export type TaskStatus = "running" | "done" | "failed" | "killed";

export interface BgTaskSnapshot {
  id: string;
  name: string;
  command: string;
  cwd: string;
  status: TaskStatus;
  exitCode: number | null;
  outputPath: string;
  startedAt: number;
  endedAt?: number;
}

export interface StartOptions {
  cwd: string;
  name?: string;
  executor?: BackendExecutor;
  env?: NodeJS.ProcessEnv;
  onData?: (data: Buffer) => void;
}

export interface TaskRegistry {
  start(command: string, opts: StartOptions): Promise<BgTaskSnapshot>;
  get(idOrPrefix: string): BgTaskSnapshot;
  list(): BgTaskSnapshot[];
  logs(idOrPrefix: string, maxBytes?: number): Promise<string>;
  kill(idOrPrefix: string): Promise<BgTaskSnapshot>;
  waitFor(idOrPrefix: string, timeoutMs?: number): Promise<BgTaskSnapshot>;
  /** Resolve when the task settles, with no timeout. Used by wake-up hooks. */
  settled(idOrPrefix: string): Promise<BgTaskSnapshot>;
  /**
   * Wait for a foreground tool call, but let a user action cut the wait short
   * without killing the process.
   */
  waitForeground(
    idOrPrefix: string,
    timeoutMs: number,
  ): Promise<{ task: BgTaskSnapshot; detached: boolean }>;
  /** Stop a foreground wait; the task keeps running. */
  detach(idOrPrefix: string): BgTaskSnapshot;
  dispose(): void;
}

interface Internal {
  snapshot: BgTaskSnapshot;
  controller: AbortController;
  stream: WriteStream | undefined;
  /** Set once a log write failed; the log becomes best effort from then on. */
  streamBroken: boolean;
  logError?: string;
  killed: boolean;
  done: Promise<BgTaskSnapshot>;
  resolveDone: (t: BgTaskSnapshot) => void;
  detached: Promise<void>;
  resolveDetached: () => void;
}

export const DEFAULT_LOGS_MAX_BYTES = 20_000;

/** How long a finished task stays addressable by bg_status/bg_logs. */
const DEFAULT_RETAIN_SETTLED_MS = 30 * 60_000;
/** Upper bound on finished tasks kept in memory. */
const DEFAULT_MAX_SETTLED = 200;
/** Orphaned log files older than this are removed when a registry starts. */
const LOG_PRUNE_AGE_MS = 24 * 60 * 60_000;
const LOG_FILE_PATTERN = /^[0-9a-f]{8}\.log$/;

export function formatCreated(
  task: Pick<BgTaskSnapshot, "id" | "name">,
): string {
  return [
    "background task created",
    `taskId: ${task.id}`,
    `name: ${task.name}`,
    `poll: bg_status {"taskId":"${task.id}"} · read: bg_logs · wait: bg_join · stop: bg_kill`,
  ].join("\n");
}

export interface TaskRegistryOptions {
  dir: string;
  executor?: BackendExecutor;
  /** Keep finished tasks at least this long (default 30 minutes). */
  retainSettledMs?: number;
  /** Keep at most this many finished tasks (default 200). */
  maxSettled?: number;
}

/**
 * Log files are named after the task id, so a file whose task is gone can never
 * be read again: prune the ones left behind by previous Pi runs.
 */
function pruneOrphanLogs(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - LOG_PRUNE_AGE_MS;
  for (const name of entries) {
    if (!LOG_FILE_PATTERN.test(name)) continue;
    const path = join(dir, name);
    try {
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
    } catch {
      // A file that vanished or is locked is not worth reporting.
    }
  }
}

export function createTaskRegistry(opts: TaskRegistryOptions): TaskRegistry {
  const tasks = new Map<string, Internal>();
  const retainSettledMs = opts.retainSettledMs ?? DEFAULT_RETAIN_SETTLED_MS;
  const maxSettled = opts.maxSettled ?? DEFAULT_MAX_SETTLED;
  pruneOrphanLogs(opts.dir);

  function snapshotOf(t: Internal): BgTaskSnapshot {
    return { ...t.snapshot };
  }

  function resolve(idOrPrefix: string): Internal {
    const exact = tasks.get(idOrPrefix);
    if (exact) return exact;
    const matches = [...tasks.values()].filter((t) =>
      t.snapshot.id.startsWith(idOrPrefix),
    );
    if (matches.length === 1) return matches[0];
    throw new Error(
      matches.length === 0
        ? `unknown task: ${idOrPrefix}`
        : `ambiguous task prefix: ${idOrPrefix}`,
    );
  }

  function settle(
    t: Internal,
    status: TaskStatus,
    exitCode: number | null,
  ): void {
    if (t.snapshot.status !== "running") return;
    t.snapshot = { ...t.snapshot, status, exitCode, endedAt: Date.now() };
    const settledSnapshot = { ...t.snapshot };
    if (t.stream && !t.streamBroken) {
      t.stream.end(() => t.resolveDone(settledSnapshot));
    } else {
      // A broken stream never calls back; settle without waiting for it.
      t.resolveDone(settledSnapshot);
    }
  }

  /**
   * Drop finished tasks that outlived their retention window or overflow the
   * cap, together with their log files. Without this the task table and the
   * temp directory grow for the whole life of the Pi process.
   */
  function sweep(): void {
    const now = Date.now();
    const finished = [...tasks.values()]
      .filter((t) => t.snapshot.status !== "running")
      .sort((a, b) => (a.snapshot.endedAt ?? 0) - (b.snapshot.endedAt ?? 0));
    const overflow = Math.max(0, finished.length - maxSettled);
    for (const [index, task] of finished.entries()) {
      const expired = now - (task.snapshot.endedAt ?? now) > retainSettledMs;
      if (!expired && index >= overflow) continue;
      tasks.delete(task.snapshot.id);
      try {
        unlinkSync(task.snapshot.outputPath);
      } catch {
        // Already gone; nothing to clean up.
      }
    }
  }

  function settleExecution(t: Internal, result: ExecutionResult): void {
    if (t.killed || t.controller.signal.aborted) {
      settle(t, "killed", null);
    } else {
      settle(t, result.exitCode === 0 ? "done" : "failed", result.exitCode);
    }
  }

  async function start(
    command: string,
    startOpts: StartOptions,
  ): Promise<BgTaskSnapshot> {
    const id = randomBytes(4).toString("hex");
    const outputPath = join(opts.dir, `${id}.log`);
    const stream = createWriteStream(outputPath, { flags: "a" });
    let resolveDone!: (t: BgTaskSnapshot) => void;
    const done = new Promise<BgTaskSnapshot>((resolvePromise) => {
      resolveDone = resolvePromise;
    });
    let resolveDetached!: () => void;
    const detached = new Promise<void>((resolvePromise) => {
      resolveDetached = resolvePromise;
    });
    const internal: Internal = {
      snapshot: {
        id,
        name: startOpts.name?.trim() || command.slice(0, 60) || id,
        command,
        cwd: startOpts.cwd,
        status: "running",
        exitCode: null,
        outputPath,
        startedAt: Date.now(),
      },
      controller: new AbortController(),
      stream,
      streamBroken: false,
      killed: false,
      done,
      resolveDone,
      detached,
      resolveDetached,
    };
    tasks.set(id, internal);

    // Writing the log can fail (temp directory swept, disk full, file locked on
    // Windows). Without a listener Node raises an uncaught 'error' event and
    // takes the whole Pi process down, so the log degrades to best effort and
    // the task itself keeps running.
    stream.on("error", (error: unknown) => {
      internal.streamBroken = true;
      internal.logError =
        error instanceof Error ? error.message : String(error);
    });
    const writeLog = (data: string | Buffer) => {
      if (internal.streamBroken) return;
      try {
        stream.write(data);
      } catch {
        internal.streamBroken = true;
      }
    };

    const executor = startOpts.executor ?? opts.executor;
    if (!executor) {
      writeLog("\n[execution error: no backend executor configured]\n");
      settle(internal, "failed", null);
      return snapshotOf(internal);
    }

    let execution: Promise<ExecutionResult>;
    try {
      execution = executor.exec(command, startOpts.cwd, {
        onData: (data) => {
          writeLog(data);
          startOpts.onData?.(data);
        },
        signal: internal.controller.signal,
        env: startOpts.env,
      });
    } catch (error) {
      writeLog(
        `\n[spawn error: ${error instanceof Error ? error.message : String(error)}]\n`,
      );
      settle(internal, "failed", null);
      return snapshotOf(internal);
    }

    void execution
      .then((result) => settleExecution(internal, result))
      .catch((error: unknown) => {
        if (internal.killed || internal.controller.signal.aborted) {
          settle(internal, "killed", null);
          return;
        }
        writeLog(
          `\n[spawn error: ${error instanceof Error ? error.message : String(error)}]\n`,
        );
        settle(internal, "failed", null);
      });
    sweep();
    return snapshotOf(internal);
  }

  function get(idOrPrefix: string): BgTaskSnapshot {
    return snapshotOf(resolve(idOrPrefix));
  }

  function list(): BgTaskSnapshot[] {
    return [...tasks.values()]
      .map(snapshotOf)
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  async function logs(
    idOrPrefix: string,
    maxBytes = DEFAULT_LOGS_MAX_BYTES,
  ): Promise<string> {
    const t = resolve(idOrPrefix);
    const path = t.snapshot.outputPath;
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(path, "r");
    } catch {
      return t.logError ? `(log unavailable: ${t.logError})` : "";
    }
    try {
      const { size } = await handle.stat();
      if (size === 0) {
        return t.logError ? `(log unavailable: ${t.logError})` : "";
      }
      // Read only the tail: a runaway command can leave a log far larger than
      // memory would like, and bg_logs only ever shows the end of it.
      const length = Math.min(size, Math.max(1, Math.floor(maxBytes)));
      const start = size - length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      let offset = 0;
      // Drop a partial leading sequence so the tail does not start with a
      // replacement character.
      if (start > 0) {
        while (offset < bytesRead && (buffer[offset] & 0xc0) === 0x80) offset++;
      }
      return buffer.subarray(offset, bytesRead).toString("utf8");
    } catch {
      return t.logError ? `(log unavailable: ${t.logError})` : "";
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async function kill(idOrPrefix: string): Promise<BgTaskSnapshot> {
    const t = resolve(idOrPrefix);
    if (t.snapshot.status !== "running") return snapshotOf(t);
    t.killed = true;
    t.controller.abort();
    // Wait for the executor to actually reap the process tree instead of
    // declaring it killed on a fixed timer while it may still be writing.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        t.done,
        new Promise<void>((resolvePromise) => {
          timer = setTimeout(resolvePromise, 5000);
          timer.unref?.();
        }),
      ]);
    } catch {
      // Best effort; fall through to the snapshot below.
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (t.snapshot.status === "running") settle(t, "killed", null);
    return snapshotOf(t);
  }

  async function waitFor(
    idOrPrefix: string,
    timeoutMs = 30_000,
  ): Promise<BgTaskSnapshot> {
    const t = resolve(idOrPrefix);
    if (t.snapshot.status !== "running") return snapshotOf(t);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        t.done,
        new Promise<BgTaskSnapshot>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error(`timed out waiting for task ${t.snapshot.id}`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function settled(idOrPrefix: string): Promise<BgTaskSnapshot> {
    const t = resolve(idOrPrefix);
    if (t.snapshot.status !== "running") return Promise.resolve(snapshotOf(t));
    return t.done;
  }

  async function waitForeground(
    idOrPrefix: string,
    timeoutMs: number,
  ): Promise<{ task: BgTaskSnapshot; detached: boolean }> {
    const t = resolve(idOrPrefix);
    if (t.snapshot.status !== "running") {
      return { task: snapshotOf(t), detached: false };
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        t.done.then((task) => ({ task, detached: false })),
        t.detached.then(() => ({ task: snapshotOf(t), detached: true })),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error(`timed out waiting for task ${t.snapshot.id}`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function detach(idOrPrefix: string): BgTaskSnapshot {
    const t = resolve(idOrPrefix);
    if (t.snapshot.status !== "running") return snapshotOf(t);
    t.resolveDetached();
    return snapshotOf(t);
  }

  function dispose(): void {
    for (const t of tasks.values()) {
      if (t.snapshot.status === "running") {
        t.killed = true;
        t.controller.abort();
      }
    }
  }

  return {
    start,
    get,
    list,
    logs,
    kill,
    waitFor,
    settled,
    waitForeground,
    detach,
    dispose,
  };
}
