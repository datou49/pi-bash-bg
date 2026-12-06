import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExtension } from "../index.ts";
import type { BackendCandidate } from "../src/backends.ts";
import { createBackendStateStore } from "../src/state.ts";

// An explicit `timeout` is a hard kill budget, so the tests that want a fast
// detach drive it through the configured foreground wait instead. Set before
// any tool registration so every bash call in this file sees the same value.
process.env.PI_BASH_BG_THRESHOLD_MS = "1000";

function fakePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, any>();
  const messages: any[] = [];
  const shortcuts = new Map<string, any>();
  const renderers: any[] = [];
  return {
    tools,
    handlers,
    messages,
    shortcuts,
    renderers,
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    registerShortcut(key: string, options: any) {
      shortcuts.set(key, options);
    },
    registerToolRenderer(resolver: any) {
      renderers.push(resolver);
    },
    on(event: string, handler: any) {
      handlers.set(event, handler);
    },
    sendMessage(message: any, options?: any) {
      messages.push({ message, options });
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for wake-up");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Windows keeps the log streams busy for a moment after shutdown; retry the
// rmdir instead of failing the assertions that already ran.
async function teardown(pi: any, dir: string): Promise<void> {
  pi.handlers.get("session_shutdown")?.();
  await new Promise((resolve) => setTimeout(resolve, 150));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

const testBackend: BackendCandidate = {
  id: "gitbash",
  kind: "bash",
  label: "Git Bash (test executor)",
  path: process.execPath,
  args: ["-e"],
  commandTransport: "argv",
};

async function setupExtension(pi: any, dir: string): Promise<void> {
  createExtension(pi, {
    stateStore: createBackendStateStore({
      statePath: join(dir, "pi-bash-bg.json"),
    }),
    discoverBackends: () => [testBackend],
    outputDir: join(dir, "logs"),
  });
}

test("registers bash override plus bg_run/bg_status/bg_logs/bg_kill/bg_join", async () => {
  const pi: any = fakePi();
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-ext-"));
  try {
    await setupExtension(pi, dir);
    for (const name of [
      "bash",
      "bg_run",
      "bg_status",
      "bg_logs",
      "bg_kill",
      "bg_join",
    ]) {
      assert.ok(pi.tools.has(name), `missing tool: ${name}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bash override cuts slow commands to background with task id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-ext-"));
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const bash = pi.tools.get("bash");
    const ctx: any = { cwd: dir };
    const result: any = await bash.execute(
      "call_1",
      {
        command: "setTimeout(()=>console.log('slow-done'),1500)",
      },
      undefined,
      undefined,
      ctx,
    );
    const text = result.content[0].text as string;
    assert.match(text, /background task created/);
    assert.match(text, /taskId: [0-9a-f]+/);
    assert.ok(result.details?.taskId);

    const bgLogs = pi.tools.get("bg_logs");
    let logs = "";
    for (let i = 0; i < 40; i++) {
      const out: any = await bgLogs.execute(
        "call_2",
        { taskId: result.details.taskId },
        undefined,
        undefined,
        ctx,
      );
      logs = out.content[0].text as string;
      if (/slow-done/.test(logs)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.match(logs, /slow-done/);

    const bgKill = pi.tools.get("bg_kill");
    await bgKill.execute(
      "call_3",
      { taskId: result.details.taskId },
      undefined,
      undefined,
      ctx,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bash override keeps fast commands in the foreground", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-ext-"));
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const bash = pi.tools.get("bash");
    const ctx: any = { cwd: dir };
    const result: any = await bash.execute(
      "call_1",
      { command: "console.log('hi-fg')", timeout: 30 },
      undefined,
      undefined,
      ctx,
    );
    const text = result.content[0].text as string;
    assert.match(text, /hi-fg/);
    assert.doesNotMatch(text, /background task created/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bg_join blocks until the task finishes and shows its tail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-ext-"));
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const launched: any = await pi.tools.get("bg_run").execute(
      "call_1",
      {
        command: "setTimeout(()=>console.log('waited-output'),500)",
        name: "wait-me",
      },
      undefined,
      undefined,
      ctx,
    );
    const taskId = launched.details.taskId as string;
    const waited: any = await pi.tools
      .get("bg_join")
      .execute(
        "call_2",
        { taskId, timeoutSeconds: 10 },
        undefined,
        undefined,
        ctx,
      );
    const text = waited.content[0].text as string;
    assert.match(text, /status: done/);
    assert.match(text, /waited-output/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bg_join reports still running instead of hanging past its timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-ext-"));
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const launched: any = await pi.tools.get("bg_run").execute(
      "call_1",
      {
        command: "setTimeout(()=>{},30000)",
        name: "long",
      },
      undefined,
      undefined,
      ctx,
    );
    const taskId = launched.details.taskId as string;
    const waited: any = await pi.tools
      .get("bg_join")
      .execute(
        "call_2",
        { taskId, timeoutSeconds: 1 },
        undefined,
        undefined,
        ctx,
      );
    assert.match(waited.content[0].text as string, /still running/);
    await pi.tools
      .get("bg_kill")
      .execute("call_3", { taskId }, undefined, undefined, ctx);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bg_join requires an explicit timeoutSeconds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-ext-"));
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const launched: any = await pi.tools.get("bg_run").execute(
      "call_1",
      {
        command: "setTimeout(()=>{},30000)",
        name: "long",
      },
      undefined,
      undefined,
      ctx,
    );
    const taskId = launched.details.taskId as string;
    await assert.rejects(
      pi.tools
        .get("bg_join")
        .execute("call_2", { taskId }, undefined, undefined, ctx),
      /timeoutSeconds is required/,
    );
    await pi.tools
      .get("bg_kill")
      .execute("call_3", { taskId }, undefined, undefined, ctx);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("aborting bg_join stops waiting but leaves the task running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-ext-"));
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const launched: any = await pi.tools.get("bg_run").execute(
      "call_1",
      {
        command: "setTimeout(()=>{},30000)",
        name: "long",
      },
      undefined,
      undefined,
      ctx,
    );
    const taskId = launched.details.taskId as string;
    const controller = new AbortController();
    const pending = pi.tools
      .get("bg_join")
      .execute(
        "call_2",
        { taskId, timeoutSeconds: 30 },
        controller.signal,
        undefined,
        ctx,
      );
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(pending, /aborted/i);
    const status: any = await pi.tools
      .get("bg_status")
      .execute("call_3", { taskId }, undefined, undefined, ctx);
    assert.match(status.content[0].text as string, /status: running/);
    await pi.tools
      .get("bg_kill")
      .execute("call_4", { taskId }, undefined, undefined, ctx);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("wakes the session when a backgrounded task finishes unobserved", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-wake-"));
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const launched: any = await pi.tools.get("bash").execute(
      "call_1",
      { command: "setTimeout(()=>console.log('wake-done'),1600)" },
      undefined,
      undefined,
      ctx,
    );
    assert.match(launched.content[0].text as string, /background task created/);
    assert.equal(pi.messages.length, 0, "no wake-up while the task runs");

    await waitFor(() => pi.messages.length > 0);
    const wake = pi.messages[0];
    assert.equal(wake.message.customType, "bash-bg-wake");
    assert.equal(wake.options.triggerTurn, true);
    assert.equal(wake.options.deliverAs, "followUp");
    assert.match(wake.message.content as string, /\[done\]/);
    assert.match(wake.message.content as string, /wake-done/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stays quiet when the agent already saw the terminal result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-wake-"));
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const launched: any = await pi.tools.get("bash").execute(
      "call_1",
      { command: "setTimeout(()=>console.log('joined-done'),1600)" },
      undefined,
      undefined,
      ctx,
    );
    const taskId = launched.details.taskId as string;
    const joined: any = await pi.tools
      .get("bg_join")
      .execute("call_2", { taskId, timeoutSeconds: 20 }, undefined, undefined, ctx);
    assert.match(joined.content[0].text as string, /status: done/);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(pi.messages, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PI_BASH_BG_WAKE=0 disables the wake-up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-wake-"));
  const previous = process.env.PI_BASH_BG_WAKE;
  process.env.PI_BASH_BG_WAKE = "0";
  try {
    const pi: any = fakePi();
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    await pi.tools.get("bash").execute(
      "call_1",
      { command: "setTimeout(()=>console.log('quiet-done'),1600)" },
      undefined,
      undefined,
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.deepEqual(pi.messages, []);
  } finally {
    if (previous === undefined) delete process.env.PI_BASH_BG_WAKE;
    else process.env.PI_BASH_BG_WAKE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("coalesces sibling tasks into one wake-up message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-wake-"));
  const pi: any = fakePi();
  try {
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const bash = pi.tools.get("bash");
    const first: any = await bash.execute(
      "call_1",
      { command: "setTimeout(()=>console.log('batch-A'),1600)" },
      undefined,
      undefined,
      ctx,
    );
    const second: any = await bash.execute(
      "call_2",
      { command: "setTimeout(()=>console.log('batch-B'),2600)" },
      undefined,
      undefined,
      ctx,
    );
    await waitFor(() => pi.messages.length > 0, 12000);
    // Give a stray second wake the chance to show up before asserting.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(pi.messages.length, 1, "one wake-up for the whole batch");
    const text = pi.messages[0].message.content as string;
    assert.match(text, /2 个后台任务已结束/);
    assert.ok(text.includes(first.details.taskId), "missing first task id");
    assert.ok(text.includes(second.details.taskId), "missing second task id");
    assert.match(text, /batch-A/);
    assert.match(text, /batch-B/);
  } finally {
    await teardown(pi, dir);
  }
});

test("a long-lived task cannot hold a finished sibling hostage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-wake-"));
  const previous = process.env.PI_BASH_BG_WAKE_BATCH_MS;
  process.env.PI_BASH_BG_WAKE_BATCH_MS = "1200";
  const pi: any = fakePi();
  try {
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const bash = pi.tools.get("bash");
    await bash.execute(
      "call_1",
      { command: "setTimeout(()=>console.log('quick'),1600)" },
      undefined,
      undefined,
      ctx,
    );
    const long: any = await bash.execute(
      "call_2",
      { command: "setTimeout(()=>console.log('slow'),20000)" },
      undefined,
      undefined,
      ctx,
    );
    await waitFor(() => pi.messages.length > 0, 12000);
    const text = pi.messages[0].message.content as string;
    assert.match(text, /quick/, "finished task reported without waiting");
    assert.ok(long.details.taskId, "long task still registered");
  } finally {
    if (previous === undefined) delete process.env.PI_BASH_BG_WAKE_BATCH_MS;
    else process.env.PI_BASH_BG_WAKE_BATCH_MS = previous;
    await teardown(pi, dir);
  }
});

test("footer status and below-editor widget track running shells", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-ui-"));
  const statuses: Array<[string, string | undefined]> = [];
  const widgets: Array<[string, any, any]> = [];
  const pi: any = fakePi();
  try {
    await setupExtension(pi, dir);
    const ctx: any = {
      cwd: dir,
      ui: {
        setStatus(key: string, value: string | undefined) {
          statuses.push([key, value]);
        },
        setWidget(key: string, value: any, opts?: any) {
          widgets.push([key, value, opts]);
        },
      },
    };
    const launched: any = await pi.tools.get("bash").execute(
      "call_1",
      { command: "setTimeout(()=>console.log('ui'),6000)" },
      undefined,
      undefined,
      ctx,
    );
    const taskId = launched.details.taskId as string;
    assert.equal(statuses.at(-1)?.[1], "⚙ 1 shell");
    const last = widgets.at(-1)!;
    assert.equal(last[0], "bash-bg");
    assert.equal(last[2].placement, "belowEditor");
    assert.match((last[1] as string[]).join("\n"), /1 background shell running/);
    assert.match((last[1] as string[]).join("\n"), new RegExp(taskId));

    await pi.tools
      .get("bg_kill")
      .execute("call_2", { taskId }, undefined, undefined, ctx);
    assert.equal(statuses.at(-1)?.[1], undefined, "status cleared when idle");
    assert.equal(widgets.at(-1)?.[1], undefined, "widget cleared when idle");
  } finally {
    await teardown(pi, dir);
  }
});

test("f8 releases the foreground wait without killing the task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-detach-"));
  const pi: any = fakePi();
  const notices: string[] = [];
  try {
    await setupExtension(pi, dir);
    const ctx: any = {
      cwd: dir,
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        setStatus() {},
        setWidget() {},
      },
    };
    const bash = pi.tools.get("bash");
    const pending = bash.execute(
      "call_1",
      { command: "setTimeout(()=>console.log('detached-done'),5000)", timeout: 60 },
      undefined,
      undefined,
      ctx,
    );
    // Let the tool settle into its foreground wait, then press the shortcut.
    await new Promise((resolve) => setTimeout(resolve, 700));
    const shortcut = pi.shortcuts.get("f8");
    assert.ok(shortcut, "f8 is registered");
    shortcut.handler(ctx);

    const result: any = await pending;
    assert.match(result.content[0].text as string, /background task created/);
    assert.match(result.content[0].text as string, /released by the user/);
    assert.ok(notices.some((n) => /keeps running in the background/.test(n)));

    const taskId = result.details.taskId as string;
    const status: any = await pi.tools
      .get("bg_status")
      .execute("call_2", { taskId }, undefined, undefined, ctx);
    assert.match(status.content[0].text as string, /status: running/);

    const joined: any = await pi.tools
      .get("bg_join")
      .execute("call_3", { taskId, timeoutSeconds: 25 }, undefined, undefined, ctx);
    assert.match(joined.content[0].text as string, /status: done/);
    assert.match(joined.content[0].text as string, /detached-done/);
  } finally {
    await teardown(pi, dir);
  }
});

test("the detach hint is appended to the bash row without replacing it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-detach-"));
  const pi: any = fakePi();
  try {
    await setupExtension(pi, dir);
    assert.equal(pi.renderers.length, 1);
    const resolver = pi.renderers[0];
    const innerLines = ["$ echo hi"];
    const next = () => ({
      renderCall: () => ({
        render: () => innerLines,
        invalidate() {},
      }),
      renderResult: () => ({
        render: () => ["output"],
        invalidate() {},
      }),
    });
    const wrapped = resolver("bash", next);
    const runningCtx = { executionStarted: true, durationMs: undefined, state: {} };
    const component = wrapped.renderCall({ command: "echo hi" }, {}, runningCtx);
    const lines = component.render(80);
    assert.deepEqual(lines.slice(0, 1), innerLines);
    assert.match(lines.at(-1), /f8/);

    // Hidden once the call finished, and after the result renderer ran.
    const doneCtx = { executionStarted: true, durationMs: 42, state: {} };
    const doneRow = wrapped.renderCall({ command: "echo hi" }, {}, doneCtx);
    assert.deepEqual(doneRow.render(80), innerLines);
    wrapped.renderResult?.({}, {}, {}, doneCtx);
    assert.equal(doneCtx.state.bashBgFinished, true);

    // No inner renderer: the fallback still shows the command and the hint.
    const bare = resolver("bash", () => undefined);
    const bareRow = bare.renderCall({ command: "echo hi" }, {}, runningCtx);
    const bareLines = bareRow.render(80);
    assert.match(bareLines[0], /echo hi/);
    assert.match(bareLines.at(-1), /f8/);

    // Other tools are untouched.
    const fallback = next();
    assert.equal(resolver("read", () => fallback), fallback);
  } finally {
    await teardown(pi, dir);
  }
});

test("a task joined after it was queued is dropped from the batch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-wake-"));
  const pi: any = fakePi();
  try {
    await setupExtension(pi, dir);
    const ctx: any = { cwd: dir };
    const bash = pi.tools.get("bash");
    const first: any = await bash.execute(
      "call_1",
      { command: "setTimeout(()=>console.log('queued-A'),1600)" },
      undefined,
      undefined,
      ctx,
    );
    const second: any = await bash.execute(
      "call_2",
      { command: "setTimeout(()=>console.log('queued-B'),3200)" },
      undefined,
      undefined,
      ctx,
    );
    // A settles and is queued while B still runs; the agent then joins A.
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const joined: any = await pi.tools
      .get("bg_join")
      .execute(
        "call_3",
        { taskId: first.details.taskId, timeoutSeconds: 20 },
        undefined,
        undefined,
        ctx,
      );
    assert.match(joined.content[0].text as string, /status: done/);

    await waitFor(() => pi.messages.length > 0, 12000);
    const text = pi.messages[0].message.content as string;
    assert.ok(
      !text.includes(first.details.taskId),
      "joined task must not be reported again",
    );
    assert.ok(text.includes(second.details.taskId), "unjoined task is reported");
  } finally {
    await teardown(pi, dir);
  }
});

test("the wake-up waits until the agent is idle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-wake-"));
  const pi: any = fakePi();
  let idle = false;
  try {
    await setupExtension(pi, dir);
    const ctx: any = {
      cwd: dir,
      isIdle: () => idle,
      ui: { notify() {}, setStatus() {}, setWidget() {} },
    };
    await pi.tools.get("bash").execute(
      "call_1",
      { command: "setTimeout(()=>console.log('busy-done'),1600)" },
      undefined,
      undefined,
      ctx,
    );
    // The task settles while the agent is still working: no message yet.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.deepEqual(pi.messages, [], "held while the agent is busy");

    idle = true;
    await waitFor(() => pi.messages.length > 0, 8000);
    assert.match(pi.messages[0].message.content as string, /busy-done/);
  } finally {
    await teardown(pi, dir);
  }
});

test("a held wake-up is dropped when the agent reads the task first", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-wake-"));
  const pi: any = fakePi();
  let idle = false;
  try {
    await setupExtension(pi, dir);
    const ctx: any = {
      cwd: dir,
      isIdle: () => idle,
      ui: { notify() {}, setStatus() {}, setWidget() {} },
    };
    const launched: any = await pi.tools.get("bash").execute(
      "call_1",
      { command: "setTimeout(()=>console.log('joined-while-busy'),1600)" },
      undefined,
      undefined,
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 2200));
    await pi.tools
      .get("bg_join")
      .execute(
        "call_2",
        { taskId: launched.details.taskId, timeoutSeconds: 20 },
        undefined,
        undefined,
        ctx,
      );
    idle = true;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.deepEqual(pi.messages, [], "nothing to report, the agent saw it");
  } finally {
    await teardown(pi, dir);
  }
});

test("f8 releases each waiting bash call when calls run in parallel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-parallel-"));
  const pi: any = fakePi();
  const notices: string[] = [];
  try {
    await setupExtension(pi, dir);
    const ctx: any = {
      cwd: dir,
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        setStatus() {},
        setWidget() {},
      },
    };
    const bash = pi.tools.get("bash");
    // Pi runs tool calls in parallel by default, so two foreground waits can
    // be live at the same time.
    const first = bash.execute(
      "call_1",
      { command: "setTimeout(()=>{},6000)", timeout: 60 },
      undefined,
      undefined,
      ctx,
    );
    const second = bash.execute(
      "call_2",
      { command: "setTimeout(()=>{},6000)", timeout: 60 },
      undefined,
      undefined,
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 700));
    const shortcut = pi.shortcuts.get("f8");
    shortcut.handler(ctx);
    await new Promise((resolve) => setTimeout(resolve, 400));
    shortcut.handler(ctx);

    const results: any[] = await Promise.all([first, second]);
    for (const result of results) {
      const text = result.content[0].text as string;
      assert.match(text, /background task created/);
      assert.match(text, /released by the user/);
    }
    assert.ok(
      !notices.some((notice) => /No bash command is waiting/.test(notice)),
      "both waiting calls must be reachable by f8",
    );
  } finally {
    await teardown(pi, dir);
  }
});

test("the renderer wrapper hands the inner renderer its own component", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-render-"));
  const pi: any = fakePi();
  try {
    await setupExtension(pi, dir);
    const resolver = pi.renderers[0];
    // Model the built-in bash renderer: it reuses `context.lastComponent` and
    // mutates it (`setText`), exactly like the real Text/Container components.
    const next = () => ({
      renderCall: (_args: any, _theme: any, context: any) => {
        const component =
          context.lastComponent ??
          ({
            text: "",
            setText(value: string) {
              this.text = value;
            },
            render() {
              return [this.text];
            },
          } as any);
        component.setText("$ echo hi");
        return component;
      },
      renderResult: () => ({ render: () => ["output"], invalidate() {} }),
    });
    const wrapped = resolver("bash", next);
    const state: any = {};
    let last: any;
    // Several frames, as the host renders the row repeatedly while a call runs.
    for (let frame = 0; frame < 4; frame++) {
      const context = {
        executionStarted: true,
        durationMs: undefined,
        state,
        lastComponent: last,
      };
      const component = wrapped.renderCall({ command: "echo hi" }, {}, context);
      last = component;
      const lines = component.render(80);
      assert.match(lines[0], /echo hi/, `frame ${frame} keeps the inner rendering`);
      assert.match(lines.at(-1), /f8/, `frame ${frame} keeps the hint`);
    }
  } finally {
    await teardown(pi, dir);
  }
});

test("an explicit timeout kills the bash command instead of backgrounding it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-hard-timeout-"));
  const pi: any = fakePi();
  try {
    await setupExtension(pi, dir);
    const ctx: any = {
      cwd: dir,
      ui: { notify() {}, setStatus() {}, setWidget() {} },
    };
    const bash = pi.tools.get("bash");
    await assert.rejects(
      bash.execute(
        "call_timeout",
        { command: "console.log('partial'); setTimeout(()=>{},30000)", timeout: 1 },
        undefined,
        undefined,
        ctx,
      ),
      (error: Error) => {
        assert.match(error.message, /killed after the 1s timeout budget/);
        // The output the command managed to produce is not thrown away.
        assert.match(error.message, /partial/);
        assert.match(error.message, /bg_run/);
        return true;
      },
    );
    // The whole tool contract changed here: this call must not hand back a
    // taskId, and it must not leave a running task behind.
    const listed: any = await pi.tools
      .get("bg_status")
      .execute("call_list", {}, undefined, undefined, ctx);
    const lines = String(listed.content[0].text).trim().split("\n");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[killed\]/);
  } finally {
    await teardown(pi, dir);
  }
});

test("the timeout deadline does not apply once f8 released the wait", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bash-bg-f8-timeout-"));
  const pi: any = fakePi();
  try {
    await setupExtension(pi, dir);
    const ctx: any = {
      cwd: dir,
      ui: { notify() {}, setStatus() {}, setWidget() {} },
    };
    const bash = pi.tools.get("bash");
    const pending = bash.execute(
      "call_f8",
      { command: "setTimeout(()=>console.log('survived'),4000)", timeout: 1 },
      undefined,
      undefined,
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    pi.shortcuts.get("f8").handler(ctx);
    const result: any = await pending;
    assert.match(result.content[0].text, /released by the user/);
    assert.match(result.content[0].text, /timeout deadline is cancelled/);
    // Past the 1s deadline the command is still alive and finishes normally.
    const joined: any = await pi.tools
      .get("bg_join")
      .execute(
        "call_join",
        { taskId: result.details.taskId, timeoutSeconds: 20 },
        undefined,
        undefined,
        ctx,
      );
    assert.match(joined.content[0].text, /status: done/);
    assert.match(joined.content[0].text, /survived/);
  } finally {
    await teardown(pi, dir);
  }
});
