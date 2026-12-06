import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import {
  isForbiddenShellPath,
  createCustomCandidate,
  type BackendId,
  type BackendSelection,
} from "./backends.ts";

function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

const STATE_VERSION = 1;
const DEFAULT_STATE_NAME = "pi-bash-bg.json";

/** Bounds for the persisted `/bash-bg` override, in milliseconds. */
export const MIN_THRESHOLD_MS = 1_000;
export const MAX_THRESHOLD_MS = 86_400_000;

const VALID_BACKENDS = new Set<BackendId>([
  "auto",
  "bash",
  "gitbash",
  "pwsh7",
  "powershell51",
  "custom",
]);

export interface BackendStateLoad {
  selection: BackendSelection;
  warning?: string;
  /** Persisted foreground-wait override, set with `/bash-bg`; unset means default. */
  thresholdMs?: number;
}

export interface BackendStateStore {
  readonly statePath: string;
  read(): BackendStateLoad;
  write(selection: BackendSelection): void;
  /** Persist the `/bash-bg` override; `undefined` restores the built-in default. */
  writeThreshold(thresholdMs: number | undefined): void;
}

interface StoredState {
  version: number;
  backend: BackendId;
  shellPath?: string;
  thresholdMs?: number;
  updatedAt: string;
}

function defaultSelection(): BackendSelection {
  return { backend: "auto" };
}

/**
 * A threshold is a convenience knob, not a security boundary: a hand-edited
 * out-of-range value is ignored (the default applies) instead of invalidating
 * the whole state file and resetting the backend selection with it.
 */
function validThreshold(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  if (rounded < MIN_THRESHOLD_MS || rounded > MAX_THRESHOLD_MS) return undefined;
  return rounded;
}

function absolutePath(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value);
}

