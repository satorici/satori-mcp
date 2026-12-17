import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { client, playbooksClient } from "../src/api.js";
import { BundleCache } from "../src/bundle.js";
import { config } from "../src/config.js";
import { HttpStatusError } from "../src/errors.js";
import * as shaping from "../src/shaping.js";
import * as tools from "../src/tools.js";
import { pid } from "./ids.js";

type Handler = (url: string, arg?: any) => any;

type Method = "get" | "post" | "patch" | "put" | "delete" | "getText" | "postForm" | "request";

function mockClient(method: Method, handler: (url: string, arg?: any, arg2?: any) => any) {
  return vi
    .spyOn(client, method)
    .mockImplementation((async (url: string, arg?: any, arg2?: any) => handler(url, arg, arg2)) as any);
}

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "satori-mcp-test-"));
  vi.spyOn(tools.deps, "sleep").mockResolvedValue(undefined);
  vi.spyOn(tools.deps, "originRepository").mockResolvedValue(null);
  vi.spyOn(BundleCache, "getBundleId").mockReturnValue(undefined);
  vi.spyOn(BundleCache, "setBundleId").mockReturnValue(undefined);
  for (const method of ["get", "post", "patch", "put", "delete", "getText", "postForm", "request"] as const) {
    vi.spyOn(client, method).mockRejectedValue(new Error(`unexpected client.${method}`));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("run_playbook", () => {
  it("requires exactly one source", async () => {
    expect((await tools.runPlaybook()).error).toContain("exactly one");
    expect((await tools.runPlaybook({ playbook_path: "a.yml", playbook_yaml: "x" })).error).toContain("exactly one");
  });

  it("rejects a non-yml path", async () => {
    const f = join(tmp, "x.sh");
    writeFileSync(f, "echo");
    expect((await tools.runPlaybook({ playbook_path: f })).error).toContain("must be an existing .yml");
  });

  it("bundles inline YAML, waits and summarizes", async () => {
    const posts: string[] = [];
    mockClient("postForm", (url) => {
      posts.push(url);
      return "b1";
    });
    const post = mockClient("post", (url) => {
      posts.push(url);
      return { id: pid(7), status: "QUEUED" };
    });
    mockClient("get", (url) => {
      if (url === "/executions") return { items: [{ id: pid(99) }] };
      if (url === `/jobs/${pid(7)}`) return { status: "FINISHED" };
      return { id: pid(99), status: "FINISHED", report: { total_fails: 0, detail: [] } };
    });

    const result = await tools.runPlaybook({ playbook_yaml: "test:\n  assertStdoutContains: x\n" });
    expect(posts).toEqual(["/bundles", "/jobs/runs"]);
    expect((post.mock.calls[0][1] as any).playbook_source).toBe("bundle://b1");
    expect(result.execution_id).toBe(pid(99));
    expect(result.execution.total_fails).toBe(0);
    expect(result).not.toHaveProperty("error");
  });

  it("accepts a catalog URI without bundling", async () => {
    const posts: [string, string][] = [];
    mockClient("post", (url, body) => {
      posts.push([url, body.playbook_source]);
      return { id: pid(1), status: "QUEUED" };
    });
    mockClient("get", () => ({ items: [] }));
    await tools.runPlaybook({ playbook_uri: "satori://code/x.yml", wait: false });
    expect(posts).toEqual([["/jobs/runs", "satori://code/x.yml"]]);
    expect((await tools.runPlaybook({ playbook_uri: "https://evil/x" })).error).toContain("satori://");
  });

  it("sends secrets without echoing them", async () => {
    const post = mockClient("post", () => ({ id: pid(1), status: "QUEUED" }));
    mockClient("get", () => ({ items: [] }));
    const result = await tools.runPlaybook({ playbook_uri: "satori://a.yml", secrets: { TOKEN: "s3cr3t" } });
    expect((post.mock.calls[0][1] as any).secrets).toEqual({ TOKEN: "s3cr3t" });
    expect(JSON.stringify(result)).not.toContain("s3cr3t");

    await tools.runPlaybook({ playbook_uri: "satori://a.yml", wait: false });
    expect((post.mock.calls[1][1] as any).secrets).toEqual({});
  });

  it("sends the API defaults when no option is given", async () => {
    const post = mockClient("post", () => ({ id: pid(1), status: "QUEUED" }));
    mockClient("get", () => ({ items: [] }));
    const result = await tools.runPlaybook({ playbook_uri: "satori://a.yml", wait: false });
    expect(post.mock.calls[0][1]).toEqual({
      playbook_source: "satori://a.yml",
      parameters: {},
      secrets: {},
      regions: [],
      count: 1,
      save_report: true,
      save_output: true,
      repository: null,
      visibility: "PRIVATE",
      tags: {},
      execution_timeout: null,
      expire: null,
      notify: null,
    });
    expect(result).not.toHaveProperty("execution_ids");
  });

  it("sends the run options the CLI has", async () => {
    const post = mockClient("post", () => ({ id: pid(1), status: "QUEUED" }));
    mockClient("get", () => ({ items: [] }));
    const notify = [{ to: "slack://W:C", result: "fail" as const, severity: ["high"], watch: ["finish"] }];
    await tools.runPlaybook({
      playbook_uri: "satori://a.yml",
      cpu: 2048,
      memory: 4096,
      image: "python:3.13",
      environment_variables: { DEBUG: "1" },
      tags: { team: "red" },
      timeout: 900,
      expire: "2 days",
      notify,
      visibility: "unlisted",
      delete_report: true,
      delete_output: true,
      wait: false,
    });
    expect(post.mock.calls[0][1]).toMatchObject({
      container_settings: { cpu: 2048, memory: 4096, image: "python:3.13", environment_variables: { DEBUG: "1" } },
      tags: { team: "red" },
      execution_timeout: 900,
      expire: "2 days",
      notify,
      visibility: "UNLISTED",
      save_report: false,
      save_output: false,
    });
  });

  it("rejects an unknown visibility before calling the API", async () => {
    const result = await tools.runPlaybook({ playbook_uri: "satori://a.yml", visibility: "CONTRIBUTORS" });
    expect(result.error).toContain("visibility must be");
  });

  it("adds the lines of parameter_files to parameters", async () => {
    const targets = join(tmp, "targets.txt");
    writeFileSync(targets, "a.example\r\n\nb.example\n");
    const post = mockClient("post", () => ({ id: pid(1), status: "QUEUED" }));
    mockClient("get", () => ({ items: [] }));
    await tools.runPlaybook({
      playbook_uri: "satori://a.yml",
      parameters: { HOST: ["z.example"], PORT: ["443"] },
      parameter_files: { HOST: targets },
      wait: false,
    });
    expect((post.mock.calls[0][1] as any).parameters).toEqual({
      HOST: ["z.example", "a.example", "b.example"],
      PORT: ["443"],
    });

    const missing = await tools.runPlaybook({
      playbook_uri: "satori://a.yml",
      parameter_files: { HOST: join(tmp, "nope.txt") },
    });
    expect(missing.error).toContain("parameter_files.HOST: file not found");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("takes the timeout from the playbook's settings unless one is given", async () => {
    mockClient("postForm", () => "b1");
    const post = mockClient("post", () => ({ id: pid(1), status: "QUEUED" }));
    mockClient("get", () => ({ items: [] }));
    const playbook_yaml = "settings:\n  timeout: 300\ntest:\n  run: [echo x]\n";
    await tools.runPlaybook({ playbook_yaml, wait: false });
    await tools.runPlaybook({ playbook_yaml, timeout: 60, wait: false });
    expect(post.mock.calls.map(([, body]) => (body as any).execution_timeout)).toEqual([300, 60]);
  });

  it("lists every execution of a run with count above 1", async () => {
    const post = mockClient("post", () => ({ id: pid(1), status: "QUEUED" }));
    const get = mockClient("get", () => ({ items: [{ id: pid(10) }, { id: pid(11) }, { id: pid(12) }] }));
    const result = await tools.runPlaybook({ playbook_uri: "satori://a.yml", count: 3, wait: false });
    expect((post.mock.calls[0][1] as any).count).toBe(3);
    expect(get.mock.calls[0][1]).toMatchObject({ job_id: pid(1), quantity: 3 });
    expect(result.execution_id).toBe(pid(10));
    expect(result.execution_ids).toEqual([pid(10), pid(11), pid(12)]);
  });
});

it("turns HTTP errors into error objects", async () => {
  mockClient("get", () => {
    throw new HttpStatusError(403, "plan", "http://x");
  });
  const result = await tools.getExecution({ execution_id: pid(1) });
  expect(result.status).toBe(403);
  expect(result.hint).toContain("PRO");
});

it("says to log in again when the API no longer takes the token", async () => {
  mockClient("get", () => {
    throw new HttpStatusError(401, '{"detail":"Unauthorized"}', "http://x");
  });
  const result = await tools.getExecution({ execution_id: pid(1) });
  expect(result.status).toBe(401);
  expect(result.hint).toContain("npx -y github:satorici/satori-mcp login");
});

it.each(["Tokens can't be used here, log in instead", "The token lacks the jobs:write scope"])(
  "points to login when the token is refused: %s",
  async (detail) => {
    mockClient("get", () => {
      throw new HttpStatusError(403, JSON.stringify({ detail }), "http://x");
    });
    const result = await tools.getExecution({ execution_id: pid(1) });
    expect(result.hint).toBe(tools.TOKEN_403_HINT);
  },
);

it("hints AI Settings when AI analysis returns 409", async () => {
  mockClient("request", () => {
    throw new HttpStatusError(409, "No provider selected", "http://x");
  });
  const result = await tools.analyzeFinding({ finding_id: pid(1), wait: false });
  expect(result.status).toBe(409);
  expect(result.hint).toBe(tools.AI_ANALYSIS_409_HINT);
});

describe("get_execution_output", () => {
  it("returns only an index without test", async () => {
    vi.spyOn(tools.deps, "loadExecutionOutputs").mockResolvedValue([{ path: "cmd.0", output: { stdout: "a\nb" } }]);
    const result = await tools.getExecutionOutput({ execution_id: pid(1) });
    expect(result.tests).toEqual([{ path: "cmd.0", stdout_lines: 2 }]);
    expect(result).not.toHaveProperty("text");
  });

  it("tails a test's stream", async () => {
    vi.spyOn(tools.deps, "loadExecutionOutputs").mockImplementation(async () => [
      { path: "cmd.0", output: { stdout: Array.from({ length: 50 }, (_, i) => String(i)).join("\n") } },
    ]);
    const result = await tools.getExecutionOutput({ execution_id: pid(1), test: "cmd.0", tail_lines: 5 });
    expect(result.text.split("\n")).toEqual(["45", "46", "47", "48", "49"]);
    expect(result.next_offset_from_end).toBe(5);
    const stderr = await tools.getExecutionOutput({ execution_id: pid(1), test: "cmd.0.stderr" });
    expect(stderr.text).toBe("");
    expect(stderr.stream).toBe("stderr");
  });

  it("reports unknown tests and streams", async () => {
    vi.spyOn(tools.deps, "loadExecutionOutputs").mockResolvedValue([{ path: "cmd.0", output: {} }]);
    expect((await tools.getExecutionOutput({ execution_id: pid(1), test: "nope" })).error).toBe("No test matches 'nope'.");
    expect((await tools.getExecutionOutput({ execution_id: pid(1), stream: "x" })).error).toBe(
      "stream must be one of ('stdout', 'stderr', 'os_error')",
    );
  });
});

describe("list_executions", () => {
  it("maps params and caps quantity", async () => {
    const seen: any = {};
    mockClient("get", (_url, params) => {
      Object.assign(seen, params);
      return {
        items: [{ id: pid(5), status: "FINISHED", job_id: pid(2), job: { type: "RUN" }, report: { total_fails: 1 } }],
        total: 60,
      };
    });
    const result = await tools.listExecutions({
      job_id: pid(2),
      status: ["FINISHED"],
      from_: "2026-01-01",
      to: "2026-02-01",
      visibility: "public",
      severity: 0,
      playbook: "satori://a.yml",
      tags: ["env:prod"],
      id_gt: pid(10),
      id_lt: pid(99),
      global_: true,
      quantity: 500,
    });
    expect(seen).toMatchObject({
      quantity: 25,
      from: "2026-01-01",
      job_id: pid(2),
      order: "DESC",
      visibility: "PUBLIC",
      severity: 0,
      playbook: "satori://a.yml",
      tags: ["env:prod"],
      id_gt: pid(10),
      id_lt: pid(99),
      global: true,
    });
    expect(result.next_page).toBe(2);
    expect(result.items[0].total_fails).toBe(1);
    expect(result.items[0].job_type).toBe("RUN");
  });

  it("validates input", async () => {
    expect((await tools.listExecutions({ report_status: "MAYBE" })).error).toBe(
      "report_status must be one of ('PASS', 'FAIL')",
    );
    expect((await tools.listExecutions({ job_type: "X" })).error).toContain("job_type");
    expect((await tools.listExecutions({ visibility: "SECRET" })).error).toContain("visibility");
    expect((await tools.listExecutions({ order: "up" })).error).toContain("order");
    expect((await tools.listExecutions({ severity: 9 })).error).toContain("severity");
    expect((await tools.listExecutions({ from_: "2026-02-01", to: "2026-01-01" })).error).toContain("earlier");
  });
});

it("stop_execution only patches RUNNING", async () => {
  const patches: unknown[] = [];
  let status = "FINISHED";
  mockClient("get", () => ({ status }));
  mockClient("patch", (url, body) => {
    patches.push([url, body]);
    return {};
  });
  expect((await tools.stopExecution({ execution_id: pid(3) })).stopped).toBe(false);
  expect(patches).toEqual([]);
  status = "RUNNING";
  expect((await tools.stopExecution({ execution_id: pid(3) })).stopped).toBe(true);
  expect(patches).toEqual([[`/executions/${pid(3)}`, { status: "CANCELED" }]]);
});

it("update_execution_visibility validates and patches", async () => {
  expect((await tools.updateExecutionVisibility({ execution_id: pid(1), visibility: "secret" })).error).toContain(
    "visibility must be",
  );
  const request = mockClient("request", (method, path, options) => {
    expect(method).toBe("PATCH");
    expect(path).toBe(`/executions/${pid(7)}`);
    expect(options?.json).toEqual({ visibility: "UNLISTED" });
    return new Response(null);
  });
  expect(await tools.updateExecutionVisibility({ execution_id: pid(7), visibility: "unlisted" })).toEqual({
    execution_id: pid(7),
    visibility: "UNLISTED",
  });
  expect(request).toHaveBeenCalled();
});

it("update_execution_visibility takes CONTRIBUTORS, which jobs do not", async () => {
  const request = mockClient("request", () => new Response(null));
  expect(await tools.updateExecutionVisibility({ execution_id: pid(7), visibility: "contributors" })).toEqual({
    execution_id: pid(7),
    visibility: "CONTRIBUTORS",
  });
  expect(request).toHaveBeenCalledWith("PATCH", `/executions/${pid(7)}`, { json: { visibility: "CONTRIBUTORS" } });
  expect(tools.VISIBILITIES).not.toContain("CONTRIBUTORS");
});

describe("delete_execution / delete_executions / delete_job", () => {
  it("delete_execution soft-fails while RUNNING", async () => {
    mockClient("get", () => ({ status: "RUNNING" }));
    const del = mockClient("delete", () => undefined);
    expect(await tools.deleteExecution({ execution_id: pid(3) })).toMatchObject({ deleted: false, status: "RUNNING" });
    expect(del).not.toHaveBeenCalled();

    mockClient("get", () => ({ status: "FINISHED" }));
    expect(await tools.deleteExecution({ execution_id: pid(3) })).toEqual({ execution_id: pid(3), deleted: true });
    expect(del).toHaveBeenCalledWith(`/executions/${pid(3)}`);
  });

  it("delete_executions caps and posts bulk delete", async () => {
    expect((await tools.deleteExecutions({ execution_ids: Array(101).fill(pid(1)) })).error).toContain("max");
    const request = mockClient("request", () => new Response(null, { status: 201 }));
    expect(await tools.deleteExecutions({ execution_ids: [pid(1), pid(2)] })).toMatchObject({ deleted: 2 });
    expect(request).toHaveBeenCalledWith("POST", "/executions/delete", { json: [pid(1), pid(2)] });
  });

  it("delete_job requires CANCELED or FINISHED", async () => {
    mockClient("get", () => ({ id: pid(4), type: "SCAN", status: "RUNNING" }));
    const del = mockClient("delete", () => undefined);
    expect(await tools.deleteJob({ job_id: pid(4) })).toMatchObject({ deleted: false, status: "RUNNING" });
    expect(del).not.toHaveBeenCalled();

    mockClient("get", () => ({ id: pid(4), type: "SCAN", status: "FINISHED" }));
    expect(await tools.deleteJob({ job_id: pid(4) })).toEqual({ job_id: pid(4), type: "SCAN", deleted: true });
    expect(del).toHaveBeenCalledWith(`/jobs/${pid(4)}`);
  });
});

it("get_execution_playbook truncates", async () => {
  mockClient("getText", () => "x".repeat(shaping.MAX_PLAYBOOK_CHARS + 10));
  const result = await tools.getExecutionPlaybook({ execution_id: pid(4) });
  expect(result.truncated).toBe(true);
  expect(result.yaml).toContain("truncated");
  mockClient("getText", () => "a: 1");
  expect(await tools.getExecutionPlaybook({ execution_id: pid(4) })).toEqual({
    execution_id: pid(4),
    yaml: "a: 1",
    truncated: false,
  });
});

describe("update_finding_status", () => {
  it("rejects invalid status without calling the API", async () => {
    expect((await tools.updateFindingStatus({ finding_id: pid(1), status: "DONE" })).error).toContain("status must be");
  });

  it("sends only the status, then the comment", async () => {
    const calls: unknown[] = [];
    mockClient("patch", (url, body) => {
      calls.push(["patch", url, body]);
      return { status: "TP" };
    });
    mockClient("post", (url, body) => {
      calls.push(["post", url, body]);
      return { id: 5 };
    });
    const result = await tools.updateFindingStatus({ finding_id: pid(3), status: "tp", comment: "confirmed" });
    expect(calls).toEqual([
      ["patch", `/findings/${pid(3)}`, { status: "TP" }],
      ["post", `/findings/${pid(3)}/comments`, { body: "confirmed" }],
    ]);
    expect(result).toEqual({ id: pid(3), status: "TP", comment_id: 5 });
  });

  it("keeps the status when the comment fails", async () => {
    mockClient("patch", () => ({ status: "FP" }));
    mockClient("post", () => {
      throw new HttpStatusError(500, "nope", "http://x");
    });
    const result = await tools.updateFindingStatus({ finding_id: pid(3), status: "FP", comment: "x" });
    expect(result.status).toBe("FP");
    expect(result.comment_error).toBe("nope");
  });
});

it("get_finding includes a capped timeline", async () => {
  mockClient("get", (url) =>
    url.endsWith("/timeline") ? Array(100).fill({ kind: "event", type: "T", payload: {} }) : { id: pid(1), title: "t" },
  );
  const result = await tools.getFinding({ finding_id: pid(1) });
  expect(result.timeline).toHaveLength(20);
  expect(result.timeline_truncated).toBe(true);
  expect(await tools.getFinding({ finding_id: pid(1), include_timeline: false })).not.toHaveProperty("timeline");
});

describe("update_finding", () => {
  it("rejects empty and invalid fields without calling the API", async () => {
    expect((await tools.updateFinding({ finding_id: pid(1) })).error).toContain("at least one");
    expect((await tools.updateFinding({ finding_id: pid(1), status: "DONE" })).error).toContain("status must be");
    expect((await tools.updateFinding({ finding_id: pid(1), severity: 9 })).error).toContain("severity");
    expect((await tools.updateFinding({ finding_id: pid(1), exploitability: "maybe" })).error).toContain(
      "exploitability must be",
    );
    expect((await tools.updateFinding({ finding_id: pid(1), exploitability: "EXPLOITABLE" })).error).toContain(
      "exploitability_reason is required",
    );
    expect(
      (await tools.updateFinding({ finding_id: pid(1), exploitability: "exploitable", exploitability_reason: "  " }))
        .error,
    ).toContain("exploitability_reason is required");
    expect((await tools.updateFinding({ finding_id: pid(1), exploitability_reason: "why" })).error).toContain(
      "requires exploitability",
    );
  });

  it("patches exploitability with a trimmed reason", async () => {
    const seen: unknown[] = [];
    mockClient("patch", (url, body) => {
      seen.push([url, body]);
      return { id: pid(3), title: "t", ...body };
    });

    const updated = await tools.updateFinding({
      finding_id: pid(3),
      exploitability: "not_exploitable",
      exploitability_reason: "  Input is sanitized upstream ",
    });
    expect(seen).toEqual([
      [
        `/findings/${pid(3)}`,
        { exploitability: "NOT_EXPLOITABLE", exploitability_reason: "Input is sanitized upstream" },
      ],
    ]);
    expect(updated).toMatchObject({
      exploitability: "NOT_EXPLOITABLE",
      exploitability_reason: "Input is sanitized upstream",
    });

    seen.length = 0;
    await tools.updateFinding({ finding_id: pid(3), exploitability: "unknown" });
    expect(seen).toEqual([[`/findings/${pid(3)}`, { exploitability: "UNKNOWN", exploitability_reason: null }]]);
  });

  it("patches only provided fields and clears with null", async () => {
    const seen: unknown[] = [];
    mockClient("patch", (url, body) => {
      seen.push([url, body]);
      return {
        id: pid(3),
        title: "t",
        status: body.status ?? "OPEN",
        severity: body.severity === undefined ? 2 : body.severity,
        assignee_id: body.assignee_id === undefined ? 7 : body.assignee_id,
        execution_id: pid(9),
      };
    });

    const updated = await tools.updateFinding({ finding_id: pid(3), severity: 1, assignee_id: 42 });
    expect(seen).toEqual([[`/findings/${pid(3)}`, { severity: 1, assignee_id: 42 }]]);
    expect(updated).toMatchObject({ id: pid(3), severity: 1, assignee_id: 42 });

    seen.length = 0;
    await tools.updateFinding({ finding_id: pid(3), severity: null, assignee_id: null, status: "tp" });
    expect(seen).toEqual([[`/findings/${pid(3)}`, { status: "TP", severity: null, assignee_id: null }]]);
  });
});

describe("list_finding_events", () => {
  it("requires a valid order and pages events", async () => {
    expect((await tools.listFindingEvents({ execution_id: pid(1), order: "up" })).error).toContain("order");

    const get = mockClient("get", () => ({
      total: 2,
      items: [
        { kind: "event", id: 1, finding_id: pid(3), type: "CREATED", payload: {}, created_at: "a" },
        {
          kind: "event",
          id: 2,
          finding_id: pid(3),
          type: "STATUS_CHANGED",
          payload: { from: "OPEN", to: "TP" },
          created_at: "b",
          display_name: "Ada",
        },
      ],
    }));
    const result = await tools.listFindingEvents({ execution_id: pid(9), quantity: 10, page: 1, order: "asc" });
    expect(get).toHaveBeenCalledWith("/findings/events", {
      execution_id: pid(9),
      quantity: 10,
      page: 1,
      order: "ASC",
    });
    expect(result.items).toEqual([
      { kind: "event", id: 1, finding_id: pid(3), type: "CREATED", payload: {}, created_at: "a" },
      {
        kind: "event",
        id: 2,
        finding_id: pid(3),
        type: "STATUS_CHANGED",
        payload: { from: "OPEN", to: "TP" },
        created_at: "b",
        display_name: "Ada",
      },
    ]);
    expect(result.total).toBe(2);
  });
});

describe("edit_finding_comment", () => {
  it("rejects empty body and patches otherwise", async () => {
    expect((await tools.editFindingComment({ finding_id: pid(1), comment_id: 2, body: "  " })).error).toContain(
      "non-empty",
    );

    const patch = mockClient("patch", () => ({ id: 2, edited_at: "2026-01-01T00:00:00Z" }));
    expect(await tools.editFindingComment({ finding_id: pid(1), comment_id: 2, body: "fixed" })).toEqual({
      finding_id: pid(1),
      comment_id: 2,
      edited_at: "2026-01-01T00:00:00Z",
    });
    expect(patch).toHaveBeenCalledWith(`/findings/${pid(1)}/comments/2`, { body: "fixed" });
  });
});

it("delete_finding_comment soft-deletes", async () => {
  const del = mockClient("delete", () => undefined);
  expect(await tools.deleteFindingComment({ finding_id: pid(1), comment_id: 2 })).toEqual({
    finding_id: pid(1),
    comment_id: 2,
    deleted: true,
  });
  expect(del).toHaveBeenCalledWith(`/findings/${pid(1)}/comments/2`);
});

it("delete_security_advisory returns warning when present", async () => {
  const request = mockClient(
    "request",
    () => new Response(JSON.stringify({ warning: "github failed" }), { status: 200 }),
  );
  const result = await tools.deleteSecurityAdvisory({ finding_id: pid(9) });
  expect(request).toHaveBeenCalledWith("DELETE", "/external_issues/security_advisory", {
    json: { finding_id: pid(9) },
  });
  expect(result).toMatchObject({ finding_id: pid(9), deleted: true, warning: "github failed" });
});

describe("AI analysis", () => {
  const pending = {
    id: 10,
    finding_id: pid(3),
    model: "m",
    status: "PENDING",
    summary: null,
    risk: null,
    false_positive_likelihood: null,
    suggested_status: null,
    root_cause: null,
    fix_steps: [],
    data: { provider: "openai" },
  };
  const completed = {
    ...pending,
    status: "COMPLETED",
    summary: "looks real",
    risk: "HIGH",
    suggested_status: "TP",
    fix_steps: ["patch it"],
    data: { provider: "openai", usage: { tokens: 9 }, cost: 0.01 },
  };

  it("get_finding_ai_analysis shapes the latest row", async () => {
    mockClient("get", (url) => {
      expect(url).toBe(`/findings/${pid(3)}/ai-analysis`);
      return completed;
    });
    const result = await tools.getFindingAiAnalysis({ finding_id: pid(3) });
    expect(result).toMatchObject({ id: 10, status: "COMPLETED", suggested_status: "TP" });
    expect(result.hint).toContain("advisory");
  });

  it("get_finding_ai_analysis hints analyze_finding on 404", async () => {
    mockClient("get", () => {
      throw new HttpStatusError(404, "no analysis", "http://x");
    });
    const result = await tools.getFindingAiAnalysis({ finding_id: pid(3) });
    expect(result).toMatchObject({ status: 404, hint: expect.stringContaining("analyze_finding") });
  });

  it("analyze_finding posts, polls until COMPLETED when wait is true", async () => {
    let gets = 0;
    const request = mockClient("request", (method, path, options) => {
      expect(method).toBe("POST");
      expect(path).toBe(`/findings/${pid(3)}/ai-analysis`);
      expect(options?.params).toEqual({ force: true });
      return { json: async () => pending };
    });
    mockClient("get", () => {
      gets += 1;
      return gets === 1 ? pending : completed;
    });
    vi.spyOn(tools.deps, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValue(10_000);

    const result = await tools.analyzeFinding({ finding_id: pid(3), force: true, wait: true });
    expect(request).toHaveBeenCalled();
    expect(gets).toBeGreaterThanOrEqual(1);
    expect(result).toMatchObject({ status: "COMPLETED", suggested_status: "TP" });
    expect(tools.deps.sleep).toHaveBeenCalled();
  });

  it("analyze_finding returns PENDING with hint when wait times out", async () => {
    mockClient("request", () => ({ json: async () => pending }));
    mockClient("get", () => pending);
    vi.spyOn(tools.deps, "now").mockReturnValue(0);

    const result = await tools.analyzeFinding({ finding_id: pid(3), wait: true, wait_seconds: 0 });
    expect(result.status).toBe("PENDING");
    expect(result.hint).toContain("Still PENDING");
  });

  const fixPath = `/findings/${pid(3)}/fix`;
  const pendingFix = { id: 4, finding_id: pid(3), status: "PENDING", source: "AI", diff: null };
  const completedFix = { ...pendingFix, status: "COMPLETED", diff: "-a\n+b", path: "src/app.js" };

  it("get_finding_fix shapes the latest fix and hints generate_finding_fix on 404", async () => {
    mockClient("get", (url) => {
      expect(url).toBe(fixPath);
      return completedFix;
    });
    expect(await tools.getFindingFix({ finding_id: pid(3) })).toMatchObject({
      status: "COMPLETED",
      diff: "-a\n+b",
      path: "src/app.js",
    });

    mockClient("get", () => {
      throw new HttpStatusError(404, "no fix", "http://x");
    });
    expect(await tools.getFindingFix({ finding_id: pid(3) })).toMatchObject({
      status: 404,
      hint: expect.stringContaining("generate_finding_fix"),
    });
  });

  it("generate_finding_fix posts with force and polls the fix until it is written", async () => {
    mockClient("request", (method, path, options) => {
      expect([method, path]).toEqual(["POST", fixPath]);
      expect(options?.params).toEqual({ force: true });
      return { json: async () => pendingFix };
    });
    const get = mockClient("get", (url) => {
      expect(url).toBe(fixPath);
      return completedFix;
    });
    vi.spyOn(tools.deps, "now").mockReturnValue(0);

    const result = await tools.generateFindingFix({ finding_id: pid(3), force: true });
    expect(result).toMatchObject({ status: "COMPLETED", diff: "-a\n+b" });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("generate_finding_fix returns a tool's fix at once and the API's refusal as an error", async () => {
    mockClient("request", (_method, _path, options) => {
      expect(options?.params).toBeUndefined();
      return { json: async () => ({ ...completedFix, source: "TOOL" }) };
    });
    expect(await tools.generateFindingFix({ finding_id: pid(3) })).toMatchObject({ source: "TOOL", status: "COMPLETED" });

    mockClient("request", () => {
      throw new HttpStatusError(409, "Confirm the finding as a true positive first", "http://x");
    });
    expect(await tools.generateFindingFix({ finding_id: pid(3) })).toMatchObject({
      status: 409,
      error: expect.stringContaining("Confirm the finding"),
    });
  });

  it("generate_finding_fix leaves a PENDING fix to get_finding_fix when it does not wait", async () => {
    mockClient("request", () => ({ json: async () => pendingFix }));
    const result = await tools.generateFindingFix({ finding_id: pid(3), wait: false });
    expect(result).toMatchObject({ status: "PENDING", hint: expect.stringContaining("get_finding_fix") });
  });

  it("open_finding_fix_pull_request posts and returns the pull request", async () => {
    mockClient("post", (url) => {
      expect(url).toBe(`${fixPath}/pull-request`);
      return { ...completedFix, pr_url: "https://github.com/acme/api/pull/9", pr_number: 9 };
    });
    expect(await tools.openFindingFixPullRequest({ finding_id: pid(3) })).toMatchObject({
      pr_url: "https://github.com/acme/api/pull/9",
      pr_number: 9,
    });
  });

  it("analyze_execution posts body, validates finding_ids, returns skipped/omitted", async () => {
    expect((await tools.analyzeExecution({ execution_id: pid(1), finding_ids: [] })).error).toContain("non-empty");
    expect(
      (await tools.analyzeExecution({ execution_id: pid(1), finding_ids: Array.from({ length: 21 }, (_, i) => pid(i)) })).error,
    ).toContain("At most 20");

    const post = mockClient("post", (url, body) => {
      expect(url).toBe("/findings/ai-analysis");
      expect(body).toEqual({ execution_id: pid(5), force: false, finding_ids: [pid(1), pid(2)] });
      return { items: [completed], skipped: [pid(9)], omitted: [pid(8)] };
    });
    const result = await tools.analyzeExecution({
      execution_id: pid(5),
      finding_ids: [pid(1), pid(2)],
      wait: false,
    });
    expect(post).toHaveBeenCalled();
    expect(result.skipped).toEqual([pid(9)]);
    expect(result.omitted).toEqual([pid(8)]);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].status).toBe("COMPLETED");
    expect(result.hint).toContain("advisory");
  });

  it("analyze_execution waits until queued items complete", async () => {
    mockClient("post", () => ({ items: [pending], skipped: [], omitted: [] }));
    let gets = 0;
    mockClient("get", (url, params) => {
      expect(url).toBe("/findings/ai-analyses");
      expect(params).toMatchObject({ execution_id: pid(5) });
      gets += 1;
      return { total: 1, items: [gets === 1 ? pending : { ...completed, id: 10 }] };
    });
    vi.spyOn(tools.deps, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValue(10_000);

    const result = await tools.analyzeExecution({ execution_id: pid(5), wait: true });
    expect(result.items[0].status).toBe("COMPLETED");
    expect(tools.deps.sleep).toHaveBeenCalled();
  });
});

it("get_finding_timeline shapes history", async () => {
  mockClient("get", (url) => {
    expect(url).toBe(`/findings/${pid(7)}/timeline`);
    return [
      { kind: "comment", body: "hi", created_at: "t1", display_name: "a" },
      { kind: "event", type: "STATUS", payload: { to: "TP" } },
    ];
  });
  const result = await tools.getFindingTimeline({ finding_id: pid(7) });
  expect(result.timeline_total).toBe(2);
  expect(result.timeline_truncated).toBe(false);
  expect(result.timeline[0]).toMatchObject({ kind: "comment", body: "hi", by: "a" });
  expect(result.timeline[1].type).toBe("STATUS");
});

describe("add_finding_comment", () => {
  it("posts the body", async () => {
    const seen: any = {};
    mockClient("post", (url, body) => {
      Object.assign(seen, { url, body });
      return { id: 42 };
    });
    expect(await tools.addFindingComment({ finding_id: pid(3), body: "looks real" })).toEqual({
      finding_id: pid(3),
      comment_id: 42,
    });
    expect(seen).toEqual({ url: `/findings/${pid(3)}/comments`, body: { body: "looks real" } });
  });

  it("rejects empty and overlong comments", async () => {
    expect((await tools.addFindingComment({ finding_id: pid(1), body: "   " })).error).toContain("non-empty");
    expect((await tools.addFindingComment({ finding_id: pid(1), body: "" })).error).toContain("non-empty");
    const long = "x".repeat(shaping.MAX_COMMENT_CHARS + 1);
    expect((await tools.addFindingComment({ finding_id: pid(1), body: long })).error).toContain("exceeds");
  });
});

it("list_jobs caps quantity and validates type", async () => {
  const seen: any = {};
  mockClient("get", (_url, params) => {
    Object.assign(seen, params);
    return { total: 100, items: [{ id: pid(1), type: "RUN" }] };
  });
  const result = await tools.listJobs({ type: "RUN", visibility: "public", quantity: 500 });
  expect(seen).toMatchObject({ quantity: 25, type: "RUN", visibility: "PUBLIC" });
  expect(result.next_page).toBe(2);
  expect((await tools.listJobs({ type: "LOCAL" })).error).toContain("type must be");
  expect((await tools.listJobs({ visibility: "SECRET" })).error).toContain("visibility");
});

it("get_job combines the job and its recent executions", async () => {
  mockClient("get", (url) =>
    url === "/executions" ? { items: [{ id: pid(9), status: "FINISHED" }] } : { id: pid(4), type: "SCAN", status: "FINISHED" },
  );
  const result = await tools.getJob({ job_id: pid(4) });
  expect(result.type).toBe("SCAN");
  expect(result.executions[0].id).toBe(pid(9));
});

describe("scan_repository", () => {
  it("validates and caps", async () => {
    expect((await tools.scanRepository({ repository: "nope", playbook_uri: "satori://a.yml" })).error).toContain(
      "owner/repo",
    );
    expect(
      (await tools.scanRepository({ repository: "o/r", playbook_uri: "satori://a.yml", playbook_yaml: "cmd: []" }))
        .error,
    ).toContain("at most one");

    const seen: any = {};
    mockClient("post", (url, body) => {
      Object.assign(seen, { url, body });
      return { id: pid(3), status: "QUEUED", playbook_source: "satori://a.yml" };
    });
    const result = await tools.scanRepository({ repository: "o/r", playbook_uri: "satori://a.yml", quantity: 99 });
    expect(seen.url).toBe("/jobs/scans");
    expect(seen.body.repository_data).toEqual({ repository: "o/r" });
    expect(seen.body.criteria).toEqual({ quantity: 10 });
    expect(seen.body.playbook_source).toBe("satori://a.yml");
    expect(result.job_id).toBe(pid(3));
  });

  it("omits the source without a playbook", async () => {
    const seen: any = {};
    mockClient("post", (url, body) => {
      Object.assign(seen, { url, body });
      return { id: pid(4), status: "QUEUED", playbook_source: "bundle://from-repo" };
    });
    const result = await tools.scanRepository({ repository: "o/r" });
    expect(seen.body).not.toHaveProperty("playbook_source");
    expect(result.job_id).toBe(pid(4));
    expect(result.playbook_source).toBe("bundle://from-repo");
  });

  it("forces quantity 1 for owner wildcards", async () => {
    const seen: any = {};
    mockClient("post", (_url, body) => {
      Object.assign(seen, body);
      return { id: pid(5), status: "QUEUED" };
    });
    await tools.scanRepository({ repository: "octo/*", quantity: 7 });
    expect(seen.criteria).toEqual({ quantity: 1 });
  });

  it("sends secrets", async () => {
    const seen: any = {};
    mockClient("post", (_url, body) => {
      Object.assign(seen, body);
      return { id: pid(6), status: "QUEUED" };
    });
    await tools.scanRepository({ repository: "o/r", secrets: { TOKEN: "x" } });
    expect(seen.secrets).toEqual({ TOKEN: "x" });
  });

  it("sends container settings and visibility only when given", async () => {
    const post = mockClient("post", () => ({ id: pid(6), status: "QUEUED" }));
    await tools.scanRepository({ repository: "o/r" });
    expect(post.mock.calls[0][1]).toEqual({
      parameters: {},
      secrets: {},
      regions: [],
      repository_data: { repository: "o/r" },
      criteria: { quantity: 1 },
      visibility: "PRIVATE",
    });

    await tools.scanRepository({
      repository: "o/r",
      cpu: 2048,
      memory: 4096,
      image: "python:3.13",
      environment_variables: { DEBUG: "1" },
      visibility: "unlisted",
    });
    expect(post.mock.calls[1][1]).toMatchObject({
      container_settings: { cpu: 2048, memory: 4096, image: "python:3.13", environment_variables: { DEBUG: "1" } },
      visibility: "UNLISTED",
    });
  });

  it("rejects an unknown visibility before calling the API", async () => {
    const result = await tools.scanRepository({ repository: "o/r", visibility: "CONTRIBUTORS" });
    expect(result.error).toContain("visibility must be");
  });
});

describe("scan lifecycle", () => {
  it("stop_scan patches CANCELED and soft-fails when terminal", async () => {
    const patches: unknown[] = [];
    let status = "FINISHED";
    mockClient("get", () => ({ id: pid(8), type: "SCAN", status }));
    mockClient("patch", (url, body) => {
      patches.push([url, body]);
      return {};
    });
    expect(await tools.stopScan({ scan_id: pid(8) })).toMatchObject({ stopped: false, status: "FINISHED" });
    expect(patches).toEqual([]);

    status = "RUNNING";
    expect(await tools.stopScan({ scan_id: pid(8) })).toMatchObject({ stopped: true, scan_id: pid(8) });
    expect(patches).toEqual([[`/jobs/scans/${pid(8)}`, { status: "CANCELED" }]]);
  });

  it("stop_run cancels active runs, soft-fails when terminal, rejects other job types", async () => {
    const patches: unknown[] = [];
    let job: Record<string, unknown> = { id: pid(8), type: "RUN", status: "FINISHED" };
    mockClient("get", () => job);
    mockClient("request", (method, path, options) => {
      patches.push([method, path, options?.json]);
      return new Response(null);
    });
    expect(await tools.stopRun({ run_id: pid(8) })).toMatchObject({ stopped: false, status: "FINISHED" });
    job = { id: pid(8), type: "SCAN", status: "RUNNING" };
    expect((await tools.stopRun({ run_id: pid(8) })).error).toContain("not RUN");
    expect(patches).toEqual([]);

    job = { id: pid(8), type: "RUN", status: "WAITING_FILES" };
    expect(await tools.stopRun({ run_id: pid(8) })).toMatchObject({ stopped: true, run_id: pid(8) });
    expect(patches).toEqual([["PATCH", `/jobs/runs/${pid(8)}`, { status: "CANCELED" }]]);
  });

  it("stop_all_runs cancels only active runs and reports failures", async () => {
    mockClient("get", (url, params) => {
      expect(url).toBe("/jobs");
      expect(params).toMatchObject({ type: "RUN", quantity: tools.STOP_ALL_RUNS_WINDOW });
      return {
        items: [
          { id: pid(1), status: "RUNNING" },
          { id: pid(2), status: "FINISHED" },
          { id: pid(3), status: "QUEUED" },
          { id: pid(4), status: "CANCELED" },
        ],
      };
    });
    mockClient("request", (_method, path) => {
      if (path === `/jobs/runs/${pid(3)}`) throw new HttpStatusError(404, "Not Found", path);
      return new Response(null);
    });
    expect(await tools.stopAllRuns()).toEqual({
      checked: 4,
      stopped: [pid(1)],
      failed: [{ run_id: pid(3), error: "Not Found", status: 404 }],
    });
  });

  it("pause_scan and resume_scan enforce status transitions", async () => {
    const patches: unknown[] = [];
    let status = "PAUSED";
    mockClient("get", () => ({ id: pid(9), type: "SCAN", status }));
    mockClient("patch", (url, body) => {
      patches.push([url, body]);
      return {};
    });

    expect(await tools.pauseScan({ scan_id: pid(9) })).toMatchObject({ paused: false, status: "PAUSED" });
    expect(patches).toEqual([]);

    status = "RUNNING";
    expect(await tools.pauseScan({ scan_id: pid(9) })).toMatchObject({ paused: true });
    expect(patches).toEqual([[`/jobs/scans/${pid(9)}`, { status: "PAUSED" }]]);

    patches.length = 0;
    status = "RUNNING";
    expect(await tools.resumeScan({ scan_id: pid(9) })).toMatchObject({ resumed: false, status: "RUNNING" });
    expect(patches).toEqual([]);

    status = "PAUSED";
    expect(await tools.resumeScan({ scan_id: pid(9) })).toMatchObject({ resumed: true });
    expect(patches).toEqual([[`/jobs/scans/${pid(9)}`, { status: "RUNNING" }]]);
  });

  it("rejects non-SCAN jobs", async () => {
    mockClient("get", () => ({ id: pid(1), type: "RUN", status: "RUNNING" }));
    expect((await tools.stopScan({ scan_id: pid(1) })).error).toContain("not SCAN");
    expect((await tools.pauseScan({ scan_id: pid(1) })).error).toContain("not SCAN");
    expect((await tools.cleanScan({ scan_id: pid(1) })).error).toContain("not SCAN");
  });

  it("clean_scan pages executions and posts delete", async () => {
    mockClient("get", (url, params) => {
      if (url.startsWith("/jobs/")) return { id: pid(10), type: "SCAN", status: "FINISHED" };
      if (url === "/executions") {
        if (params?.page === 1) {
          return { total: 150, items: Array.from({ length: 100 }, (_, i) => ({ id: pid(i + 1) })) };
        }
        return { total: 150, items: Array.from({ length: 50 }, (_, i) => ({ id: pid(i + 101) })) };
      }
      throw new Error(`unexpected get ${url}`);
    });
    const requests: unknown[] = [];
    mockClient("request", (method, url, options) => {
      requests.push([method, url, options?.json]);
      return new Response(null, { status: 201 });
    });

    const result = await tools.cleanScan({ scan_id: pid(10) });
    expect(result).toMatchObject({ scan_id: pid(10), deleted: 150 });
    expect(requests).toEqual([
      ["POST", "/executions/delete", Array.from({ length: 150 }, (_, i) => pid(i + 1))],
    ]);
  });

  it("clean_scan skips the delete call when there are no executions", async () => {
    mockClient("get", (url) =>
      url.startsWith("/jobs/")
        ? { id: 11, type: "SCAN", status: "CANCELED" }
        : { total: 0, items: [] },
    );
    const request = mockClient("request", () => {
      throw new Error("should not delete");
    });
    expect(await tools.cleanScan({ scan_id: pid(11) })).toEqual(
      expect.objectContaining({ scan_id: pid(11), deleted: 0 }),
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("pause_monitor, resume_monitor and stop_monitor enforce status transitions", async () => {
    const patches: unknown[] = [];
    let status = "PAUSED";
    mockClient("get", () => ({ id: pid(13), type: "MONITOR", status }));
    mockClient("patch", (url, body) => {
      patches.push([url, body]);
      return {};
    });

    expect(await tools.pauseMonitor({ monitor_id: pid(13) })).toMatchObject({ paused: false, status: "PAUSED" });
    expect(patches).toEqual([]);

    status = "RUNNING";
    expect(await tools.pauseMonitor({ monitor_id: pid(13) })).toMatchObject({ paused: true });
    expect(await tools.resumeMonitor({ monitor_id: pid(13) })).toMatchObject({ resumed: false, status: "RUNNING" });
    expect(patches).toEqual([[`/jobs/monitors/${pid(13)}`, { status: "PAUSED" }]]);

    patches.length = 0;
    status = "PAUSED";
    expect(await tools.resumeMonitor({ monitor_id: pid(13) })).toMatchObject({ resumed: true });
    expect(await tools.stopMonitor({ monitor_id: pid(13) })).toMatchObject({ stopped: true });
    expect(patches).toEqual([
      [`/jobs/monitors/${pid(13)}`, { status: "RUNNING" }],
      [`/jobs/monitors/${pid(13)}`, { status: "CANCELED" }],
    ]);

    patches.length = 0;
    status = "CANCELED";
    expect(await tools.stopMonitor({ monitor_id: pid(13) })).toMatchObject({ stopped: false, status: "CANCELED" });
    expect(patches).toEqual([]);
  });

  it("monitor tools reject non-MONITOR jobs", async () => {
    mockClient("get", () => ({ id: pid(1), type: "SCAN", status: "RUNNING" }));
    expect((await tools.pauseMonitor({ monitor_id: pid(1) })).error).toContain("not MONITOR");
    expect((await tools.resumeMonitor({ monitor_id: pid(1) })).error).toContain("not MONITOR");
    expect((await tools.stopMonitor({ monitor_id: pid(1) })).error).toContain("not MONITOR");
  });

  it("clean_monitor rejects non-MONITOR and deletes reports", async () => {
    mockClient("get", () => ({ id: pid(12), type: "SCAN", status: "FINISHED" }));
    expect((await tools.cleanMonitor({ monitor_id: pid(12) })).error).toContain("not MONITOR");

    mockClient("get", (url) => {
      if (url.startsWith("/jobs/")) return { id: pid(12), type: "MONITOR", status: "RUNNING" };
      return { total: 2, items: [{ id: pid(1) }, { id: pid(2) }] };
    });
    const request = mockClient("request", () => new Response(null, { status: 201 }));
    expect(await tools.cleanMonitor({ monitor_id: pid(12) })).toMatchObject({ monitor_id: pid(12), deleted: 2 });
    expect(request).toHaveBeenCalledWith("POST", "/executions/delete", { json: [pid(1), pid(2)] });
  });
});

describe("create_monitor", () => {
  it("derives the schedule like the CLI", () => {
    expect(tools.monitorExpression({ monitor: "rate(5 minutes)", rate: "1 day", cron: "0 3 * * *" })).toBe(
      "rate(5 minutes)",
    );
    expect(tools.monitorExpression({ rate: "1 day", cron: "0 3 * * *" })).toBe("rate(1 day)");
    expect(tools.monitorExpression({ cron: "0 3 * * *" })).toBe("cron(0 3 * * *)");
    expect(tools.monitorExpression({})).toBeNull();
  });

  function mockMonitorApi() {
    mockClient("postForm", () => "m1");
    return mockClient("post", (url, body) => {
      expect(url).toBe("/jobs/monitors");
      return { id: pid(30), type: "MONITOR", status: "RUNNING", expression: body.expression, visibility: body.visibility };
    });
  }

  it("posts a monitor with the playbook's cron", async () => {
    const post = mockMonitorApi();
    const result = await tools.createMonitor({
      playbook_yaml: "settings:\n  cron: 0 3 * * *\ntest:\n  run: [echo monitor-cron]\n",
      parameters: { HOST: ["a.com"] },
    });
    expect(result).toMatchObject({ id: pid(30), type: "MONITOR", expression: "cron(0 3 * * *)", visibility: "PRIVATE" });
    expect(post.mock.calls[0][1]).toMatchObject({
      expression: "cron(0 3 * * *)",
      parameters: { HOST: ["a.com"] },
      visibility: "PRIVATE",
      with_files: false,
    });
    expect((post.mock.calls[0][1] as any).playbook_source).toMatch(/^bundle:\/\//);
  });

  it("an explicit expression wins over the playbook's settings", async () => {
    const post = mockMonitorApi();
    await tools.createMonitor({
      playbook_yaml: "settings:\n  rate: 1 day\ntest:\n  run: [echo monitor-explicit]\n",
      expression: "rate(1 hour)",
      visibility: "unlisted",
    });
    expect(post.mock.calls[0][1]).toMatchObject({ expression: "rate(1 hour)", visibility: "UNLISTED" });
  });

  it("refuses without a schedule or with a bad visibility, before any request", async () => {
    expect((await tools.createMonitor({ playbook_uri: "satori://code/python/x.yml" })).error).toContain(
      "No schedule",
    );
    expect(
      (await tools.createMonitor({ playbook_uri: "satori://code/python/x.yml", expression: "rate(1 day)", visibility: "x" }))
        .error,
    ).toContain("visibility must be");
  });

  it("sends container settings, tags and timeout only when given", async () => {
    mockClient("postForm", () => "b9");
    const post = mockClient("post", () => ({ id: pid(7), status: "RUNNING" }));
    const playbook_yaml = "settings:\n  rate: 1 day\n  timeout: 300\ntest:\n  run: [echo x]\n";

    await tools.createMonitor({ playbook_uri: "satori://a.yml", expression: "rate(1 day)" });
    expect(post.mock.calls[0][1]).toEqual({
      playbook_source: "satori://a.yml",
      expression: "rate(1 day)",
      parameters: {},
      secrets: {},
      regions: [],
      visibility: "PRIVATE",
      with_files: false,
      tags: {},
      execution_timeout: null,
    });

    await tools.createMonitor({ playbook_yaml });
    expect((post.mock.calls[1][1] as any).execution_timeout).toBe(300);

    await tools.createMonitor({
      playbook_yaml,
      cpu: 2048,
      memory: 4096,
      image: "python:3.13",
      environment_variables: { DEBUG: "1" },
      tags: { team: "red" },
      timeout: 60,
    });
    expect(post.mock.calls[2][1]).toMatchObject({
      container_settings: { cpu: 2048, memory: 4096, image: "python:3.13", environment_variables: { DEBUG: "1" } },
      tags: { team: "red" },
      execution_timeout: 60,
    });
  });

  it("run_playbook points a scheduled playbook at create_monitor", async () => {
    mockClient("postForm", () => "b9");
    mockClient("post", () => ({ id: pid(7), status: "QUEUED" }));
    mockClient("get", () => ({ items: [{ id: pid(99) }] }));
    const result = await tools.runPlaybook({
      playbook_yaml: "settings:\n  rate: 1 day\ntest:\n  run: [echo run-once]\n",
      wait: false,
    });
    expect(result.monitor_hint).toContain("create_monitor");
  });
});

describe("saved inputs", () => {
  it("lists parameters and secret names for a scope", async () => {
    const get = mockClient("get", (url) =>
      url === "/settings/parameters"
        ? [{ name: "HOST", values: ["a.com"] }]
        : [{ name: "TOKEN", created_at: "2026-10-01T00:00:00Z" }],
    );
    const result = await tools.listSavedInputs({ repository: "o/r" });
    expect(get).toHaveBeenCalledWith("/settings/parameters", { repository: "o/r" });
    expect(get).toHaveBeenCalledWith("/settings/secrets", { repository: "o/r" });
    expect(result).toEqual({
      repository: "o/r",
      parameters: [{ name: "HOST", values: ["a.com"] }],
      secrets: [{ name: "TOKEN", created_at: "2026-10-01T00:00:00Z" }],
    });

    await tools.listSavedInputs();
    expect(get).toHaveBeenLastCalledWith("/settings/secrets", {});
  });

  it("saves and deletes parameters", async () => {
    const put = mockClient("put", (_url, body) => ({ name: "A B", values: body.values }));
    const result = await tools.saveParameter({ name: "A B", values: ["1"] });
    expect(put).toHaveBeenCalledWith("/settings/parameters/A%20B", { values: ["1"] }, {});
    expect(result).toEqual({ name: "A B", values: ["1"], repository: null });

    const del = mockClient("delete", () => undefined);
    expect(await tools.deleteParameter({ name: "HOST", repository: "o/r" })).toEqual({
      deleted: "HOST",
      repository: "o/r",
    });
    expect(del).toHaveBeenCalledWith("/settings/parameters/HOST", { repository: "o/r" });
  });

  it("saves and deletes secrets without echoing the value", async () => {
    const put = mockClient("put", () => ({ name: "TOKEN", created_at: "t" }));
    const result = await tools.saveSecret({ name: "TOKEN", value: "s3cr3t", repository: "o/r" });
    expect(put).toHaveBeenCalledWith("/settings/secrets/TOKEN", { value: "s3cr3t" }, { repository: "o/r" });
    expect(result).toEqual({ name: "TOKEN", created_at: "t", repository: "o/r" });

    const del = mockClient("delete", () => undefined);
    await tools.deleteSecret({ name: "TOKEN" });
    expect(del).toHaveBeenCalledWith("/settings/secrets/TOKEN", {});
  });

  it("turns API validation errors into error objects", async () => {
    mockClient("put", () => {
      throw new HttpStatusError(400, "Invalid name: '1X'", "http://x");
    });
    expect((await tools.saveSecret({ name: "1X", value: "v" })).status).toBe(400);
  });
});

describe("webhooks", () => {
  const saved = {
    name: "grok",
    url: "https://hooks.example.com/satori",
    headers: ["Authorization"],
    wrap: null,
    include_findings: false,
    created_at: "2026-10-01T00:00:00Z",
  };

  it("lists them", async () => {
    const get = mockClient("get", () => [saved]);
    expect(await tools.listWebhooks()).toEqual({ webhooks: [saved] });
    expect(get).toHaveBeenCalledWith("/settings/webhooks");
  });

  it("saves one and says that the signing secret is shown once", async () => {
    const put = mockClient("put", () => ({ ...saved, secret: "whsec_abc" }));
    const result = await tools.saveWebhook({
      name: "grok",
      url: saved.url,
      headers: { Authorization: "Bearer key" },
      wrap: "text",
      include_findings: true,
    });
    expect(put).toHaveBeenCalledWith("/settings/webhooks/grok", {
      url: saved.url,
      headers: { Authorization: "Bearer key" },
      wrap: "text",
      include_findings: true,
    });
    expect(result.secret).toBe("whsec_abc");
    expect(result.secret_hint).toContain("can't be read again");
    expect(JSON.stringify(result)).not.toContain("Bearer key");
  });

  it("replaces one with the defaults and has no secret to show", async () => {
    const put = mockClient("put", () => ({ ...saved, secret: null }));
    const result = await tools.saveWebhook({ name: "a/b", url: saved.url });
    expect(put).toHaveBeenCalledWith("/settings/webhooks/a%2Fb", {
      url: saved.url,
      headers: {},
      wrap: null,
      include_findings: false,
    });
    expect(result).toEqual({ ...saved, secret: null });
  });

  it("tests, rotates and deletes", async () => {
    const post = mockClient("post", (url) =>
      url.endsWith("/test") ? { delivered: false, status: 401, error: null } : { secret: "whsec_new" },
    );
    expect(await tools.testWebhook({ name: "grok" })).toEqual({
      name: "grok",
      delivered: false,
      status: 401,
      error: null,
    });
    expect(post).toHaveBeenLastCalledWith("/settings/webhooks/grok/test", {});

    const rotated = await tools.rotateWebhookSecret({ name: "grok" });
    expect(post).toHaveBeenLastCalledWith("/settings/webhooks/grok/secret", {});
    expect(rotated.secret).toBe("whsec_new");

    const del = mockClient("delete", () => undefined);
    expect(await tools.deleteWebhook({ name: "grok" })).toEqual({ deleted: "grok" });
    expect(del).toHaveBeenCalledWith("/settings/webhooks/grok");
  });

  it("turns API errors into error objects", async () => {
    mockClient("put", () => {
      throw new HttpStatusError(403, "OWNER or ADMIN role is required", "http://x");
    });
    expect((await tools.saveWebhook({ name: "grok", url: saved.url })).status).toBe(403);
  });
});

it("list_playbooks filters and pages", async () => {
  const catalog = [
    ...Array.from({ length: 10 }, (_, i) => ({
      uri: `satori://api/p${i}.yml`,
      id: `api/p${i}.yml`,
      name: `P${i}`,
      category: "api",
      description: i % 2 ? "openapi" : "other",
    })),
    { uri: "satori://code/c.yml", id: "code/c.yml", name: "C", category: "code", description: "" },
  ];
  vi.spyOn(playbooksClient, "get").mockResolvedValue({ playbooks: catalog });
  const result = await tools.listPlaybooks({ q: "OpenAPI", category: "api", quantity: 2 });
  expect(result.total).toBe(5);
  expect(result.items).toHaveLength(2);
  expect(result.next_page).toBe(2);
  expect(result.items[0]).not.toHaveProperty("content");
});

it("get_playbook clips the YAML", async () => {
  const get = vi
    .spyOn(playbooksClient, "get")
    .mockResolvedValue({ uri: "satori://a.yml", name: "A", content: "x".repeat(100_000) });
  const result = await tools.getPlaybook({ playbook_uri: "satori://a.yml" });
  expect(get).toHaveBeenCalledWith("/playbooks/a.yml");
  expect(result.truncated).toBe(true);
  expect(result.yaml.length).toBeLessThan(20_100);
});

describe("list_findings", () => {
  it("uppercases source and order", async () => {
    const seen: any = {};
    mockClient("get", (_url, params) => {
      Object.assign(seen, params);
      return { total: 0, items: [] };
    });
    await tools.listFindings({ source: "tool", order: "asc" });
    expect(seen.source).toBe("TOOL");
    expect(seen.order).toBe("ASC");
    expect((await tools.listFindings({ source: "X" })).error).toContain("source must be");
    expect((await tools.listFindings({ order: "up" })).error).toContain("order must be");
  });

  it("filters by exploitability", async () => {
    const seen: any = {};
    mockClient("get", (_url, params) => {
      Object.assign(seen, params);
      return { total: 1, items: [{ id: pid(1), title: "t", exploitability: "EXPLOITABLE" }] };
    });
    const result = await tools.listFindings({ exploitability: "exploitable" });
    expect(seen.exploitability).toBe("EXPLOITABLE");
    expect(result.items[0].exploitability).toBe("EXPLOITABLE");
    expect((await tools.listFindings({ exploitability: "yes" })).error).toContain("exploitability must be");
  });

  it("lists the findings left to report with their repository", async () => {
    const seen: any = {};
    mockClient("get", (_url, params) => {
      Object.assign(seen, params);
      return {
        total: 2,
        items: [
          { id: pid(1), title: "t", repository: "o/r", external_issues: [{ id: pid(5), external_id: null }] },
          { id: pid(2), title: "u", repository: "o/r", external_issues: [{ id: pid(6), external_id: "12" }] },
        ],
      };
    });
    const result = await tools.listFindings({ reported: false, public_repository: true });
    expect(seen.reported).toBe(false);
    expect(seen.public_repository).toBe(true);
    expect(result.items.map((item: any) => [item.repository, item.reported])).toEqual([
      ["o/r", false],
      ["o/r", true],
    ]);
  });

  it("sends no report filters unless asked", async () => {
    const seen: any = {};
    mockClient("get", (_url, params) => {
      Object.assign(seen, params);
      return { total: 0, items: [] };
    });
    await tools.listFindings({ reported: null });
    expect(seen).not.toHaveProperty("reported");
    expect(seen).not.toHaveProperty("public_repository");
  });

  it("accepts severity names", async () => {
    const seen: any = {};
    mockClient("get", (_url, params) => {
      Object.assign(seen, params);
      return { total: 0, items: [] };
    });
    await tools.listFindings({ severity: ["HIGH", "low", 5] });
    expect(seen.severity).toEqual([2, 4, 5]);
    expect((await tools.listFindings({ severity: ["NOPE"] })).error).toContain("Invalid severity");
    expect((await tools.listFindings({ severity: [9] })).error).toContain("0-5");
  });
});

it("list_advisories validates and omits long text", async () => {
  const seen: any = {};
  mockClient("get", (url, params) => {
    Object.assign(seen, { url, ...params });
    return { total: 1, items: [{ id: pid(1), kind: "ISSUE", title: "t", description: "d".repeat(9999) }] };
  });
  const result = await tools.listAdvisories({
    kind: "issue",
    execution_id: pid(5),
    finding_id: pid(9),
    quantity: 99,
  });
  expect(seen).toMatchObject({
    url: "/external_issues",
    kind: "ISSUE",
    quantity: 25,
    execution_id: pid(5),
    finding_id: pid(9),
  });
  expect(result.items[0]).not.toHaveProperty("description");
  expect((await tools.listAdvisories({ kind: "PR" })).error).toContain("kind must be");
});

it("list_advisories filters by the tracking fields and returns them", async () => {
  const seen: any = {};
  mockClient("get", (_url, params) => {
    Object.assign(seen, params);
    return {
      total: 1,
      items: [{ id: pid(1), remote_state: "triage", last_word: "OTHER", last_comment_by: "maintainer" }],
    };
  });
  const result = await tools.listAdvisories({
    reported: true,
    remote_state: "Triage",
    last_word: "other",
    order_by: "LAST_COMMENT_AT",
  });
  expect(seen).toMatchObject({
    reported: true,
    remote_state: "triage",
    last_word: "OTHER",
    order_by: "last_comment_at",
  });
  expect(result.items[0]).toMatchObject({
    remote_state: "triage",
    last_word: "OTHER",
    last_comment_by: "maintainer",
    reported_at: null,
  });
  expect((await tools.listAdvisories({ last_word: "me" })).error).toContain("last_word must be");
  expect((await tools.listAdvisories({ order_by: "title" })).error).toContain("order_by must be");
});

describe("security advisories", () => {
  const draft = {
    id: pid(42),
    kind: "SECURITY_ADVISORY",
    provider: "GITHUB",
    title: "CVE-ish",
    description: "d".repeat(100),
    severity: 2,
    finding_id: pid(7),
    execution_id: pid(3),
    external_id: null,
    external_url: null,
    visibility: "UNLISTED",
    vulnerabilities: [{ package_name: "x", vulnerable_version_range: "LATEST" }],
  };

  it("get_advisory returns clipped detail and advisory_url", async () => {
    mockClient("get", (url) => {
      expect(url).toBe(`/external_issues/${pid(42)}`);
      return { ...draft, description: "z".repeat(10_000) };
    });
    const result = await tools.getAdvisory({ advisory_id: pid(42) });
    expect(result.advisory_url).toContain(`/advisories/${pid(42)}`);
    expect(result.description.length).toBeLessThan(shaping.MAX_ADVISORY_DESCRIPTION_CHARS + 100);
    expect(result.vulnerabilities).toBeDefined();
    const full = await tools.getAdvisory({ advisory_id: pid(42), full_description: true });
    expect(full.description).toBe("z".repeat(10_000));
  });

  it("update_advisory patches only the fields passed", async () => {
    const patches: unknown[] = [];
    mockClient("request", (method, path, options) => {
      patches.push([method, path, options?.json]);
      return new Response(null);
    });
    expect((await tools.updateAdvisory({ advisory_id: pid(42) })).error).toBe(
      "Pass title, description, severity and/or cvss_vector.",
    );
    expect((await tools.updateAdvisory({ advisory_id: pid(42), severity: "severe" })).error).toContain(
      "severity must be",
    );
    expect(patches).toEqual([]);

    expect(await tools.updateAdvisory({ advisory_id: pid(42), title: "Plain title" })).toMatchObject({
      id: pid(42),
      updated: ["title"],
    });
    expect(await tools.updateAdvisory({ advisory_id: pid(42), title: "T", description: "Body" })).toMatchObject({
      updated: ["title", "description"],
    });
    expect(patches).toEqual([
      ["PATCH", `/external_issues/${pid(42)}`, { title: "Plain title" }],
      ["PATCH", `/external_issues/${pid(42)}`, { title: "T", description: "Body" }],
    ]);

    patches.length = 0;
    const vector = "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N";
    expect(await tools.updateAdvisory({ advisory_id: pid(42), severity: "high", cvss_vector: vector })).toMatchObject({
      updated: ["severity", "cvss_vector"],
    });
    expect(patches).toEqual([["PATCH", `/external_issues/${pid(42)}`, { severity: "HIGH", cvss_vector: vector }]]);
  });

  it("update_advisory explains a published advisory's 409", async () => {
    mockClient("request", (_method, path) => {
      throw new HttpStatusError(409, "A published advisory cannot be edited; edit it on GitHub instead", path);
    });
    const result = await tools.updateAdvisory({ advisory_id: pid(42), title: "T" });
    expect(result.status).toBe(409);
    expect(result.hint).toContain("edit it there");
  });

  it("create_security_advisory posts a draft", async () => {
    const post = mockClient("post", (url, body) => {
      expect(url).toBe("/external_issues/security_advisory");
      expect(body).toEqual({ finding_id: pid(7), visibility: "PRIVATE" });
      return draft;
    });
    const result = await tools.createSecurityAdvisory({ finding_id: pid(7), visibility: "private" });
    expect(post).toHaveBeenCalled();
    expect(result).toMatchObject({ id: pid(42), finding_id: pid(7) });
    expect(result.hint).toContain("publish_security_advisory");
  });

  it("an advisory takes CONTRIBUTORS on create and on update", async () => {
    const post = mockClient("post", () => draft);
    await tools.createSecurityAdvisory({ finding_id: pid(7), visibility: "contributors" });
    expect(post).toHaveBeenCalledWith("/external_issues/security_advisory", {
      finding_id: pid(7),
      visibility: "CONTRIBUTORS",
    });

    const request = mockClient("request", () => ({ ok: true }));
    expect(await tools.updateAdvisoryVisibility({ advisory_id: pid(42), visibility: "contributors" })).toEqual({
      id: pid(42),
      visibility: "CONTRIBUTORS",
    });
    expect(request).toHaveBeenCalledWith("PATCH", `/external_issues/${pid(42)}`, {
      json: { visibility: "CONTRIBUTORS" },
    });
  });

  it("create_security_advisory returns existing on 409", async () => {
    mockClient("post", () => {
      throw new HttpStatusError(409, "already exists", "http://x");
    });
    mockClient("get", (url, params) => {
      expect(url).toBe("/external_issues");
      expect(params).toEqual({ finding_id: pid(7), quantity: 1 });
      return { total: 1, items: [{ ...draft, external_id: "GHSA-x" }] };
    });
    const result = await tools.createSecurityAdvisory({ finding_id: pid(7) });
    expect(result.id).toBe(pid(42));
    expect(result.hint).toContain("already exists");
    expect(result).not.toHaveProperty("status");
  });

  it("create_security_advisory 409 without existing row returns error without AI hint", async () => {
    mockClient("post", () => {
      throw new HttpStatusError(409, "already exists", "http://x");
    });
    mockClient("get", () => ({ total: 0, items: [] }));
    const result = await tools.createSecurityAdvisory({ finding_id: pid(7) });
    expect(result).toMatchObject({ status: 409, error: expect.stringContaining("already exists") });
    expect(result.hint).toBeUndefined();
  });

  it("publish_security_advisory posts finding_id and returns external_url", async () => {
    const request = mockClient("request", (method, path, options) => {
      expect(method).toBe("POST");
      expect(path).toBe("/external_issues/security_advisory/publish");
      expect(options?.json).toEqual({ finding_id: pid(7) });
      expect(options?.timeoutMs).toBe(tools.PUBLISH_ADVISORY_TIMEOUT_MS);
      return {
        json: async () => ({
          ...draft,
          external_id: "GHSA-1",
          external_url: "https://github.com/advisories/GHSA-1",
        }),
      };
    });
    const result = await tools.publishSecurityAdvisory({ finding_id: pid(7) });
    expect(request).toHaveBeenCalled();
    expect(result.external_url).toContain("GHSA-1");
    expect(result.hint).toContain("Published");
  });

  it("publish_security_advisory 409 gets publish hint not AI hint", async () => {
    mockClient("request", () => {
      throw new HttpStatusError(409, "already published", "http://x");
    });
    const result = await tools.publishSecurityAdvisory({ finding_id: pid(7) });
    expect(result.status).toBe(409);
    expect(result.hint).toBe(tools.PUBLISH_ADVISORY_409_HINT);
  });

  const mockPublishIssue = () =>
    mockClient("request", (method, path, options) => {
      expect([method, path]).toEqual(["POST", "/external_issues/issue/publish"]);
      expect(options?.json).toEqual({ finding_id: pid(7) });
      return {
        json: async () => ({
          ...draft,
          kind: "ISSUE",
          external_id: "12",
          external_url: "https://github.com/o/r/issues/12",
        }),
      };
    });

  it("publish_issue creates the draft and publishes it as a public issue", async () => {
    const post = mockClient("post", (url, body) => {
      expect(url).toBe("/external_issues/security_advisory");
      expect(body).toEqual({ finding_id: pid(7) });
      return draft;
    });
    const request = mockPublishIssue();
    const result = await tools.publishIssue({ finding_id: pid(7) });
    expect(post).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(result.external_url).toBe("https://github.com/o/r/issues/12");
    expect(result.hint).toContain("public GitHub issue");
  });

  it("publish_issue reuses the draft the finding already has", async () => {
    mockClient("post", () => {
      throw new HttpStatusError(409, "already exists", "http://x");
    });
    mockPublishIssue();
    const result = await tools.publishIssue({ finding_id: pid(7) });
    expect(result.external_url).toBe("https://github.com/o/r/issues/12");
  });

  it("publish_issue 409 gets the publish hint", async () => {
    mockClient("post", () => draft);
    mockClient("request", () => {
      throw new HttpStatusError(409, "The report is already published to GitHub", "http://x");
    });
    const result = await tools.publishIssue({ finding_id: pid(7) });
    expect(result.status).toBe(409);
    expect(result.hint).toBe(tools.PUBLISH_ADVISORY_409_HINT);
  });

  it.each([
    ["SECURITY_ADVISORY", "security advisory"],
    ["ISSUE", "public GitHub issue"],
  ])("publish_report publishes through the repository's channel and says it was %s", async (kind, hint) => {
    mockClient("post", () => draft);
    const request = mockClient("request", (method, path, options) => {
      expect([method, path]).toEqual(["POST", "/external_issues/publish"]);
      expect(options?.json).toEqual({ finding_id: pid(7) });
      return { json: async () => ({ ...draft, kind, external_id: "1", external_url: "https://github.com/o/r/1" }) };
    });
    const result = await tools.publishReport({ finding_id: pid(7) });
    expect(request).toHaveBeenCalledOnce();
    expect(result.external_url).toBe("https://github.com/o/r/1");
    expect(result.hint).toContain(hint);
  });

  it("get_report_channel asks how the repository takes a report", async () => {
    const channel = { repository: "o/r", private_vulnerability_reporting: false, channel: "ISSUE" };
    const get = mockClient("get", () => channel);
    const result = await tools.getReportChannel({ finding_id: pid(7) });
    expect(get).toHaveBeenCalledWith("/external_issues/report-channel", { finding_id: pid(7) });
    expect(result).toEqual(channel);
  });

  it("get_advisory_status returns remote status", async () => {
    mockClient("get", (url) => {
      expect(url).toBe(`/external_issues/${pid(42)}/status`);
      return { status: "triage" };
    });
    expect(await tools.getAdvisoryStatus({ advisory_id: pid(42) })).toEqual({
      advisory_id: pid(42),
      status: "triage",
    });
  });

  it("update_advisory_visibility validates and patches", async () => {
    expect((await tools.updateAdvisoryVisibility({ advisory_id: pid(1), visibility: "secret" })).error).toContain(
      "visibility must be",
    );
    const request = mockClient("request", (method, path, options) => {
      expect(method).toBe("PATCH");
      expect(path).toBe(`/external_issues/${pid(42)}`);
      expect(options?.json).toEqual({ visibility: "PUBLIC" });
      return { ok: true };
    });
    expect(await tools.updateAdvisoryVisibility({ advisory_id: pid(42), visibility: "public" })).toEqual({
      id: pid(42),
      visibility: "PUBLIC",
    });
    expect(request).toHaveBeenCalled();
  });
});

it("list_monitors and list_scans filter by job type", async () => {
  const seen: any = {};
  mockClient("get", (_url, params) => {
    Object.assign(seen, params);
    return { total: 1, items: [{ id: pid(1), type: "MONITOR", expression: "rate(1 hours)" }] };
  });
  const result = await tools.listMonitors({ visibility: "private" });
  expect(seen).toMatchObject({ type: "MONITOR", visibility: "PRIVATE" });
  expect(result.items[0].expression).toBe("rate(1 hours)");
  await tools.listScans({ visibility: "unlisted" });
  expect(seen).toMatchObject({ type: "SCAN", visibility: "UNLISTED" });
});

it("list_repos validates order and caps at 50", async () => {
  const seen: any = {};
  mockClient("get", (url, params) => {
    Object.assign(seen, { url, ...params });
    return { total: 0, items: [] };
  });
  await tools.listRepos({ order: "asc", quantity: 500 });
  expect(seen).toMatchObject({ url: "/repos", order: "ASC", quantity: 50 });
  expect((await tools.listRepos({ order: "up" })).error).toContain("order must be");
});

it("auth errors become a login hint", async () => {
  const { AuthError } = await import("../src/errors.js");
  mockClient("get", () => {
    throw new AuthError("Login required");
  });
  expect((await tools.whoami()).error).toBe(
    "Not logged in. Run: npx -y github:satorici/satori-mcp login (or set SATORI_TOKEN)",
  );
});

describe("whoami", () => {
  const settings = { profile: { name: "Ada", email: "ada@x.io" }, notify: {}, github: { token: { configured: true } } };

  it("returns the name, email and active organization name", async () => {
    vi.spyOn(config, "get").mockImplementation((key) => (key === "organization" ? 7 : undefined));
    mockClient("get", (url) => (url === "/organizations/7" ? { id: 7, name: "Acme" } : settings));
    expect(await tools.whoami()).toMatchObject({
      name: "Ada",
      email: "ada@x.io",
      organization: "7",
      organization_name: "Acme",
    });
  });

  it("keeps whoami working when the organization lookup fails", async () => {
    const { HttpStatusError } = await import("../src/errors.js");
    vi.spyOn(config, "get").mockImplementation((key) => (key === "organization" ? 7 : undefined));
    mockClient("get", (url) => {
      if (url === "/organizations/7") throw new HttpStatusError(403, "forbidden", url);
      return settings;
    });
    expect(await tools.whoami()).toMatchObject({ organization: "7", organization_name: null });
  });
});

describe("get_settings", () => {
  it("reports what is configured without a hint", async () => {
    mockClient("get", () => ({
      profile: { name: "Ada", email: "ada@x.io" },
      github: { token: { configured: true } },
      ai: {
        provider: "anthropic",
        model_id: "m1",
        credentials: { anthropic: { configured: true }, openai: { configured: false } },
        models: { anthropic: ["m1"], openai: ["m2"] },
      },
      notify: { default: "email", email: "ada@x.io", slack_workspace: null },
      automation: { automatically_open_fix_prs: true },
    }));
    const result = await tools.getSettings();
    expect(result).toMatchObject({
      github_pat_configured: true,
      ai: { provider: "anthropic", model_id: "m1", credentials_configured: ["anthropic"], ready: true },
      notify: { default: "email", email: "ada@x.io" },
      automatically_open_fix_prs: true,
    });
    expect(result.settings_url).toMatch(/\/settings$/);
    expect(result).not.toHaveProperty("hint");
  });

  it("says what is missing and where the user sets it", async () => {
    mockClient("get", () => ({
      github: { token: { configured: false } },
      ai: { provider: null, model_id: null, credentials: { openai: { configured: true } }, models: {} },
      notify: {},
    }));
    const unset = await tools.getSettings();
    expect(unset.ai.ready).toBe(false);
    expect(unset.hint).toContain("no AI provider is selected");
    expect(unset.hint).toContain("no GitHub PAT");

    mockClient("get", () => ({
      github: { token: { configured: true } },
      ai: { provider: "anthropic", credentials: { openai: { configured: true } } },
    }));
    const noKey = await tools.getSettings();
    expect(noKey.ai.ready).toBe(false);
    expect(noKey.hint).toContain("no API key is stored for the AI provider anthropic");
    expect(noKey.hint).not.toContain("GitHub PAT");

    mockClient("get", () => ({
      github: { token: { configured: true } },
      ai: { provider: "openrouter", credentials: { openrouter: { configured: false } } },
    }));
    const notConnected = await tools.getSettings();
    expect(notConnected.ai.ready).toBe(false);
    expect(notConnected.hint).toContain("OpenRouter is the AI provider but is not connected");
    expect(notConnected.hint).toContain("connect_openrouter");
  });

  it("shows the playbooks defaults and the OpenRouter connection, never a key", async () => {
    const openrouter = {
      source: "oauth",
      connected_at: "2026-12-03T10:00:00Z",
      state: "active",
      label: "Satori",
      limit: 1000,
      limit_remaining: 990.5,
      usage: 9.5,
      expires_at: null,
    };
    mockClient("get", () => ({
      github: { token: { configured: true } },
      ai: {
        provider: "openrouter",
        model_id: "anthropic/claude-sonnet-4.5",
        credentials: { anthropic: { configured: false }, openai: { configured: false }, openrouter: { configured: true } },
        models: { openrouter: ["anthropic/claude-sonnet-4.5"] },
        playbooks: { provider: "z-ai", budget: 25 },
        // Keys the API never sends, to show they would not leak through
        openrouter: { ...openrouter, key: "sk-or-v1-secret" },
        api_key: "sk-or-v1-secret",
      },
    }));
    const result = await tools.getSettings();
    expect(result.ai).toMatchObject({
      provider: "openrouter",
      credentials_configured: ["openrouter"],
      ready: true,
      playbooks: { provider: "z-ai", budget: 25 },
    });
    expect(result.ai.openrouter).toEqual(openrouter);
    expect(result).not.toHaveProperty("hint");
    expect(JSON.stringify(result)).not.toContain("sk-or-v1");
  });

  it("reports an unconnected OpenRouter and missing playbooks defaults as null", async () => {
    mockClient("get", () => ({
      github: { token: { configured: true } },
      ai: { provider: "anthropic", credentials: { anthropic: { configured: true } } },
    }));
    const result = await tools.getSettings();
    expect(result.ai.openrouter).toBeNull();
    expect(result.ai.playbooks).toBeNull();
  });

  it("says to connect again when OpenRouter rejects the key", async () => {
    mockClient("get", () => ({
      github: { token: { configured: true } },
      ai: {
        provider: "openrouter",
        credentials: { openrouter: { configured: true } },
        playbooks: { provider: null, budget: 10 },
        openrouter: { source: "oauth", connected_at: null, state: "rejected" },
      },
    }));
    const result = await tools.getSettings();
    expect(result.ai.ready).toBe(true);
    expect(result.hint).toBe(tools.OPENROUTER_REJECTED_HINT);
  });
});

describe("update_settings", () => {
  const current = {
    github: { token: { configured: true } },
    ai: {
      provider: "anthropic",
      model_id: "a1",
      credentials: { anthropic: { configured: true } },
      models: { anthropic: ["a1", "a2"], openai: ["o1", "o2"] },
    },
    notify: {},
  };

  it("sends only what was given and never echoes a secret", async () => {
    const get = mockClient("get", () => current);
    const patch = mockClient("patch", () => current);
    const result = await tools.updateSettings({
      github_token: "ghp_secret",
      ai_api_keys: { openai: "sk-secret", anthropic: null },
      notify: { email: "ada@x.io", discord: null },
      name: "Ada",
      automatically_open_fix_prs: true,
    });
    expect(patch.mock.calls[0]).toEqual([
      "/settings",
      {
        github: { token: "ghp_secret" },
        profile: { name: "Ada" },
        notify: { email: "ada@x.io", discord: null },
        automation: { automatically_open_fix_prs: true },
        ai: { credentials: { openai: "sk-secret", anthropic: null } },
      },
    ]);
    expect(get).not.toHaveBeenCalled();
    expect(result.ai.ready).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("clears a setting with null", async () => {
    const patch = mockClient("patch", () => current);
    await tools.updateSettings({ github_token: null, ai_provider: null });
    expect(patch.mock.calls[0][1]).toEqual({ github: { token: null }, ai: { provider: null } });
  });

  it("picks the model that goes with the provider", async () => {
    mockClient("get", () => current);
    const patch = mockClient("patch", () => current);
    await tools.updateSettings({ ai_provider: "openai" });
    await tools.updateSettings({ ai_provider: "anthropic" });
    await tools.updateSettings({ ai_model_id: "a2" });
    await tools.updateSettings({ ai_provider: "openai", ai_model_id: "o2" });
    expect(patch.mock.calls.map(([, body]) => (body as any).ai)).toEqual([
      { provider: "openai", model_id: "o1" },
      { provider: "anthropic", model_id: "a1" },
      { provider: "anthropic", model_id: "a2" },
      { provider: "openai", model_id: "o2" },
    ]);
  });

  it("refuses what it cannot send", async () => {
    mockClient("get", () => ({ ai: { provider: null, models: {} } }));
    expect((await tools.updateSettings({})).error).toContain("Nothing to change");
    expect((await tools.updateSettings({ ai_provider: "nope" })).error).toContain("ai_provider must be one of");
    expect((await tools.updateSettings({ ai_model_id: "m" })).error).toContain("Select a provider first");
    expect((await tools.updateSettings({ ai_api_keys: { nope: "k" } })).error).toContain("must be one of");
  });

  it("sends a pasted OpenRouter key and disconnects OpenRouter with null", async () => {
    const patch = mockClient("patch", () => current);

    await tools.updateSettings({ ai_api_keys: { openrouter: "sk-or-v1-secret" } });
    await tools.updateSettings({ ai_api_keys: { openrouter: null } });

    expect(patch.mock.calls[0]).toEqual(["/settings", { ai: { credentials: { openrouter: "sk-or-v1-secret" } } }]);
    expect(patch.mock.calls[1]).toEqual(["/settings", { ai: { credentials: { openrouter: null } } }]);
  });

  it("sets and resets the defaults of LLM playbooks", async () => {
    const get = mockClient("get", () => current);
    const patch = mockClient("patch", () => ({
      ...current,
      ai: { ...current.ai, playbooks: { provider: "z-ai", budget: 2.5 } },
    }));
    const result = await tools.updateSettings({
      ai_playbooks_provider: "z-ai",
      ai_playbooks_budget: 2.5,
    });
    await tools.updateSettings({ ai_playbooks_budget: 1000 });
    await tools.updateSettings({ ai_playbooks_provider: null, ai_playbooks_budget: null });
    await tools.updateSettings({ ai_playbooks_provider: "z-ai", ai_provider: "openai" });
    expect(patch.mock.calls.map(([, body]) => body)).toEqual([
      { ai: { playbooks: { provider: "z-ai", budget: 2.5 } } },
      { ai: { playbooks: { budget: 1000 } } },
      { ai: { playbooks: { provider: null, budget: null } } },
      { ai: { playbooks: { provider: "z-ai" }, provider: "openai", model_id: "o1" } },
    ]);
    // Only a provider or model change reads the current settings first
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.ai.playbooks).toEqual({ provider: "z-ai", budget: 2.5 });
  });

  it("refuses a budget out of range", async () => {
    const patch = mockClient("patch", () => current);
    for (const ai_playbooks_budget of [0, -1, 1000.01, Number.NaN]) {
      expect((await tools.updateSettings({ ai_playbooks_budget })).error).toContain(
        "ai_playbooks_budget must be more than 0 and at most 1000",
      );
    }
    expect(patch).not.toHaveBeenCalled();
  });

  it("passes on the API's refusal of a provider that does not serve the model", async () => {
    const { HttpStatusError } = await import("../src/errors.js");
    mockClient("patch", () => {
      throw new HttpStatusError(400, '{"detail":"z-ai doesn\'t serve openai/gpt-5 on OpenRouter"}', "http://x");
    });
    const result = await tools.updateSettings({ ai_playbooks_provider: "z-ai" });
    expect(result).toMatchObject({ status: 400 });
    expect(result.error).toContain("doesn't serve");
  });
});

describe("connect_openrouter", () => {
  it("returns OpenRouter's consent URL for the user to open", async () => {
    const consent = "https://openrouter.ai/auth?callback_url=https%3A%2F%2Fdashboard.satori.ci&code_challenge=x";
    const post = mockClient("post", () => ({ url: consent }));
    const result = await tools.connectOpenrouter();
    expect(post).toHaveBeenCalledWith("/settings/ai/openrouter/authorize", {});
    expect(result.url).toBe(consent);
    expect(result.hint).toContain("open this URL in their browser");
    expect(result.hint).toContain("dashboard");
    expect(result.hint).toContain("get_settings");
  });

  it("turns an API error into an error object", async () => {
    const { HttpStatusError } = await import("../src/errors.js");
    mockClient("post", () => {
      throw new HttpStatusError(503, '{"detail":"OpenRouter is unavailable"}', "http://x");
    });
    expect(await tools.connectOpenrouter()).toMatchObject({ status: 503, error: expect.stringContaining("unavailable") });
  });
});

it("generate_finding_fix points at Settings only when the AI settings are the problem", async () => {
  const { HttpStatusError } = await import("../src/errors.js");
  mockClient("request", () => {
    throw new HttpStatusError(409, '{"detail":"No API key stored for this provider"}', "http://x");
  });
  expect((await tools.generateFindingFix({ finding_id: pid(3) })).hint).toBe(tools.AI_ANALYSIS_409_HINT);

  mockClient("request", () => {
    throw new HttpStatusError(409, '{"detail":"The fix already has a pull request"}', "http://x");
  });
  const other = await tools.generateFindingFix({ finding_id: pid(3) });
  expect(other.status).toBe(409);
  expect(other).not.toHaveProperty("hint");
});

describe("organizations", () => {
  it("lists organizations with the active one", async () => {
    vi.spyOn(config, "get").mockImplementation((key) => (key === "organization" ? 7 : undefined));
    const get = mockClient("get", () => [{ id: 7, name: "Acme", plan: "ENTERPRISE", role: "OWNER", created_at: "t" }]);
    expect(await tools.listOrganizations()).toEqual({
      active: "7",
      organizations: [{ id: 7, name: "Acme", plan: "ENTERPRISE", role: "OWNER" }],
    });
    expect(get).toHaveBeenCalledWith("/organizations");
  });

  it("names personal accounts after their owner", async () => {
    mockClient("get", () => [
      { id: 4, name: "Personal", plan: "PRO", role: "OWNER", personal: true, owner: { user_id: 3, name: "mariano" } },
      { id: 9, name: "Personal", plan: "COMMUNITY", role: "MEMBER", personal: true, owner: { user_id: 8, name: null } },
    ]);
    expect((await tools.listOrganizations()).organizations).toEqual([
      { id: 4, name: "Personal (mariano)", plan: "PRO", role: "OWNER", personal: true, owner: { user_id: 3, name: "mariano" } },
      { id: 9, name: "Personal", plan: "COMMUNITY", role: "MEMBER", personal: true, owner: { user_id: 8, name: null } },
    ]);
  });

  it("gets an organization and its members", async () => {
    mockClient("get", (url) =>
      url === "/organizations/7"
        ? { id: 7, name: "Acme", plan: "ENTERPRISE", role: "ADMIN", created_at: "t" }
        : [{ user_id: 1, name: null, email: "a@b.c", role: "MEMBER", created_at: "t" }],
    );
    expect(await tools.getOrganization({ organization_id: 7 })).toEqual({
      id: 7,
      name: "Acme",
      plan: "ENTERPRISE",
      role: "ADMIN",
    });
    expect(await tools.listOrganizationMembers({ organization_id: 7 })).toEqual({
      organization_id: 7,
      members: [{ user_id: 1, name: null, email: "a@b.c", role: "MEMBER" }],
    });
  });

  /** In-memory stand-in for the credentials file, so tests never write ~/.satori_credentials.yml. */
  function savedOrganization(initial: unknown = null) {
    const state = { organization: initial };
    vi.spyOn(config, "get").mockImplementation((key) => (key === "organization" ? state.organization : undefined));
    const save = vi.spyOn(config, "save").mockImplementation((key, value) => {
      if (key === "organization") state.organization = value;
    });
    return { state, save };
  }

  const org = { id: 7, name: "Acme", plan: "ENTERPRISE", role: "OWNER", created_at: "t" };
  const member = { user_id: 2, name: "Bo", email: "b@c.d", role: "ADMIN", created_at: "t" };

  it("creates and renames organizations", async () => {
    mockClient("post", (url, body) => {
      expect([url, body]).toEqual(["/organizations", { name: "Acme" }]);
      return org;
    });
    expect(await tools.createOrganization({ name: "Acme" })).toMatchObject({ id: 7, name: "Acme", role: "OWNER" });
    mockClient("patch", (url, body) => {
      expect([url, body]).toEqual(["/organizations/7", { name: "Acme 2" }]);
      return { ...org, name: "Acme 2" };
    });
    expect(await tools.renameOrganization({ organization_id: 7, name: "Acme 2" })).toEqual({
      id: 7,
      name: "Acme 2",
      plan: "ENTERPRISE",
      role: "OWNER",
    });
  });

  it("deletes only with the exact name and leaves a deleted active organization", async () => {
    const { state } = savedOrganization(7);
    mockClient("get", () => org);
    const del = mockClient("delete", () => undefined);
    expect(await tools.deleteOrganization({ organization_id: 7, confirm_name: "acme" })).toMatchObject({
      deleted: false,
    });
    expect(del).not.toHaveBeenCalled();
    expect(await tools.deleteOrganization({ organization_id: 7, confirm_name: "Acme" })).toEqual({
      organization_id: 7,
      deleted: true,
      active: null,
    });
    expect(del).toHaveBeenCalledWith("/organizations/7");
    expect(state.organization).toBeNull();
  });

  it("deleting another organization keeps the active one", async () => {
    const { save } = savedOrganization(3);
    mockClient("get", () => org);
    mockClient("delete", () => undefined);
    expect(await tools.deleteOrganization({ organization_id: 7, confirm_name: "Acme" })).toEqual({
      organization_id: 7,
      deleted: true,
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("adds, re-roles and removes members", async () => {
    expect((await tools.addOrganizationMember({ organization_id: 7, email: "b@c.d", role: "boss" })).error).toContain(
      "role must be",
    );
    const posts: unknown[] = [];
    mockClient("post", (url, body) => {
      posts.push([url, body]);
      return member;
    });
    expect(await tools.addOrganizationMember({ organization_id: 7, email: "b@c.d" })).toEqual({
      user_id: 2,
      name: "Bo",
      email: "b@c.d",
      role: "ADMIN",
    });
    await tools.addOrganizationMember({ organization_id: 7, github: "bo", role: "admin" });
    expect(posts).toEqual([
      ["/organizations/7/members", { email: "b@c.d", role: "MEMBER" }],
      ["/organizations/7/members", { github: "bo", role: "ADMIN" }],
    ]);
    for (const who of [{}, { email: "b@c.d", github: "bo" }]) {
      expect((await tools.addOrganizationMember({ organization_id: 7, ...who })).error).toBe(
        "Pass either email or github",
      );
    }
    expect(posts).toHaveLength(2);

    mockClient("patch", (url, body) => {
      expect([url, body]).toEqual(["/organizations/7/members/2", { role: "OWNER" }]);
      return { ...member, role: "OWNER" };
    });
    expect(await tools.updateOrganizationMemberRole({ organization_id: 7, user_id: 2, role: "owner" })).toMatchObject({
      role: "OWNER",
    });

    const del = mockClient("delete", () => undefined);
    expect(await tools.removeOrganizationMember({ organization_id: 7, user_id: 2 })).toEqual({
      organization_id: 7,
      user_id: 2,
      removed: true,
    });
    expect(del).toHaveBeenCalledWith("/organizations/7/members/2");
  });

  it("switches to an organization only after checking membership, and back to personal", async () => {
    const { state, save } = savedOrganization();
    mockClient("get", () => {
      throw new HttpStatusError(404, "Not Found", "/organizations/8");
    });
    expect((await tools.useOrganization({ organization_id: 8 })).status).toBe(404);
    expect(save).not.toHaveBeenCalled();

    mockClient("get", () => org);
    expect(await tools.useOrganization({ organization_id: 7 })).toEqual({ active: "7", profile: config.profile });
    expect(state.organization).toBe(7);
    expect(await tools.usePersonalAccount()).toEqual({ active: null, profile: config.profile });
    expect(state.organization).toBeNull();
  });
});

it("doc pages and prompt mention tool output", () => {
  expect(tools.DOC_PAGES["tool-output"]).toBe("playbooks/tool-output");
  const text = tools.writeAndRunPlaybookPrompt("scan for secrets");
  expect(text).toContain("satori-docs://playbooks/tool-output");
  expect(text).toContain("JSON");
});

describe("run_local", () => {
  it("validates input", async () => {
    expect((await tools.runLocal({ playbook_yaml: "x", repository: "a/b", directory: "/" })).error).toContain(
      "only one",
    );
    expect((await tools.runLocal({ playbook_yaml: "x", repository: "nope" })).error).toContain("owner/repo");
    expect((await tools.runLocal({ playbook_yaml: "x", repository: "a/*" })).error).toContain("wildcard");
    expect((await tools.runLocal({ playbook_yaml: "x", directory: "/nonexistent-dir" })).error).toContain(
      "existing directory",
    );
    expect((await tools.runLocal()).error).toContain("exactly one");
  });

  it("returns the run_playbook shape", async () => {
    const write = vi.spyOn(process.stdout, "write");
    const runLocalJob = vi
      .spyOn(tools.deps, "runLocalJob")
      .mockResolvedValue({ job: { id: pid(5) }, executionId: pid(77), report: { total_fails: 0 }, timedOut: false });
    mockClient("postForm", () => "b1");
    mockClient("get", () => ({ id: pid(77), status: "FINISHED", report: { total_fails: 0 } }));

    const result = await tools.runLocal({ playbook_yaml: "cmd: [echo hi]\n", directory: tmp, run: ["a"] });
    expect(result.execution_id).toBe(pid(77));
    expect(result.job_id).toBe(pid(5));
    expect(result.execution.id).toBe(pid(77));
    expect(result.report_url).toBeTruthy();
    expect(result.hint).toContain("get_execution_output");
    expect(runLocalJob.mock.calls[0][0]).toBe("bundle://b1");
    expect(runLocalJob.mock.calls[0][1]).toMatchObject({ workdir: tmp, run: ["a"], timeout: 300, repository: null });
    expect(write).not.toHaveBeenCalled();
  });

  it("passes tags and visibility to the local job", async () => {
    const runLocalJob = vi
      .spyOn(tools.deps, "runLocalJob")
      .mockResolvedValue({ job: { id: pid(5) }, executionId: null, report: null, timedOut: false });
    mockClient("postForm", () => "b1");

    await tools.runLocal({ playbook_yaml: "cmd: [echo hi]\n", directory: tmp });
    expect(runLocalJob.mock.calls[0][1]).toMatchObject({ tags: {}, visibility: "PRIVATE" });

    await tools.runLocal({
      playbook_yaml: "cmd: [echo hi]\n",
      directory: tmp,
      tags: { team: "red" },
      visibility: "unlisted",
    });
    expect(runLocalJob.mock.calls[1][1]).toMatchObject({ tags: { team: "red" }, visibility: "UNLISTED" });

    const refused = await tools.runLocal({ playbook_yaml: "cmd: [echo hi]\n", visibility: "CONTRIBUTORS" });
    expect(refused.error).toContain("visibility must be");
    expect(runLocalJob).toHaveBeenCalledTimes(2);
  });

  it("links the run to the origin repository of the working directory", async () => {
    const runLocalJob = vi
      .spyOn(tools.deps, "runLocalJob")
      .mockResolvedValue({ job: { id: pid(5) }, executionId: null, report: null, timedOut: false });
    const origin = vi.spyOn(tools.deps, "originRepository").mockResolvedValue("acme/app");
    mockClient("postForm", () => "b1");

    await tools.runLocal({ playbook_yaml: "cmd: [echo hi]\n", directory: tmp });
    expect(origin).toHaveBeenLastCalledWith(tmp);
    expect(runLocalJob.mock.calls[0][1]).toMatchObject({ workdir: tmp, repository: "acme/app" });

    await tools.runLocal({ playbook_yaml: "cmd: [echo hi]\n" });
    expect(origin).toHaveBeenLastCalledWith(undefined);
    expect(runLocalJob.mock.calls[1][1]).toMatchObject({ repository: "acme/app" });
  });

  it("changed passes the changed files and reports the scope", async () => {
    const runLocalJob = vi
      .spyOn(tools.deps, "runLocalJob")
      .mockResolvedValue({ job: { id: pid(5) }, executionId: null, report: null, timedOut: false });
    vi.spyOn(tools.deps, "originRepository").mockResolvedValue(null);
    const scope = vi
      .spyOn(tools.deps, "changedScope")
      .mockResolvedValue({ mode: "changed", since: "main", files: ["src/a.ts", "b c.ts"], reason: null });
    mockClient("postForm", () => "b1");

    const result = await tools.runLocal({
      playbook_yaml: "CHANGED_FILES: [['.']]\nlint:\n  run:\n  - eslint ${{CHANGED_FILES}}\n",
      directory: tmp,
      since: "main",
      parameters: { X: ["1"] },
    });

    expect(scope).toHaveBeenCalledWith(expect.any(String), tmp, "main");
    expect(runLocalJob.mock.calls[0][1]!.parameters).toEqual({
      CHANGED_FILES: ["src/a.ts 'b c.ts'"],
      CHANGED_SINCE: ["main"],
      X: ["1"],
    });
    expect(result.scope).toEqual({ mode: "changed", since: "main", files: ["src/a.ts", "b c.ts"], files_count: 2 });
  });

  it("changed falls back to a full run and refuses a repository clone", async () => {
    const runLocalJob = vi
      .spyOn(tools.deps, "runLocalJob")
      .mockResolvedValue({ job: { id: pid(5) }, executionId: null, report: null, timedOut: false });
    vi.spyOn(tools.deps, "originRepository").mockResolvedValue(null);
    vi.spyOn(tools.deps, "changedScope").mockResolvedValue({
      mode: "full",
      since: "HEAD",
      files: ["package.json"],
      reason: "package.json changed",
    });
    mockClient("postForm", () => "b1");

    const result = await tools.runLocal({ playbook_yaml: "cmd: [echo hi]\n", directory: tmp, changed: true });
    expect(runLocalJob.mock.calls[0][1]!.parameters).toEqual({});
    expect(result.scope).toMatchObject({ mode: "full", reason: "package.json changed" });

    const refused = await tools.runLocal({ playbook_yaml: "cmd: [echo hi]\n", repository: "a/b", changed: true });
    expect(refused.error).toContain("no changes");
  });
});

describe("create_ssh_session", () => {
  it("drops unset settings, polls until READY and strips the token", async () => {
    const post = mockClient("post", () => ({ id: 5, status: "PREPARING" }));
    const states = [{ status: "PREPARING" }, { status: "READY" }, { status: "READY", host: "10.0.0.1", token: "jwt" }];
    const get = mockClient("get", (url) => {
      expect(url).toBe("/ssh_sessions/5");
      return { id: 5, ...states.shift() };
    });
    const result = await tools.createSshSession({ cpu: 512, memory: null, image: "alpine", regions: [] });
    expect(post).toHaveBeenCalledWith("/ssh_sessions", {
      save_files: false,
      container_settings: { cpu: 512, image: "alpine" },
    });
    expect(get).toHaveBeenCalledTimes(3);
    expect(result.status).toBe("READY");
    expect(result.host).toBe("10.0.0.1");
    expect(result).not.toHaveProperty("token");
    expect(result.hint).toContain("exec_in_session");
  });

  it("returns a hint when still PREPARING after wait_seconds", async () => {
    mockClient("post", () => ({ id: 5, status: "PREPARING" }));
    mockClient("get", () => ({ id: 5, status: "PREPARING" }));
    let t = 0;
    vi.spyOn(tools.deps, "now").mockImplementation(() => (t += 1000));
    const result = await tools.createSshSession({ wait_seconds: 3 });
    expect(result.status).toBe("PREPARING");
    expect(result.hint).toContain("get_ssh_session");
  });

  it("treats READY without a host as still starting", async () => {
    mockClient("get", () => ({ id: 5, status: "READY", host: null }));
    expect((await tools.getSshSession({ session_id: 5 })).hint).toContain("no host yet");
  });
});

describe("list_ssh_sessions", () => {
  it("pages summarized sessions", async () => {
    const get = mockClient("get", () => ({ total: 11, items: [{ id: 1, status: "FINISHED", token: "x" }] }));
    const result = await tools.listSshSessions({});
    expect(get).toHaveBeenCalledWith("/ssh_sessions", { quantity: 10, page: 1 });
    expect(result.items[0]).not.toHaveProperty("token");
    expect(result.next_page).toBe(2);
  });
});

describe("exec_in_session", () => {
  const respond = (body: string) => ({ json: async () => JSON.parse(body) }) as Response;
  const readySession = { id: 3, status: "READY", host: "10.0.0.1" };

  it("allows for the command timeout and parses keepalive-prefixed JSON", async () => {
    mockClient("get", () => readySession);
    const request = vi.spyOn(client, "request").mockResolvedValue(
      respond(`   ${JSON.stringify({ stdout: "hi\n", stderr: "", return_code: 0, timed_out: false, truncated: false, duration: 0.1 })}`),
    );
    const result = await tools.execInSession({ session_id: 3, command: "echo hi", timeout: 90 });
    expect(request).toHaveBeenCalledWith("POST", "/ssh_sessions/3/exec", {
      json: { command: "echo hi", timeout: 90 },
      timeoutMs: 120_000,
    });
    expect(result).toMatchObject({ return_code: 0, stdout: "hi\n", timed_out: false, truncated: false });
  });

  it("surfaces an error sent after the stream started", async () => {
    mockClient("get", () => readySession);
    vi.spyOn(client, "request").mockResolvedValue(respond('{"error": "boom"}'));
    expect(await tools.execInSession({ session_id: 3, command: "x" })).toEqual({ session_id: 3, error: "boom" });
  });

  it("caps long output", async () => {
    mockClient("get", () => readySession);
    const stdout = "a".repeat(shaping.MAX_OUTPUT_CHARS + 10);
    vi.spyOn(client, "request").mockResolvedValue(respond(JSON.stringify({ stdout, stderr: "", return_code: 0 })));
    const result = await tools.execInSession({ session_id: 3, command: "x" });
    expect(result.stdout).toContain("chars truncated");
    expect(result.truncated).toBe(true);
  });

  it("polls until READY with a host, then runs the command", async () => {
    const states = [
      { id: 3, status: "READY", host: null },
      { id: 3, status: "READY", host: null },
      { id: 3, status: "READY", host: "10.0.0.1" },
    ];
    const get = mockClient("get", () => states.shift());
    const request = vi.spyOn(client, "request").mockResolvedValue(
      respond(JSON.stringify({ stdout: "ok\n", stderr: "", return_code: 0 })),
    );
    const result = await tools.execInSession({ session_id: 3, command: "echo ok" });
    expect(get).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ return_code: 0, stdout: "ok\n" });
  });

  it("returns a clear error when still starting after the ready wait", async () => {
    mockClient("get", () => ({ id: 3, status: "READY", host: null }));
    let calls = 0;
    vi.spyOn(tools.deps, "now").mockImplementation(() => {
      calls += 1;
      // Deadline from first call; later calls are past it so the wait exits immediately.
      return calls === 1 ? 0 : tools.SSH_EXEC_READY_WAIT_MS + 1;
    });
    const request = vi.spyOn(client, "request");
    expect(await tools.execInSession({ session_id: 3, command: "x" })).toMatchObject({
      session_id: 3,
      error: "SSH session still starting (no host yet)",
      status: "READY",
      host: null,
      hint: expect.stringContaining("get_ssh_session"),
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("maps a late 503 host-unavailable to the still-starting error", async () => {
    mockClient("get", () => readySession);
    vi.spyOn(client, "request").mockRejectedValue(
      new HttpStatusError(503, '{"status_code":503,"detail":"SSH host unavailable"}', "http://x"),
    );
    expect(await tools.execInSession({ session_id: 3, command: "x" })).toMatchObject({
      session_id: 3,
      error: "SSH session still starting (no host yet)",
      status: "READY",
      host: "10.0.0.1",
    });
  });
});

describe("stop_ssh_session", () => {
  it("accepts an empty 202", async () => {
    const request = vi.spyOn(client, "request").mockResolvedValue(new Response(null, { status: 202 }));
    expect((await tools.stopSshSession({ session_id: 4 })).stopped).toBe(true);
    expect(request).toHaveBeenCalledWith("POST", "/ssh_sessions/4/stop");
  });

  it("reports an already finished session", async () => {
    vi.spyOn(client, "request").mockRejectedValue(new HttpStatusError(409, "finished", "http://x"));
    expect(await tools.stopSshSession({ session_id: 4 })).toMatchObject({ stopped: false, status: "FINISHED" });
  });
});

describe("ssh_into_execution", () => {
  it("returns short-lived credentials", async () => {
    mockClient("get", (url) => {
      expect(url).toBe(`/executions/${pid(8)}/ssh`);
      return { host: "1.2.3.4", token: "jwt" };
    });
    expect(await tools.sshIntoExecution({ execution_id: pid(8) })).toMatchObject({
      host: "1.2.3.4",
      username: "root",
      password: "jwt",
    });
  });

  it("explains when the execution is not running", async () => {
    mockClient("get", () => {
      throw new HttpStatusError(503, "Execution not running", "http://x");
    });
    expect(await tools.sshIntoExecution({ execution_id: pid(8) })).toEqual({ error: "Execution not running", status: 503 });
  });
});

describe("repository playbooks", () => {
  it("recommend_repo_playbooks reads the API's recommendations", async () => {
    const get = mockClient("get", (url) => {
      expect(url).toBe("/repos/acme/api/playbook-recommendations");
      return {
        languages: { Python: 900 },
        has_playbook: false,
        recommendations: [
          { uri: "satori://code/python/pyspector.yml", name: "PySpector", description: "x".repeat(400), language: "Python" },
        ],
      };
    });
    const result = await tools.recommendRepoPlaybooks({ repository: "acme/api" });
    expect(get).toHaveBeenCalled();
    expect(result.has_playbook).toBe(false);
    expect(result.recommendations[0]).toMatchObject({ uri: "satori://code/python/pyspector.yml", language: "Python" });
    expect(result.recommendations[0].description).toContain("truncated");
    expect(result.hint).toContain("open_playbook_pull_request");
  });

  it("recommend_repo_playbooks says how to add playbooks to an existing .satori.yml", async () => {
    mockClient("get", () => ({ languages: {}, has_playbook: true, recommendations: [] }));
    const result = await tools.recommendRepoPlaybooks({ repository: "acme/api" });
    expect(result.hint).toBe(tools.HAS_PLAYBOOK_HINT);
  });

  it("rejects a repository that is not owner/repo", async () => {
    expect((await tools.recommendRepoPlaybooks({ repository: "acme" })).error).toContain("owner/repo");
    expect((await tools.openPlaybookPullRequest({ repository: "a/b/c", playbooks: ["satori://x.yml"] })).error).toContain(
      "owner/repo",
    );
  });

  it("points at the GitHub App install page when the App does not cover the repository", async () => {
    mockClient("get", () => {
      throw new HttpStatusError(404, '{"detail":"Repository not found"}', "http://x");
    });
    const result = await tools.recommendRepoPlaybooks({ repository: "acme/api" });
    expect(result.status).toBe(404);
    expect(result.hint).toBe(tools.GITHUB_APP_404_HINT);
    expect(result.hint).toContain("https://github.com/apps/satorici/installations/new");
  });

  it("open_playbook_pull_request posts the unique URIs and returns the pull request", async () => {
    const post = mockClient("post", (url, body) => {
      expect(url).toBe("/repos/acme/api/playbook-pull-request");
      expect(body).toEqual({ playbooks: ["satori://code/python/pyspector.yml", "satori://secrets/gitleaks.yml"] });
      return { url: "https://github.com/acme/api/pull/4", number: 4 };
    });
    const result = await tools.openPlaybookPullRequest({
      repository: "acme/api",
      playbooks: ["satori://code/python/pyspector.yml", "satori://secrets/gitleaks.yml", "satori://code/python/pyspector.yml"],
    });
    expect(post).toHaveBeenCalled();
    expect(result).toMatchObject({ pr_url: "https://github.com/acme/api/pull/4", pr_number: 4, branch: "satori/add-playbooks" });
  });

  it("open_playbook_pull_request validates the playbooks before calling the API", async () => {
    const post = mockClient("post", () => ({}));
    expect((await tools.openPlaybookPullRequest({ repository: "acme/api", playbooks: [] })).error).toContain("non-empty");
    expect(
      (await tools.openPlaybookPullRequest({
        repository: "acme/api",
        playbooks: Array.from({ length: 21 }, (_, i) => `satori://p${i}.yml`),
      })).error,
    ).toContain("At most 20");
    expect((await tools.openPlaybookPullRequest({ repository: "acme/api", playbooks: ["file://.satori-llm.yml"] })).error).toContain(
      "file://.satori-llm.yml",
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("explains missing permissions and an existing .satori.yml", async () => {
    mockClient("post", () => {
      throw new HttpStatusError(
        422,
        '{"detail":"The Satori GitHub App needs Contents and Pull requests write permissions on this installation"}',
        "http://x",
      );
    });
    const denied = await tools.openPlaybookPullRequest({ repository: "acme/api", playbooks: ["satori://secrets/gitleaks.yml"] });
    expect(denied.hint).toBe(tools.GITHUB_APP_PERMISSIONS_HINT);

    vi.restoreAllMocks();
    mockClient("post", () => {
      throw new HttpStatusError(409, '{"detail":"acme/api already has a .satori.yml"}', "http://x");
    });
    const exists = await tools.openPlaybookPullRequest({ repository: "acme/api", playbooks: ["satori://secrets/gitleaks.yml"] });
    expect(exists.hint).toBe(tools.HAS_PLAYBOOK_HINT);
  });
});
