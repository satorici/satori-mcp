import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { makeBundle } from "../src/bundle.js";
import { CHANGED_INPUTS, changedScope, isGlobalFile, scopeParameters, shellQuote } from "../src/changed.js";
import { requireGit } from "../src/git.js";
import { shlexSplit } from "../src/local/shlex.js";

const GIT = requireGit();
let repo: string;

const git = (...args: string[]) => execFileSync(GIT, ["-C", repo, ...args], { stdio: "pipe" });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "satori-changed-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.test");
  git("config", "user.name", "t");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "src/b.ts"), "export const b = 1;\n");
  writeFileSync(join(repo, "package.json"), "{}\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
});

describe("changedScope", () => {
  it("is a full run without changes", async () => {
    const scope = await changedScope(GIT, repo);
    expect(scope).toMatchObject({ mode: "full", reason: "no changes since HEAD" });
    expect(scopeParameters(scope)).toEqual({});
  });

  it("lists modified, staged and untracked files but not deleted ones", async () => {
    writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "src/new.ts"), "export const n = 1;\n");
    writeFileSync(join(repo, "src/c d.ts"), "export const c = 1;\n");
    git("add", "src/new.ts");
    unlinkSync(join(repo, "src/b.ts"));

    const scope = await changedScope(GIT, repo);

    expect(scope.mode).toBe("changed");
    expect([...scope.files].sort()).toEqual(["src/a.ts", "src/c d.ts", "src/new.ts"]);
    const params = scopeParameters(scope);
    expect(params.CHANGED_SINCE).toEqual(["HEAD"]);
    expect(params.CHANGED_FILES).toHaveLength(1);
    expect(shlexSplit(params.CHANGED_FILES[0]).sort()).toEqual([...scope.files].sort());
  });

  it("compares against a ref", async () => {
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
    git("commit", "-qam", "change");

    expect((await changedScope(GIT, repo)).mode).toBe("full");
    expect(await changedScope(GIT, repo, "main")).toMatchObject({ mode: "changed", files: ["src/a.ts"] });
  });

  it("runs everything when a global file changed", async () => {
    writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "package.json"), '{"x": 1}\n');
    expect(await changedScope(GIT, repo)).toMatchObject({ mode: "full", reason: "package.json changed" });
  });

  it("gives paths relative to a subdirectory", async () => {
    writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
    writeFileSync(join(repo, "README.md"), "x\n");
    expect((await changedScope(GIT, join(repo, "src"))).files).toEqual(["a.ts"]);
  });

  it("fails on an unknown ref or outside a checkout", async () => {
    await expect(changedScope(GIT, repo, "nope")).rejects.toThrow("unknown git ref");
    await expect(changedScope(GIT, mkdtempSync(join(tmpdir(), "plain-")))).rejects.toThrow("git checkout");
  });
});

describe("helpers", () => {
  it("quotes like shlex.quote and protects a leading dash", () => {
    expect(shellQuote("src/a.ts")).toBe("src/a.ts");
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("it's")).toBe(`'it'"'"'s'`);
    expect(scopeParameters({ mode: "changed", since: "HEAD", files: ["-x.ts"], reason: null }).CHANGED_FILES).toEqual([
      "./-x.ts",
    ]);
  });

  it("matches global files by name", () => {
    expect(isGlobalFile("pkg/tsconfig.build.json")).toBe(true);
    expect(isGlobalFile("requirements-dev.txt")).toBe(true);
    expect(isGlobalFile(".satori-llm.yml")).toBe(true);
    expect(isGlobalFile("src/package.ts")).toBe(false);
  });

  it("drops only the root definitions of the changed inputs from a bundle", () => {
    const text = "CHANGED_FILES: [['.']]\nOTHER: [['keep']]\nlint:\n  run:\n  - eslint ${{CHANGED_FILES}}\n";
    writeFileSync(join(repo, ".satori.yml"), text);

    const root = (bundle: Uint8Array) => new TextDecoder().decode(unzipSync(bundle)[".satori.yml"]);
    const dropped = parse(root(makeBundle(join(repo, ".satori.yml"), CHANGED_INPUTS)));
    expect(dropped).not.toHaveProperty("CHANGED_FILES");
    expect(dropped.OTHER).toEqual([["keep"]]);
    expect(dropped.lint.run).toEqual(["eslint ${{CHANGED_FILES}}"]);
    expect(root(makeBundle(join(repo, ".satori.yml")))).toBe(text);
  });
});
