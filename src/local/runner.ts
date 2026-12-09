/** Local command engine: runs a playbook recipe's command lines and yields their results. */
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";
import { performance } from "node:perf_hooks";
import { InMemoryResultCache, type CommandData, type CommandLine, type Result, type ResultCache } from "./models.js";
import { shlexSplit } from "./shlex.js";
import { parseResultRef, RESULT_REF_PATTERN, replaceResults, replaceTestcase } from "./utils.js";

export type OnChunk = (chunk: Uint8Array) => void;

export class TimedOut extends Error {}
export class Stopped extends Error {}

/** asyncio.Event equivalent. */
export class Flag {
  private set_ = false;
  private waiters: (() => void)[] = [];

  get isSet(): boolean {
    return this.set_;
  }

  set(): void {
    if (this.set_) return;
    this.set_ = true;
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  wait(): Promise<void> {
    return this.set_ ? Promise.resolve() : new Promise((resolve) => this.waiters.push(resolve));
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(chunks));
}

function spawned(child: ChildProcess): Promise<Error | null> {
  return new Promise((resolve) => {
    child.once("spawn", () => resolve(null));
    child.once("error", (e) => resolve(e));
  });
}

export async function runCommand(
  stop: Flag,
  commandTimeout: Flag,
  command: string,
  shell: boolean | null = null,
  timeout: Flag = new Flag(),
  cwd?: string,
  onStdout?: OnChunk,
  onStderr?: OnChunk,
): Promise<Result> {
  const osError = (message: string): Result => ({
    stdout: null,
    stderr: null,
    return_code: null,
    time: null,
    os_error: message,
  });

  let child: ChildProcess;
  try {
    if (!shell) {
      const argv = shlexSplit(command);
      if (argv.length === 0) return osError("list index out of range");
      child = spawn(argv[0], argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } else {
      // New session, so the whole process group can be killed.
      child = spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    }
  } catch (e) {
    return osError(e instanceof Error ? e.message : String(e));
  }

  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  child.stdout!.on("data", (chunk: Buffer) => {
    stdoutChunks.push(chunk);
    onStdout?.(chunk);
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk);
    onStderr?.(chunk);
  });
  const closed = new Promise<number>((resolve) => {
    child.once("close", (code, signal) => {
      resolve(code ?? (signal ? -(constants.signals[signal] ?? 0) : -1));
    });
  });

  const spawnError = await spawned(child);
  if (spawnError) return osError(spawnError.message);

  const start = performance.now();
  const exited = closed.then(() => true);
  const finishedFirst = await Promise.race([
    exited,
    timeout.wait().then(() => false),
    commandTimeout.wait().then(() => false),
    stop.wait().then(() => false),
  ]);
  if (!finishedFirst) {
    try {
      if (shell && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  const returnCode = await closed;
  return {
    stdout: concat(stdoutChunks),
    stderr: concat(stderrChunks),
    return_code: returnCode,
    time: (performance.now() - start) / 1000,
    os_error: null,
  };
}

function* groupByPath(lines: Iterable<CommandLine>): Generator<[string, CommandLine[]]> {
  let current: [string, CommandLine[]] | null = null;
  for (const line of lines) {
    if (current && current[0] === line.path) current[1].push(line);
    else {
      if (current) yield current;
      current = [line.path, [line]];
    }
  }
  if (current) yield current;
}

type Group = [path: string, data: CommandData, lines: CommandLine[]];

/** Paths (`a:b` form) of the results the commands of a group read. */
function references(lines: CommandLine[]): Set<string> {
  const refs = new Set<string>();
  for (const line of lines) {
    for (const ref of line.original.match(RESULT_REF_PATTERN) ?? []) refs.add(parseResultRef(ref)[0].replace(/\./g, ":"));
  }
  return refs;
}

/**
 * Split the groups into batches that run at the same time. Consecutive groups with
 * `setParallel` (their own or inherited, e.g. from the playbook root) share a batch. A group
 * without it, an `install` group, or one that reads the output of a group already in the batch
 * runs in a batch of its own (or starts the next). Same rule as the satori-v2 CLI.
 */
export function* batches(groups: Iterable<Group>): Generator<Group[]> {
  let batch: Group[] = [];
  let paths = new Set<string>();
  for (const group of groups) {
    const [path, data, lines] = group;
    const joinable = Boolean(data.settings?.setParallel) && !path.split(":").includes("install");
    if (batch.length && (!joinable || [...references(lines)].some((ref) => paths.has(ref)))) {
      yield batch;
      batch = [];
      paths = new Set();
    }
    batch.push(group);
    paths.add(path);
    if (!joinable) {
      yield batch;
      batch = [];
      paths = new Set();
    }
  }
  if (batch.length) yield batch;
}

export interface ProcessOptions {
  timeout?: number | null;
  cache?: ResultCache;
  stop?: Flag;
  cwd?: string;
  onStdout?: OnChunk;
  onStderr?: OnChunk;
}

/**
 * Run command lines grouped by path, honoring setCommandTimeout/setParallel/setShell, and yield
 * each (command line, result). setParallel runs the lines of a group at the same time, and
 * consecutive groups that have it at the same time as each other (see `batches`); a batch's
 * results are yielded in playbook order once it finishes. Throws TimedOut once the global
 * `timeout` (seconds) elapses.
 */
export async function* processCommands(
  commandLines: Iterable<CommandLine>,
  commandsData: Record<string, CommandData>,
  options: ProcessOptions = {},
): AsyncGenerator<[CommandLine, Result]> {
  const stop = options.stop ?? new Flag();
  const cache = options.cache ?? new InMemoryResultCache();
  // Per call: the module is reused by the long-lived MCP process.
  const timeoutFlag = new Flag();
  const timer =
    options.timeout !== null && options.timeout !== undefined
      ? setTimeout(() => timeoutFlag.set(), options.timeout * 1000)
      : null;

  const checkEvents = () => {
    if (stop.isSet) throw new Stopped();
    if (timeoutFlag.isSet) throw new TimedOut();
  };
  const buildCommand = (cl: CommandLine) => replaceResults(replaceTestcase(cl.original, cl.testcase ?? {}), cache);

  async function* runGroup(data: CommandData, clgroup: CommandLine[]): AsyncGenerator<[CommandLine, Result]> {
    const innerTimeout = data.settings?.setCommandTimeout;
    const parallel = data.settings?.setParallel;
    const shell = data.settings?.setShell ?? null;
    const steps = parallel ? [clgroup] : clgroup.map((cl) => [cl]);

    for (const step of steps) {
      const commandTimeout = new Flag();
      // Built per step: a sequential command sees the results of the ones before it.
      const tasks = step.map(
        (cl) =>
          [
            cl,
            runCommand(
              stop,
              commandTimeout,
              buildCommand(cl),
              shell,
              timeoutFlag,
              options.cwd,
              options.onStdout,
              options.onStderr,
            ),
          ] as const,
      );
      const innerTimer =
        innerTimeout !== null && innerTimeout !== undefined
          ? setTimeout(() => commandTimeout.set(), Number(innerTimeout) * 1000)
          : null;
      try {
        await Promise.all(tasks.map(([, task]) => task));
      } finally {
        if (innerTimer) clearTimeout(innerTimer);
      }

      for (const [commandLine, task] of tasks) {
        const result = await task;
        if (data.cache ?? true) cache.store(commandLine.path, result);
        yield [commandLine, result];
      }
      checkEvents();
    }
  }

  async function collect(data: CommandData, clgroup: CommandLine[]): Promise<[CommandLine, Result][]> {
    const items: [CommandLine, Result][] = [];
    for await (const item of runGroup(data, clgroup)) items.push(item);
    return items;
  }

  function* groups(): Generator<Group> {
    for (const [path, clgroup] of groupByPath(commandLines)) {
      const data = commandsData[path];
      if (!data) throw new Error(`No settings for command path ${path}`);
      yield [path, data, clgroup];
    }
  }

  try {
    for (const batch of batches(groups())) {
      checkEvents();

      if (batch.length === 1) {
        const [, data, clgroup] = batch[0];
        yield* runGroup(data, clgroup);
        continue;
      }

      // allSettled: every group has stopped before a failure propagates.
      const settled = await Promise.allSettled(batch.map(([, data, clgroup]) => collect(data, clgroup)));
      for (const outcome of settled) if (outcome.status === "rejected") throw outcome.reason;
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") yield* outcome.value;
      }
      checkEvents();
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}
