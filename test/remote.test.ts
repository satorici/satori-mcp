import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { client as api } from "../src/api.js";
import { GITHUB_APP_INSTALL_URL } from "../src/constants.js";
import { HttpStatusError } from "../src/errors.js";
import { createServer, instructions, LOCAL_ONLY_TOOLS } from "../src/server.js";
import { remoteSession, sessionStore } from "../src/session.js";
import * as tools from "../src/tools.js";

afterEach(() => vi.restoreAllMocks());

const asRemote = <T>(fn: () => Promise<T>, token = "remote-token") => sessionStore.run(remoteSession(token), fn);

async function listTools(mode: "local" | "remote") {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer({ mode }).connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  return { names: (await client.listTools()).tools.map((t) => t.name), instructions: client.getInstructions() };
}

it("leaves the local-only tools out of the remote server", async () => {
  const local = await listTools("local");
  const remote = await listTools("remote");
  for (const name of LOCAL_ONLY_TOOLS) {
    expect(local.names).toContain(name);
    expect(remote.names).not.toContain(name);
  }
  expect(remote.names).toHaveLength(local.names.length - LOCAL_ONLY_TOOLS.length);
  expect(remote.instructions).toBe(instructions("remote"));
  expect(remote.instructions).toContain("This is the remote server");
  expect(remote.instructions).not.toContain("run_local runs");
});

it("names the Satori GitHub App and its install link on both servers", () => {
  for (const mode of ["local", "remote"] as const) {
    expect(instructions(mode)).toContain("github.com/apps/satorici");
    expect(instructions(mode)).toContain(GITHUB_APP_INSTALL_URL);
  }
});

it("sends the session's token, and no organization, on remote calls", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
  await asRemote(() => api.get("/settings"), "sat_remote");
  const headers = fetch.mock.calls[0]![1]!.headers as Record<string, string>;
  expect(headers.Authorization).toBe("Bearer sat_remote");
  expect(headers["X-Satori-Organization"]).toBeUndefined();
});

it("refuses local files on the remote server", async () => {
  const result = await asRemote(() =>
    tools.runPlaybook({ playbook_path: "/etc/hosts.yml", wait: false } as any),
  );
  expect(result.error).toBe(tools.LOCAL_FILES_ERROR);
});

it("cannot switch organizations on the remote server", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ id: 7, name: "acme", plan: "ENTERPRISE", role: "OWNER" });
  const result = await asRemote(() => tools.useOrganization({ organization_id: 7 }));
  expect(result.error).toBe(tools.REMOTE_ORGANIZATION_ERROR);
});

it("asks to reconnect instead of running login on a remote 401", async () => {
  vi.spyOn(api, "request").mockRejectedValue(new HttpStatusError(401, "Unauthorized", "http://x"));
  const result = await asRemote(() => tools.getExecution({ execution_id: "a".repeat(21) }));
  expect(result.hint).toBe(tools.REMOTE_401_HINT);
});
