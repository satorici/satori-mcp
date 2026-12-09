/**
 * Changed-only local runs: which files changed in a git checkout, as playbook parameters.
 *
 * A playbook opts in by reading `${{CHANGED_FILES}}` (the changed files, shell-quoted and
 * space-separated) and `${{CHANGED_SINCE}}` (the git ref they were compared against), with
 * defaults defined in the playbook that mean "everything" (e.g. `CHANGED_FILES: [["."]]` and
 * `CHANGED_SINCE: [[""]]`) so the same file keeps working on full runs and in CI.
 * Same contract as `satori_cli/utils/changed.py` in the CLI.
 */
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { SatoriError } from "./errors.js";
import { gitDeps } from "./git.js";

export const CHANGED_FILES = "CHANGED_FILES";
export const CHANGED_SINCE = "CHANGED_SINCE";
export const CHANGED_INPUTS = [CHANGED_FILES, CHANGED_SINCE] as const;

/**
 * A change to any of these can affect every check (dependencies, tool configuration or the
 * playbook itself), so it runs the whole playbook instead of a narrowed one.
 */
export const GLOBAL_FILES = [
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
  "requirements*.txt",
  "setup.py",
  "setup.cfg",
  "go.mod",
  "go.sum",
  "Cargo.toml",
  "Cargo.lock",
  "Gemfile",
  "Gemfile.lock",
  "tsconfig*.json",
  "vitest.config.*",
  "vite.config.*",
  "jest.config.*",
  "conftest.py",
  "pytest.ini",
  "tox.ini",
  "ruff.toml",
  ".ruff.toml",
  ".satori*.yml",
  ".satori*.yaml",
];

const GLOBAL_RES = GLOBAL_FILES.map(
  (pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`),
);

export interface ChangedScope {
  mode: "changed" | "full";
  since: string;
  files: string[];
  reason: string | null;
}

export function isGlobalFile(path: string): boolean {
  const name = basename(path);
  return GLOBAL_RES.some((re) => re.test(name));
}

/** POSIX shell quoting, like Python's `shlex.quote`. */
export function shellQuote(value: string): string {
  if (value === "") return "''";
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Parameters for a narrowed run; empty for a full one (the playbook defaults apply). */
export function scopeParameters(scope: ChangedScope): Record<string, string[]> {
  if (scope.mode !== "changed") return {};
  // A leading "-" would be read as an option by the tool receiving the list.
  const files = scope.files.map((f) => shellQuote(f.startsWith("-") ? `./${f}` : f));
  return { [CHANGED_FILES]: [files.join(" ")], [CHANGED_SINCE]: [scope.since] };
}

/**
 * Files under `workdir` changed since `since` (committed after it, staged, unstaged and
 * untracked; deleted files excluded), or a full scope with the reason when narrowing would
 * be unsafe or pointless.
 */
export async function changedScope(git: string, workdir: string, since = "HEAD"): Promise<ChangedScope> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const run = (...args: string[]) => gitDeps.output([git, "-C", workdir, ...args], env);

  if ((await run("rev-parse", "--is-inside-work-tree")) === null) {
    throw new SatoriError(`changed needs a git checkout: ${workdir} is not one.`);
  }
  if ((await run("rev-parse", "--verify", "--quiet", `${since}^{commit}`)) === null) {
    throw new SatoriError(`changed: unknown git ref ${JSON.stringify(since)}.`);
  }
  const diff = await run("diff", "-z", "--name-only", "--relative", "--diff-filter=ACMR", since, "--");
  const untracked = await run("ls-files", "-z", "--others", "--exclude-standard");
  if (diff === null || untracked === null) throw new SatoriError("git failed listing the changed files.");

  const files = [...new Set((diff + untracked).split("\0"))].filter((name) => {
    if (!name) return false;
    const path = join(workdir, name);
    return existsSync(path) && statSync(path).isFile();
  });

  if (!files.length) return { mode: "full", since, files, reason: `no changes since ${since}` };
  const global = files.find(isGlobalFile);
  if (global) return { mode: "full", since, files, reason: `${global} changed` };
  return { mode: "changed", since, files, reason: null };
}