function usableShellFile(value: string): boolean {
  if (!existsSync(value)) return false;
  const name = basename(value.replaceAll("\\", "/")).toLowerCase();
  if (
    !["bash", "bash.exe", "pwsh", "pwsh.exe", "powershell", "powershell.exe"].includes(name)
  ) {
    return false;
  }
  try {
    if (!statSync(value).isFile()) return false;
    // Match the discovery rules: a POSIX shell must be executable, not just
    // present.
    if (process.platform !== "win32") accessSync(value, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function invalid(
  message: string,
  thresholdMs?: number,
): BackendStateLoad {
  return {
    selection: defaultSelection(),
    warning: `${message}; using auto backend`,
    ...(thresholdMs !== undefined ? { thresholdMs } : {}),
  };
}

interface ParsedState {
  selection: BackendSelection;
  thresholdMs?: number;
}

function parseStoredState(raw: unknown): ParsedState | string {
  if (!raw || typeof raw !== "object") return "state must be a JSON object";
  const value = raw as Partial<StoredState>;
  if (value.version !== STATE_VERSION) {
    return `unsupported state version: ${String(value.version)}`;
  }
  if (typeof value.backend !== "string" || !VALID_BACKENDS.has(value.backend)) {
    return `unknown backend: ${String(value.backend)}`;
  }
  if (value.shellPath !== undefined && typeof value.shellPath !== "string") {
    return "shellPath must be a string";
  }
  if (value.shellPath && isForbiddenShellPath(value.shellPath)) {
    return `cmd.exe is not an allowed shell backend: ${value.shellPath}`;
  }
  if (value.backend === "custom") {
    if (!value.shellPath) return "custom backend requires shellPath";
    if (!absolutePath(value.shellPath)) return "custom shellPath must be absolute";
    if (!usableShellFile(value.shellPath)) {
      return `custom shellPath is not a Bash or PowerShell executable: ${value.shellPath}`;
    }
  }
  const thresholdMs = validThreshold(value.thresholdMs);
  return {
    selection: {
      backend: value.backend,
      ...(value.backend === "custom" && value.shellPath
        ? { shellPath: value.shellPath }
        : {}),
    },
    ...(thresholdMs !== undefined ? { thresholdMs } : {}),
  };
}

export function defaultBackendStatePath(): string {
  return join(getAgentDir(), DEFAULT_STATE_NAME);
}

export function createBackendStateStore(options?: {
  statePath?: string;
}): BackendStateStore {
  const statePath = options?.statePath ?? defaultBackendStatePath();

  function read(): BackendStateLoad {
    if (!existsSync(statePath)) return { selection: defaultSelection() };
    let rawText: string;
    try {
      rawText = readFileSync(statePath, "utf8");
    } catch (error) {
      return invalid(
        `unable to read backend state: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      return invalid(
        `invalid backend state JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const selection = parseStoredState(parsed);
    if (typeof selection === "string") {
      return invalid(
        `invalid backend state: ${selection}`,
        validThreshold((parsed as Partial<StoredState>).thresholdMs),
      );
    }
    if (
      selection.selection.backend === "custom" &&
      selection.selection.shellPath
    ) {
      try {
        createCustomCandidate(selection.selection.shellPath);
      } catch (error) {
        return invalid(
          `invalid backend state: ${
            error instanceof Error ? error.message : String(error)
          }`,
          selection.thresholdMs,
        );
      }
    }
    return {
      selection: selection.selection,
      ...(selection.thresholdMs !== undefined
        ? { thresholdMs: selection.thresholdMs }
        : {}),
    };
  }

  /** Read the stored file leniently: used to preserve fields a write does not touch. */
  function readStoredObject(): Partial<StoredState> {
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf8"));
      return parsed && typeof parsed === "object"
        ? (parsed as Partial<StoredState>)
        : {};
    } catch {
      return {};
    }
  }

  function persist(stored: StoredState): void {
    mkdirSync(dirname(statePath), { recursive: true });
    const temporaryPath = join(
      dirname(statePath),
      `.${basename(statePath)}.${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
      renameSync(temporaryPath, statePath);
    } finally {
      try {
        if (existsSync(temporaryPath)) {
          unlinkSync(temporaryPath);
        }
      } catch {
        // The primary write error is more useful than cleanup errors.
      }
    }
  }

  function write(selection: BackendSelection): void {
    const validation = parseStoredState({
      version: STATE_VERSION,
      backend: selection.backend,
      shellPath: selection.shellPath,
    });
    if (typeof validation === "string") {
      throw new Error(`Cannot save backend selection: ${validation}`);
    }
    if (
      validation.selection.backend === "custom" &&
      validation.selection.shellPath
    ) {
      try {
        createCustomCandidate(validation.selection.shellPath);
      } catch (error) {
        throw new Error(
          `Cannot save backend selection: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    // Keep a `/bash-bg` override across backend changes: the two settings are
    // independent and live in the same file.
    const thresholdMs = validThreshold(readStoredObject().thresholdMs);
    persist({
      version: STATE_VERSION,
      backend: validation.selection.backend,
      ...(validation.selection.backend === "custom" &&
      validation.selection.shellPath
        ? { shellPath: validation.selection.shellPath }
        : {}),
      ...(thresholdMs !== undefined ? { thresholdMs } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  function writeThreshold(thresholdMs: number | undefined): void {
    const current = readStoredObject();
    const parsed = parseStoredState({
      version: STATE_VERSION,
      backend: current.backend ?? "auto",
      shellPath: current.shellPath,
    });
    // A broken backend field must not block saving the threshold: fall back to
    // auto, which is what `read()` reports for the same file anyway.
    const selection =
      typeof parsed === "string" ? defaultSelection() : parsed.selection;
    const threshold = validThreshold(thresholdMs);
    persist({
      version: STATE_VERSION,
      backend: selection.backend,
      ...(selection.backend === "custom" && selection.shellPath
        ? { shellPath: selection.shellPath }
        : {}),
      ...(threshold !== undefined ? { thresholdMs: threshold } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  return { statePath, read, write, writeThreshold };
}
