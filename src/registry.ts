import { createWriteStream, type WriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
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
  killed: boolean;
  done: Promise<BgTaskSnapshot>;
  resolveDone: (t: BgTaskSnapshot) => void;
  detached: Promise<void>;
  resolveDetached: () => void;
}

export const DEFAULT_LOGS_MAX_BYTES = 20_000;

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

export function createTaskRegistry(opts: {
  dir: string;
  executor?: BackendExecutor;
}): TaskRegistry {
  const tasks = new Map<string, Internal>();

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
    if (t.stream) {
      t.stream.end(() => t.resolveDone(settledSnapshot));
    } else {
      t.resolveDone(settledSnapshot);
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
      killed: false,
      done,
      resolveDone,
      detached,
      resolveDetached,
    };
    tasks.set(id, internal);

    const executor = startOpts.executor ?? opts.executor;
    if (!executor) {
      stream.write("\n[execution error: no backend executor configured]\n");
      settle(internal, "failed", null);
      return snapshotOf(internal);
    }

    let execution: Promise<ExecutionResult>;
    try {
      execution = executor.exec(command, startOpts.cwd, {
        onData: (data) => {
          stream.write(data);
          startOpts.onData?.(data);
        },
        signal: internal.controller.signal,
        env: startOpts.env,
      });
    } catch (error) {
      stream.write(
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
        stream.write(
          `\n[spawn error: ${error instanceof Error ? error.message : String(error)}]\n`,
        );
        settle(internal, "failed", null);
      });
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
    let content: string;
    try {
      content = await readFile(t.snapshot.outputPath, "utf8");
    } catch {
      return "";
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes <= maxBytes) return content;
    // Slice by UTF-8 bytes, then drop a partial leading sequence so the tail
    // does not start with a replacement character.
    const tail = Buffer.from(content, "utf8").subarray(bytes - maxBytes);
    let start = 0;
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
    return tail.subarray(start).toString("utf8");
  }

  async function kill(idOrPrefix: string): Promise<BgTaskSnapshot> {
    const t = resolve(idOrPrefix);
    if (t.snapshot.status !== "running") return snapshotOf(t);
    t.killed = true;
    t.controller.abort();
    // If the executor has already been reaped, settle on the next tick.
    setTimeout(() => settle(t, "killed", null), 1000).unref?.();
    try {
      await Promise.race([t.done, new Promise((r) => setTimeout(r, 3000))]);
    } catch {
      // Best effort; fall through to snapshot below.
    }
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
