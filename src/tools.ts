/**
 * Tool handlers: a thin, task-shaped client of the Satori v2 API. Each returns a plain object;
 * API/auth failures become small error objects (see `safe`) instead of protocol errors.
 *
 * stdout is the protocol channel. Nothing in here may print to it.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parse as parseYaml } from "yaml";
import { activeOrganization, client, playbooksClient } from "./api.js";
import { makeBundle, uploadBundle } from "./bundle.js";
import { config } from "./config.js";
import { isRemote, session } from "./session.js";
import { advisoryUrl, DOCS_URL, GITHUB_APP_INSTALL_URL, reportUrl, SETTINGS_URL } from "./constants.js";
import { ApiTimeoutError, AuthError, HttpStatusError, SatoriError } from "./errors.js";
import { LOGIN_COMMAND } from "./login.js";
import { cloneRepo, originRepository, requireGit } from "./git.js";
import { runLocalJob } from "./local/localRun.js";
import { CHANGED_INPUTS, changedScope, scopeParameters, type ChangedScope } from "./changed.js";
import { loadExecutionOutputs, runTestFilter } from "./outputs.js";
import { pyRepr, pyTuple } from "./pyrepr.js";
import * as recommend from "./recommend.js";
import { isGithubRepo, wildcardOwner } from "./repo.js";
import { normalizeSeverities } from "./severity.js";
import * as shaping from "./shaping.js";

type Dict = Record<string, any>;

export const DOC_MAX_CHARS = 30_000;
export const DOC_PAGES: Record<string, string> = {
  language: "playbooks/language",
  asserts: "playbooks/asserts",
  inputs: "playbooks/inputs",
  settings: "playbooks/settings",
  execution: "playbooks/execution",
  "tool-output": "playbooks/tool-output",
};

export const REPORT_STATUSES = ["PASS", "FAIL"];
export const JOB_TYPES = ["RUN", "SCAN", "MONITOR", "GITHUB", "LOCAL"];
export const VISIBILITIES = ["PUBLIC", "PRIVATE", "UNLISTED"];
// An execution or an advisory can also be shared with its repository's GitHub contributors.
export const REPORT_VISIBILITIES = [...VISIBILITIES, "CONTRIBUTORS"];
export const FINDING_STATUSES = ["OPEN", "INVESTIGATING", "TP", "FIXED", "FP", "ACCEPTED"];
export const EXPLOITABILITY_VALUES = ["UNKNOWN", "EXPLOITABLE", "NOT_EXPLOITABLE", "INCONCLUSIVE"];
export const ADVISORY_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
export const LISTABLE_JOB_TYPES = ["RUN", "SCAN", "MONITOR"];
export const FINDING_SOURCES = ["ASSERT", "TOOL"];
export const ORDERS = ["ASC", "DESC"];
export const ADVISORY_KINDS = ["SECURITY_ADVISORY", "ISSUE"];
export const ADVISORY_PROVIDERS = ["GITHUB"];
export const ADVISORY_LAST_WORDS = ["REPORTER", "OTHER", "NONE"];
export const ADVISORY_ORDER_BY = ["created_at", "reported_at", "last_comment_at"];
export const MAX_SCAN_QUANTITY = 10;
/** How many of a run's executions run_playbook lists when count > 1. */
const MAX_RUN_EXECUTION_IDS = 100;
export const LOCAL_DEFAULT_TIMEOUT = 300;
export const LOCAL_MAX_TIMEOUT = 3600;
export const MAX_AI_ANALYSIS_FINDING_IDS = 20;
export const AI_ANALYSIS_DEFAULT_WAIT = 120;
export const AI_ANALYSIS_MAX_WAIT = 600;
export const AI_ANALYSIS_POLL_MS = 2000;
export const MAX_DELETE_EXECUTIONS = 100;
export const DELETABLE_JOB_STATUSES = ["CANCELED", "FINISHED"];

/** Indirection so tests can skip real waits and fake the local runner and git. */
export const deps = {
  sleep: (ms: number) => sleep(ms),
  now: () => performance.now(),
  runLocalJob,
  changedScope,
  originRepository,
  loadExecutionOutputs,
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
const oneOf = (name: string, values: string[]) => ({ error: `${name} must be one of ${pyTuple(values)}` });

export const LOCAL_FILES_ERROR =
  "Local files are not available on the remote server: pass playbook_yaml or playbook_uri, and parameters instead of parameter_files.";

/** A path the user gave, with `~` expanded. The remote server has no access to the user's files. */
function expandUser(path: string): string {
  if (isRemote()) throw new SatoriError(LOCAL_FILES_ERROR);
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

const isDir = (path: string) => existsSync(path) && statSync(path).isDirectory();
const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

export const AI_ANALYSIS_409_HINT = `An AI provider and its API key have to be set first: get_settings shows what is missing. The user sets them at ${SETTINGS_URL}, or gives them to you for update_settings (OpenRouter connects with connect_openrouter instead).`;

export const PUBLISH_ADVISORY_409_HINT = `Conflict: advisory may already be published, or no GitHub PAT is stored (see get_settings; set at ${SETTINGS_URL} or with update_settings).`;

export const TOKEN_401_HINT = `The token is invalid, expired or revoked. Run: ${LOGIN_COMMAND} (or set SATORI_TOKEN)`;

export const REMOTE_403_HINT =
  "The token is not allowed to do this. API tokens and their scopes are managed in the dashboard.";

export const REMOTE_401_HINT =
  "The sign-in is no longer valid (expired, or the token was revoked). Ask the user to reconnect the Satori connector.";

export const REMOTE_ORGANIZATION_ERROR =
  "The remote server cannot switch organizations: it acts on the user's own account, or on the organization its API token is limited to. Use the local server (npx -y github:satorici/satori-mcp) or an organization-limited API token to act on another one.";

export const TOKEN_403_HINT =
  `The token is not allowed to do this. For a missing scope, run: ${LOGIN_COMMAND}. API tokens are managed in the dashboard.`;

export function errorResult(e: unknown): Dict | null {
  if (e instanceof AuthError) {
    return { error: isRemote() ? REMOTE_401_HINT : `Not logged in. Run: ${LOGIN_COMMAND} (or set SATORI_TOKEN)` };
  }
  if (e instanceof HttpStatusError) {
    const result: Dict = { error: shaping.clip(e.text, 2000), status: e.status };
    if (e.status === 401) result.hint = isRemote() ? REMOTE_401_HINT : TOKEN_401_HINT;
    if (e.status === 403) {
      result.hint = /\btokens?\b/i.test(e.text)
        ? isRemote()
          ? REMOTE_403_HINT
          : TOKEN_403_HINT
        : "This action needs a PRO or ENTERPRISE plan.";
    }
    return result;
  }
  if (e instanceof ApiTimeoutError) return { error: "Request to the Satori API timed out." };
  if (e instanceof SatoriError) return { error: e.message };
  return null;
}

function withAi409Hint(result: Dict): Dict {
  if (result.status === 409) result.hint = AI_ANALYSIS_409_HINT;
  return result;
}

/** A fix is also refused with 409 for reasons that are not the AI settings, so only the API's own wording gets the hint. */
function withAiSettingsHint(result: Dict): Dict {
  if (result.status === 409 && /AI provider|API key/i.test(String(result.error))) result.hint = AI_ANALYSIS_409_HINT;
  return result;
}

/** Turn API/auth failures into small error objects instead of protocol errors. */
export function safe<A extends unknown[]>(fn: (...args: A) => Promise<Dict>): (...args: A) => Promise<Dict> {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (e) {
      const result = errorResult(e);
      if (result === null) throw e;
      return result;
    }
  };
}

export const whoami = safe(async (): Promise<Dict> => {
  const settings = await client.get("/settings");
  const organization = activeOrganization();
  let organizationName: string | null = null;
  if (organization) {
    try {
      organizationName = organizationLabel(await client.get(`/organizations/${organization}`)) ?? null;
    } catch (e) {
      if (!(e instanceof HttpStatusError)) throw e;
    }
  }
  return {
    profile: session().profile,
    endpoint: client.baseUrl,
    name: (settings.profile ?? {}).name ?? null,
    email: (settings.profile ?? {}).email ?? null,
    organization,
    organization_name: organizationName,
    notify_email: (settings.notify ?? {}).email ?? null,
    github_pat_configured: ((settings.github ?? {}).token ?? {}).configured ?? null,
  };
});

const PLAYBOOKS_FIELDS = ["provider", "budget"];
const OPENROUTER_FIELDS = [
  "source",
  "connected_at",
  "state",
  "label",
  "limit",
  "limit_remaining",
  "usage",
  "expires_at",
];

const pick = (dict: Dict, fields: string[]): Dict =>
  Object.fromEntries(fields.filter((field) => field in dict).map((field) => [field, dict[field]]));

/** Settings as the tools show them: which secrets are stored, never their values. */
function shapeSettings(settings: Dict): Dict {
  const ai = settings.ai ?? {};
  const provider: string | null = ai.provider ?? null;
  const withKey = Object.entries<Dict>(ai.credentials ?? {})
    .filter(([, status]) => status?.configured)
    .map(([name]) => name);
  const githubPat = Boolean(settings.github?.token?.configured);
  const aiReady = provider !== null && withKey.includes(provider);

  const result: Dict = {
    name: settings.profile?.name ?? null,
    github_pat_configured: githubPat,
    ai: {
      provider,
      model_id: ai.model_id ?? null,
      credentials_configured: withKey,
      ready: aiReady,
      models: ai.models ?? {},
      // Defaults of official playbooks that call an LLM through Satori's proxy
      playbooks: ai.playbooks ? pick(ai.playbooks, PLAYBOOKS_FIELDS) : null,
      // The OpenRouter key's status as OpenRouter reports it; only these fields, so a key never shows
      openrouter: ai.openrouter ? pick(ai.openrouter, OPENROUTER_FIELDS) : null,
    },
    notify: settings.notify ?? {},
    automatically_open_fix_prs: settings.automation?.automatically_open_fix_prs ?? null,
    settings_url: SETTINGS_URL,
  };

  const missing: string[] = [];
  if (!aiReady) {
    missing.push(
      provider === null
        ? "no AI provider is selected (AI analysis and AI fixes are refused)"
        : provider === "openrouter"
          ? "OpenRouter is the AI provider but is not connected (AI analysis and AI fixes are refused; connect it with connect_openrouter)"
          : `no API key is stored for the AI provider ${provider} (AI analysis and AI fixes are refused)`,
    );
  }
  if (!githubPat) missing.push("no GitHub PAT is stored (publishing advisories and issues is refused)");
  const hints: string[] = [];
  if (missing.length) {
    hints.push(
      `Missing: ${missing.join("; ")}. The user sets them at settings_url, or gives you the values for update_settings.`,
    );
  }
  if (ai.openrouter?.state === "rejected") hints.push(OPENROUTER_REJECTED_HINT);
  if (hints.length) result.hint = hints.join(" ");
  return result;
}

export const getSettings = safe(async (): Promise<Dict> => shapeSettings(await client.get("/settings")));

export const AI_PROVIDERS = ["anthropic", "openai", "openrouter"];

export const OPENROUTER_REVOKE_URL = "https://openrouter.ai/settings/keys";

export const OPENROUTER_REJECTED_HINT =
  "OpenRouter refuses the connected key (revoked or expired): connect again with connect_openrouter.";

export const PLAYBOOKS_BUDGET_MAX = 1000;

export interface UpdateSettingsArgs {
  github_token?: string | null;
  ai_provider?: string | null;
  ai_model_id?: string | null;
  ai_api_keys?: Record<string, string | null> | null;
  notify?: Record<string, string | null> | null;
  name?: string | null;
  automatically_open_fix_prs?: boolean | null;
  ai_playbooks_provider?: string | null;
  ai_playbooks_budget?: number | null;
}

/** null clears a setting and a missing argument leaves it alone, so the two are told apart here. */
export const updateSettings = safe(async (args: UpdateSettingsArgs = {}): Promise<Dict> => {
  const body: Dict = {};
  if (args.github_token !== undefined) body.github = { token: args.github_token };
  if (args.name !== undefined) body.profile = { name: args.name };
  if (args.notify) body.notify = args.notify;
  if (typeof args.automatically_open_fix_prs === "boolean") {
    body.automation = { automatically_open_fix_prs: args.automatically_open_fix_prs };
  }

  const ai: Dict = {};
  if (args.ai_api_keys) {
    const unknown = Object.keys(args.ai_api_keys).find((provider) => !AI_PROVIDERS.includes(provider));
    if (unknown) return oneOf("ai_api_keys provider", AI_PROVIDERS);
    ai.credentials = args.ai_api_keys;
  }
  const playbooks: Dict = {};
  if (args.ai_playbooks_provider !== undefined) playbooks.provider = args.ai_playbooks_provider;
  if (args.ai_playbooks_budget !== undefined) {
    const budget = args.ai_playbooks_budget;
    if (budget !== null && !(Number.isFinite(budget) && budget > 0 && budget <= PLAYBOOKS_BUDGET_MAX)) {
      return { error: `ai_playbooks_budget must be more than 0 and at most ${PLAYBOOKS_BUDGET_MAX} (USD per execution).` };
    }
    playbooks.budget = budget;
  }
  if (Object.keys(playbooks).length) ai.playbooks = playbooks;
  if (args.ai_provider === null) {
    if (args.ai_model_id) return { error: "ai_model_id needs an ai_provider." };
    ai.provider = null;
  } else if (args.ai_provider !== undefined || args.ai_model_id) {
    // The API takes the provider and its model together
    const current = (await client.get("/settings")).ai ?? {};
    const provider = args.ai_provider ?? current.provider;
    if (!provider) return { error: "Select a provider first: pass ai_provider with ai_model_id." };
    if (!AI_PROVIDERS.includes(provider)) return oneOf("ai_provider", AI_PROVIDERS);
    const models: string[] = current.models?.[provider] ?? [];
    const model = args.ai_model_id ?? (models.includes(current.model_id) ? current.model_id : models[0]);
    if (!model) return { error: `No models available for provider ${provider}.` };
    ai.provider = provider;
    ai.model_id = model;
  }
  if (Object.keys(ai).length) body.ai = ai;

  if (!Object.keys(body).length) return { error: "Nothing to change: pass at least one setting." };
  return shapeSettings(await client.patch("/settings", body));
});

/** OpenRouter's consent page; after consent OpenRouter returns the browser to the dashboard, which stores the key. */
export const connectOpenrouter = safe(async (): Promise<Dict> => {
  const { url } = await client.post<Dict>("/settings/ai/openrouter/authorize", {});
  return {
    url,
    hint:
      "Ask the user to open this URL in their browser and approve Satori on OpenRouter (it expires in 10 minutes). " +
      "OpenRouter returns them to the Satori dashboard, which finishes the connection; get_settings then shows " +
      "ai.openrouter. AI analysis and fixes use OpenRouter only once ai_provider is openrouter (update_settings). " +
      `The key can be revoked at ${OPENROUTER_REVOKE_URL}.`,
  };
});

/** `dropInputs`: top-level inputs the job passes as parameters, see bundle.dropRootInputs. */
export async function bundleSource(
  playbookPath?: string | null,
  playbookYaml?: string | null,
  playbookUri?: string | null,
  dropInputs: readonly string[] = [],
): Promise<string> {
  if ([playbookPath, playbookYaml, playbookUri].filter(Boolean).length !== 1) {
    throw new SatoriError("Provide exactly one of playbook_path, playbook_yaml or playbook_uri.");
  }

  if (playbookUri) {
    if (!playbookUri.startsWith("satori://")) {
      throw new SatoriError(
        "playbook_uri must be a catalog URI like satori://code/python/pyspector_v2.yml (see list_playbooks).",
      );
    }
    return playbookUri;
  }

  let bundle: Uint8Array;
  if (playbookYaml) {
    const tmp = mkdtempSync(join(tmpdir(), "satori-playbook-"));
    try {
      const path = join(tmp, ".satori.yml");
      writeFileSync(path, playbookYaml);
      bundle = makeBundle(path, dropInputs);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  } else {
    const path = expandUser(playbookPath!);
    if (!isFile(path) || ![".yml", ".yaml"].includes(extname(path))) {
      throw new SatoriError(`playbook_path must be an existing .yml file: ${playbookPath}`);
    }
    bundle = makeBundle(path, dropInputs);
  }
  return uploadBundle(bundle);
}

/** The job's first `quantity` executions, oldest first; fewer when they don't show up in time. */
async function jobExecutionIds(jobId: string, quantity = 1, attempts = 15): Promise<string[]> {
  let ids: string[] = [];
  for (let i = 0; i < attempts; i++) {
    const { items } = await client.get("/executions", { job_id: jobId, quantity, order: "ASC" });
    ids = items.map((item: Dict) => item.id);
    if (ids.length >= quantity) break;
    await deps.sleep(1000);
  }
  return ids;
}

export interface ContainerSettingsArgs {
  cpu?: number | null;
  memory?: number | null;
  storage?: number | null;
  image?: string | null;
  os?: string | null;
  environment_variables?: Record<string, string> | null;
}

/** The settings the caller gave; the API fills in the rest, so an empty object is not sent. */
function containerSettings(args: ContainerSettingsArgs): Dict | null {
  const { cpu, memory, storage, image, os, environment_variables } = args;
  const given = Object.entries({ cpu, memory, storage, image, os, environment_variables }).filter(
    ([, value]) => value !== null && value !== undefined,
  );
  return given.length ? Object.fromEntries(given) : null;
}

/** Like the CLI's --data-file: each non-empty line of a file is one more value of its parameter. */
function withParameterFiles(
  parameters: Record<string, string[]>,
  files: Record<string, string>,
): Record<string, string[]> {
  const merged = Object.fromEntries(Object.entries(parameters).map(([name, values]) => [name, [...values]]));
  for (const [name, given] of Object.entries(files)) {
    const path = expandUser(given);
    if (!isFile(path)) throw new SatoriError(`parameter_files.${name}: file not found: ${given}`);
    const lines = readFileSync(path, "utf-8")
      .split("\n")
      .map((line) => line.replace(/\r$/, ""))
      .filter(Boolean);
    (merged[name] ??= []).push(...lines);
  }
  return merged;
}

export async function executionSummary(executionId: string): Promise<Dict> {
  const execution = await client.get(`/executions/${executionId}`);
  return shaping.summarizeExecution(execution, reportUrl(executionId));
}

export interface RecommendArgs {
  directory?: string | null;
  prefs?: Dict | null;
}

export const recommendPlaybook = safe(async ({ directory, prefs }: RecommendArgs = {}): Promise<Dict> => {
  const given = expandUser(directory || ".");
  if (!isDir(given)) return { error: `directory must be an existing directory: ${directory}` };
  const root = resolve(given);

  const readIfFile = (path: string) => (isFile(path) ? readFileSync(path, "utf-8") : null);
  const llmText = readIfFile(join(root, recommend.LLM_PLAYBOOK));
  const ciText = readIfFile(join(root, recommend.CI_PLAYBOOK));

  // Prefer .satori-llm.yml; fall back to a legacy recommended .satori.yml for migrate.
  const legacyCi = llmText === null && ciText !== null && recommend.hasRecommendedHeader(ciText);
  const existingLlm = llmText !== null ? llmText : legacyCi ? ciText : null;
  const previous = existingLlm ? recommend.parseHeader(existingLlm) : null;

  const profile = recommend.detect(root);
  const rec = recommend.build(profile, prefs ?? null, previous);

  const result: Dict = {
    language: profile.language,
    package_manager: profile.manager,
    rules_version: rec.rulesVersion,
    checks: rec.checks.map(({ id, category, command, blocking, why }) => ({ id, category, command, blocking, why })),
    questions: rec.questions,
    prefs: rec.prefsUsed,
    notes: rec.notes,
    llm_playbook: recommend.LLM_PLAYBOOK,
    ci_playbook: recommend.CI_PLAYBOOK,
  };

  const hintParts: string[] = [];
  if (existingLlm === null) {
    result.playbook_yaml = shaping.clip(rec.yaml, shaping.MAX_PLAYBOOK_CHARS);
    hintParts.push(
      `Write playbook_yaml to ${recommend.LLM_PLAYBOOK} with the user's approval ` +
        "(no install section — quality checks only), " +
        `then run_local(playbook_path=${pyRepr(recommend.LLM_PLAYBOOK)}). ` +
        "If a check fails because a tool or deps are missing, install on the host and re-run; " +
        `do not add install: to ${recommend.LLM_PLAYBOOK}.`,
    );
  } else {
    result.existing = true;
    result.changes = recommend.diffExisting(existingLlm, rec);
    result.header = rec.header;
    if (legacyCi) {
      result.migrate_from_ci = true;
      hintParts.push(
        `Move the recommended content out of ${recommend.CI_PLAYBOOK} into ` +
          `${recommend.LLM_PLAYBOOK}: merge \`changes\`, set the \`# satori:recommended\` ` +
          "header line to `header`, drop any top-level install from the LLM file " +
          "(put install on CI instead), with the user's approval.",
      );
    } else {
      hintParts.push(
        `Merge \`changes\` into ${recommend.LLM_PLAYBOOK} and replace its ` +
          "`# satori:recommended` header line with `header` (add it if missing), " +
          "with the user's approval. Keep install out of the LLM playbook " +
          "(see `move_install_to_ci` if present).",
      );
    }
  }

  if (ciText === null) {
    result.ci_playbook_yaml = recommend.ciImporterYaml(rec.install, recommend.projectName(profile));
    hintParts.push(
      `Also write ci_playbook_yaml to ${recommend.CI_PLAYBOOK} ` +
        "(install for CI + imports the LLM file).",
    );
  } else if (!recommend.ciImportsLlm(ciText)) {
    result.needs_ci_import = true;
    result.ci_import_yaml = recommend.ciImporterYaml();
    const missingInstall = recommend.ciInstallMissing(ciText, rec.install);
    if (missingInstall.length) result.ci_install_missing = missingInstall;
    hintParts.push(
      `Add \`import: - ${recommend.LLM_IMPORT}\` to ${recommend.CI_PLAYBOOK} ` +
        "(see ci_import_yaml); do not overwrite existing CI checks." +
        (missingInstall.length
          ? " Merge `ci_install_missing` into CI install carefully if needed."
          : ""),
    );
  } else if (rec.install.length) {
    const missingInstall = recommend.ciInstallMissing(ciText, rec.install);
    if (missingInstall.length) {
      result.ci_install_missing = missingInstall;
      hintParts.push(
        `Merge \`ci_install_missing\` into ${recommend.CI_PLAYBOOK} install ` +
          "(CI only; keep install out of the LLM playbook).",
      );
    }
  }

  if (rec.questions.length) {
    hintParts.push("Ask the user the `questions` first and call again with `prefs`; defaults were applied meanwhile.");
  }
  result.hint = hintParts.join(" ");
  return result;
});

export interface PlaybookSourceArgs {
  playbook_path?: string | null;
  playbook_yaml?: string | null;
  playbook_uri?: string | null;
}

export interface NotifyRule {
  to: string;
  result?: "pass" | "fail" | null;
  severity?: string[] | null;
  watch?: string[] | null;
}

export interface RunPlaybookArgs
  extends PlaybookSourceArgs,
    Pick<ContainerSettingsArgs, "cpu" | "memory" | "image" | "environment_variables"> {
  repository?: string | null;
  parameters?: Record<string, string[]> | null;
  parameter_files?: Record<string, string> | null;
  secrets?: Record<string, string> | null;
  regions?: string[] | null;
  tags?: Record<string, string> | null;
  timeout?: number | null;
  expire?: string | null;
  notify?: NotifyRule[] | null;
  visibility?: string | null;
  count?: number;
  delete_report?: boolean;
  delete_output?: boolean;
  wait?: boolean;
  wait_seconds?: number;
}

export const runPlaybook = safe(async (args: RunPlaybookArgs = {}): Promise<Dict> => {
  const { wait = true, wait_seconds: waitSeconds = 120, count = 1 } = args;
  const visibility = (args.visibility ?? "PRIVATE").toUpperCase();
  if (!VISIBILITIES.includes(visibility)) return oneOf("visibility", VISIBILITIES);
  if (count < 1) return { error: "count must be at least 1." };
  const parameters = withParameterFiles(args.parameters || {}, args.parameter_files || {});

  const source = await bundleSource(args.playbook_path, args.playbook_yaml, args.playbook_uri);
  const settings = playbookSettings(args);
  const body: Dict = {
    playbook_source: source,
    parameters,
    secrets: args.secrets || {},
    regions: args.regions || [],
    count,
    save_report: !args.delete_report,
    save_output: !args.delete_output,
    repository: args.repository ?? null,
    visibility,
    tags: args.tags || {},
    execution_timeout: args.timeout ?? playbookTimeout(settings),
    expire: args.expire ?? null,
    // null keeps the playbook's own settings.notify, a list replaces it
    notify: args.notify?.length ? args.notify : null,
  };
  const container = containerSettings(args);
  if (container) body.container_settings = container;
  const run = await client.post("/jobs/runs", body);
  const jobId = run.id;
  const result: Dict = { job_id: jobId, status: run.status ?? null, playbook_source: source };
  const schedule = monitorExpression(settings);
  if (schedule) {
    result.monitor_hint = `The playbook has a schedule (${schedule}); this ran it once. Use create_monitor to schedule it.`;
  }

  const executionIds = await jobExecutionIds(jobId, Math.min(count, MAX_RUN_EXECUTION_IDS));
  const executionId = executionIds[0] ?? null;
  result.execution_id = executionId;
  if (count > 1) result.execution_ids = executionIds;
  if (executionId) result.report_url = reportUrl(executionId);

  if (!wait || executionId === null) {
    result.hint = "Call get_execution(execution_id) to check progress, or stop_execution(execution_id) to cancel.";
    return result;
  }

  const deadline = deps.now() + clamp(waitSeconds, 0, 600) * 1000;
  let status = result.status;
  while (!["FINISHED", "CANCELED"].includes(status) && deps.now() < deadline) {
    await deps.sleep(2000);
    status = (await client.get(`/jobs/${jobId}`)).status;
  }
  result.status = status;

  if (["FINISHED", "CANCELED"].includes(status)) {
    result.execution = await executionSummary(executionId);
  } else {
    result.hint = `Still ${status} after ${waitSeconds}s. Call get_execution(execution_id) later.`;
  }
  return result;
});

/** The playbook's `settings`, read from playbook_yaml or playbook_path; `{}` for a catalog URI or bad YAML. */
function playbookSettings({ playbook_yaml: yaml, playbook_path: path }: PlaybookSourceArgs): Dict {
  let text: string | null = yaml ?? null;
  if (text === null && path && isFile(expandUser(path))) text = readFileSync(expandUser(path), "utf-8");
  if (text === null) return {};
  try {
    const settings = (parseYaml(text) ?? {}).settings;
    return shaping.isDict(settings) ? settings : {};
  } catch {
    return {};
  }
}

/** The playbook's `settings.timeout` in seconds, the run's timeout when none is given. */
function playbookTimeout(settings: Dict): number | null {
  const timeout = Number(settings.timeout ?? NaN);
  return Number.isInteger(timeout) ? timeout : null;
}

/** Like the CLI's `monitor_expression`: settings.monitor as is, else rate(...) or cron(...). */
export function monitorExpression(settings: Dict): string | null {
  if (settings.monitor) return String(settings.monitor);
  if (settings.rate) return `rate(${settings.rate})`;
  if (settings.cron) return `cron(${settings.cron})`;
  return null;
}

export interface CreateMonitorArgs
  extends PlaybookSourceArgs,
    Pick<ContainerSettingsArgs, "cpu" | "memory" | "image" | "environment_variables"> {
  expression?: string | null;
  parameters?: Record<string, string[]> | null;
  secrets?: Record<string, string> | null;
  regions?: string[] | null;
  tags?: Record<string, string> | null;
  timeout?: number | null;
  visibility?: string | null;
}

export const createMonitor = safe(async (args: CreateMonitorArgs): Promise<Dict> => {
  const settings = playbookSettings(args);
  const expression = args.expression || monitorExpression(settings);
  if (!expression) {
    return {
      error:
        "No schedule: pass expression (e.g. rate(1 hour), cron(0 3 * * *)) or set settings.cron/rate in the playbook.",
    };
  }
  const visibility = (args.visibility ?? "PRIVATE").toUpperCase();
  if (!VISIBILITIES.includes(visibility)) return oneOf("visibility", VISIBILITIES);

  const source = await bundleSource(args.playbook_path, args.playbook_yaml, args.playbook_uri);
  const body: Dict = {
    playbook_source: source,
    expression,
    parameters: args.parameters || {},
    secrets: args.secrets || {},
    regions: args.regions || [],
    visibility,
    with_files: false,
    tags: args.tags || {},
    execution_timeout: args.timeout ?? playbookTimeout(settings),
  };
  const container = containerSettings(args);
  if (container) body.container_settings = container;
  const monitor = await client.post("/jobs/monitors", body);
  return {
    ...shaping.summarizeJob(monitor),
    hint: "Runs on its schedule (UTC). See its reports with list_executions(job_id=...); delete them with clean_monitor.",
  };
});

export interface RunLocalArgs extends PlaybookSourceArgs {
  repository?: string | null;
  directory?: string | null;
  parameters?: Record<string, string[]> | null;
  run?: string[] | null;
  changed?: boolean;
  since?: string | null;
  tags?: Record<string, string> | null;
  visibility?: string | null;
  timeout_seconds?: number;
}

export const runLocal = safe(async (args: RunLocalArgs = {}): Promise<Dict> => {
  const { repository, directory, timeout_seconds: timeoutSeconds = LOCAL_DEFAULT_TIMEOUT } = args;
  if (repository && directory) return { error: "Provide only one of repository or directory." };
  if (repository && repository.endsWith("/*")) return { error: "wildcard is not supported on local" };
  if (repository && !isGithubRepo(repository)) return { error: "repository must be 'owner/repo'." };
  if (directory && !isDir(expandUser(directory))) {
    return { error: `directory must be an existing directory: ${directory}` };
  }
  const visibility = (args.visibility ?? "PRIVATE").toUpperCase();
  if (!VISIBILITIES.includes(visibility)) return oneOf("visibility", VISIBILITIES);
  const changed = Boolean(args.changed || args.since);
  if (changed && repository) {
    return { error: "changed runs on a local checkout; a repository clone has no changes. Use directory." };
  }

  let parameters = args.parameters || {};
  let scope: ChangedScope | null = null;
  let dropInputs: readonly string[] = [];
  if (changed) {
    scope = await deps.changedScope(requireGit(), directory ? expandUser(directory) : ".", args.since || "HEAD");
    if (scope.mode === "changed") {
      // Explicit parameters win over the detected ones.
      parameters = { ...scopeParameters(scope), ...parameters };
      dropInputs = CHANGED_INPUTS;
    }
  }

  const source = await bundleSource(args.playbook_path, args.playbook_yaml, args.playbook_uri, dropInputs);
  const timeout = clamp(timeoutSeconds, 1, LOCAL_MAX_TIMEOUT);

  let cloneTmpdir: string | null = null;
  let outcome;
  try {
    let workdir = directory ? expandUser(directory) : undefined;
    if (repository) {
      const git = requireGit();
      cloneTmpdir = mkdtempSync(join(tmpdir(), "satori-local-"));
      workdir = await cloneRepo(git, repository, cloneTmpdir);
    }
    outcome = await deps.runLocalJob(source, {
      parameters,
      tags: args.tags || {},
      visibility,
      // `repository` names it; otherwise it is the checkout the commands run in.
      repository: repository || (await deps.originRepository(workdir)),
      workdir,
      run: args.run ?? [],
      timeout,
      needsReport: true,
    });
  } finally {
    if (cloneTmpdir !== null) rmSync(cloneTmpdir, { recursive: true, force: true });
  }

  const result: Dict = {
    job_id: outcome.job.id,
    status: outcome.timedOut ? "CANCELED" : "FINISHED",
    playbook_source: source,
    execution_id: outcome.executionId,
  };
  if (scope) {
    result.scope = {
      mode: scope.mode,
      since: scope.since,
      files: scope.files.slice(0, 50),
      files_count: scope.files.length,
      ...(scope.reason ? { reason: scope.reason } : {}),
    };
  }
  if (outcome.timedOut) result.timed_out = true;
  if (outcome.executionId === null) {
    result.hint =
      "Results were uploaded but no execution appeared yet; call get_job(job_id) or list_executions(job_id=...) later.";
    return result;
  }

  result.report_url = reportUrl(outcome.executionId);
  result.execution = await executionSummary(outcome.executionId);
  result.hint =
    "Call get_execution_output(execution_id, test=...) for logs and list_findings(execution_id=...) for findings.";
  return result;
});

export const getExecution = safe(async ({ execution_id }: { execution_id: string }) =>
  executionSummary(execution_id),
);

export interface ListExecutionsArgs {
  job_id?: string | null;
  status?: string[] | null;
  report_status?: string | null;
  job_type?: string | null;
  from_?: string | null;
  to?: string | null;
  q?: string | null;
  visibility?: string | null;
  severity?: number | null;
  playbook?: string | null;
  tags?: string[] | null;
  id_gt?: string | null;
  id_lt?: string | null;
  global_?: boolean;
  order?: string | null;
  quantity?: number;
  page?: number;
}

export const listExecutions = safe(async (args: ListExecutionsArgs = {}): Promise<Dict> => {
  const { report_status: reportStatus, job_type: jobType, from_: from, to, severity, page = 1 } = args;
  const visibility = args.visibility ? args.visibility.toUpperCase() : null;
  const order = args.order ? args.order.toUpperCase() : null;
  if (reportStatus && !REPORT_STATUSES.includes(reportStatus)) return oneOf("report_status", REPORT_STATUSES);
  if (jobType && !JOB_TYPES.includes(jobType)) return oneOf("job_type", JOB_TYPES);
  if (visibility && !VISIBILITIES.includes(visibility)) return oneOf("visibility", VISIBILITIES);
  if (severity !== null && severity !== undefined && (severity < 0 || severity > 5)) {
    return { error: "severity must be an int 0-5." };
  }
  if (order && !ORDERS.includes(order)) return oneOf("order", ORDERS);
  if (from && to && from >= to) return { error: "from_ must be earlier than to." };

  const quantity = clamp(args.quantity ?? 25, 1, 25);
  const params: Dict = { quantity, page, order: order || "DESC" };
  const optional: Dict = {
    job_id: args.job_id,
    status: args.status,
    report_status: reportStatus,
    job_type: jobType,
    from,
    to,
    q: args.q,
    visibility,
    severity,
    playbook: args.playbook,
    tags: args.tags,
    id_gt: args.id_gt,
    id_lt: args.id_lt,
  };
  for (const [k, v] of Object.entries(optional)) {
    if (v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)) params[k] = v;
  }
  if (args.global_) params.global = true;
  const data = await client.get("/executions", params);
  return shaping.paged(
    data.items.map((e: Dict) => shaping.summarizeExecutionRow(e, reportUrl(e.id))),
    data.total,
    page,
    quantity,
  );
});

export const stopExecution = safe(async ({ execution_id: id }: { execution_id: string }): Promise<Dict> => {
  const status = (await client.get(`/executions/${id}`)).status ?? null;
  if (status !== "RUNNING") {
    return { execution_id: id, status, stopped: false, hint: "Only RUNNING executions can be stopped." };
  }
  await client.patch(`/executions/${id}`, { status: "CANCELED" });
  return { execution_id: id, stopped: true, hint: "Cancellation is asynchronous; call get_execution to confirm." };
});

export const updateExecutionVisibility = safe(
  async ({ execution_id: id, visibility }: { execution_id: string; visibility: string }): Promise<Dict> => {
    visibility = visibility.toUpperCase();
    if (!REPORT_VISIBILITIES.includes(visibility)) return oneOf("visibility", REPORT_VISIBILITIES);
    // API returns 200 with an empty body.
    await client.request("PATCH", `/executions/${id}`, { json: { visibility } });
    return { execution_id: id, visibility };
  },
);

export const deleteExecution = safe(async ({ execution_id: id }: { execution_id: string }): Promise<Dict> => {
  const status = (await client.get(`/executions/${id}`)).status ?? null;
  if (status === "RUNNING") {
    return {
      execution_id: id,
      status,
      deleted: false,
      hint: "RUNNING executions cannot be deleted — stop_execution first, then delete.",
    };
  }
  await client.delete(`/executions/${id}`);
  return { execution_id: id, deleted: true };
});

export const deleteExecutions = safe(
  async ({ execution_ids: ids }: { execution_ids: string[] }): Promise<Dict> => {
    if (!ids.length) return { deleted: 0, hint: "No execution ids provided." };
    if (ids.length > MAX_DELETE_EXECUTIONS) {
      return { error: `execution_ids exceeds max ${MAX_DELETE_EXECUTIONS}.` };
    }
    await client.request("POST", "/executions/delete", { json: ids });
    return {
      deleted: ids.length,
      hint: "RUNNING executions in the list are skipped by the API.",
    };
  },
);

export const getExecutionPlaybook = safe(async ({ execution_id: id }: { execution_id: string }): Promise<Dict> => {
  const text = await client.getText(`/executions/${id}/playbook`);
  return {
    execution_id: id,
    yaml: shaping.clip(text, shaping.MAX_PLAYBOOK_CHARS),
    truncated: text.length > shaping.MAX_PLAYBOOK_CHARS,
  };
});

export interface GetExecutionOutputArgs {
  execution_id: string;
  test?: string | null;
  stream?: string;
  tail_lines?: number;
  offset_from_end?: number;
}

export const getExecutionOutput = safe(async (args: GetExecutionOutputArgs): Promise<Dict> => {
  const { execution_id: id, test, tail_lines: tail = 100, offset_from_end: offset = 0 } = args;
  let stream = args.stream ?? "stdout";
  const streams: readonly string[] = shaping.OUTPUT_STREAMS;
  if (!streams.includes(stream)) return oneOf("stream", [...streams]);

  const outputs = await deps.loadExecutionOutputs(id);
  if (!test) {
    return {
      execution_id: id,
      tests: shaping.outputIndex(outputs),
      hint: "Call again with `test` set to one of these paths to read its output.",
    };
  }

  const normalized = test.replace(/:/g, ".");
  let path = normalized;
  const dot = normalized.lastIndexOf(".");
  const suffix = dot === -1 ? normalized : normalized.slice(dot + 1);
  if (streams.includes(suffix)) {
    stream = suffix;
    path = dot === -1 ? "" : normalized.slice(0, dot);
  }
  const selected = runTestFilter(
    [path],
    outputs.map((o) => ({ ...o })),
  );
  if (!selected.length) {
    return { error: `No test matches ${pyRepr(test)}.`, tests: shaping.outputIndex(outputs) };
  }

  const picked = selected[0];
  const text = String((picked.output ?? {})[stream] || "");
  return { ...shaping.tailLines(text, tail, offset), execution_id: id, path: picked.path, stream };
});

export interface ListFindingsArgs {
  execution_id?: string | null;
  severity?: (number | string)[] | null;
  status?: string | null;
  exploitability?: string | null;
  source?: string | null;
  order?: string | null;
  reported?: boolean | null;
  public_repository?: boolean | null;
  quantity?: number;
  page?: number;
}

export const listFindings = safe(async (args: ListFindingsArgs = {}): Promise<Dict> => {
  const { page = 1 } = args;
  const status = args.status ? args.status.toUpperCase() : null;
  const exploitability = args.exploitability ? args.exploitability.toUpperCase() : null;
  if (exploitability && !EXPLOITABILITY_VALUES.includes(exploitability)) {
    return oneOf("exploitability", EXPLOITABILITY_VALUES);
  }
  const source = args.source ? args.source.toUpperCase() : null;
  const order = args.order ? args.order.toUpperCase() : null;
  if (status && !FINDING_STATUSES.includes(status)) return oneOf("status", FINDING_STATUSES);
  if (source && !FINDING_SOURCES.includes(source)) return oneOf("source", FINDING_SOURCES);
  if (order && !ORDERS.includes(order)) return oneOf("order", ORDERS);
  let severities: number[] | null = null;
  if (args.severity && args.severity.length) {
    const normalized = normalizeSeverities(args.severity);
    if (typeof normalized === "string") return { error: normalized };
    severities = normalized;
  }
  const quantity = clamp(args.quantity ?? 25, 1, 25);
  const params: Dict = { quantity, page };
  if (args.execution_id !== null && args.execution_id !== undefined) params.execution_id = args.execution_id;
  if (severities && severities.length) params.severity = severities;
  if (status) params.status = status;
  if (exploitability) params.exploitability = exploitability;
  if (source) params.source = source;
  if (order) params.order = order;
  if (typeof args.reported === "boolean") params.reported = args.reported;
  if (typeof args.public_repository === "boolean") params.public_repository = args.public_repository;
  const data = await client.get("/findings", params);
  const items = data.items.map((finding: Dict) => ({
    ...shaping.summarizeFinding(finding),
    repository: finding.repository ?? null,
    // A draft has no external_id yet
    reported: ((finding.external_issues as Dict[] | undefined) ?? []).some((issue) => issue.external_id != null),
  }));
  return shaping.paged(items, data.total, page, quantity);
});

export const getFinding = safe(
  async ({ finding_id: id, include_timeline = true }: { finding_id: string; include_timeline?: boolean }) => {
    const result = shaping.detailFinding(await client.get(`/findings/${id}`));
    if (include_timeline) Object.assign(result, shaping.summarizeTimeline(await client.get(`/findings/${id}/timeline`)));
    return result;
  },
);

export const getFindingTimeline = safe(async ({ finding_id: id }: { finding_id: string }) =>
  shaping.summarizeTimeline(await client.get(`/findings/${id}/timeline`)),
);

export const updateFindingStatus = safe(
  async ({ finding_id: id, status, comment }: { finding_id: string; status: string; comment?: string | null }) => {
    status = status.toUpperCase();
    if (!FINDING_STATUSES.includes(status)) return oneOf("status", FINDING_STATUSES);
    if (comment !== null && comment !== undefined && comment.length > shaping.MAX_COMMENT_CHARS) {
      return { error: `comment exceeds ${shaping.MAX_COMMENT_CHARS} characters.` };
    }

    const updated = await client.patch(`/findings/${id}`, { status });
    const result: Dict = { id, status: updated.status ?? status };
    if (comment) {
      try {
        result.comment_id = (await client.post(`/findings/${id}/comments`, { body: comment })).id;
      } catch (e) {
        if (!(e instanceof HttpStatusError)) throw e;
        result.comment_error = shaping.clip(e.text, 500);
      }
    }
    return result;
  },
);

export interface UpdateFindingArgs {
  finding_id: string;
  status?: string | null;
  severity?: number | null;
  assignee_id?: number | null;
  exploitability?: string | null;
  exploitability_reason?: string | null;
}

export const updateFinding = safe(async (args: UpdateFindingArgs): Promise<Dict> => {
  const { finding_id: id } = args;
  const body: Dict = {};

  if (args.status !== undefined && args.status !== null) {
    const status = args.status.toUpperCase();
    if (!FINDING_STATUSES.includes(status)) return oneOf("status", FINDING_STATUSES);
    body.status = status;
  }
  if (args.severity !== undefined) {
    if (args.severity !== null && (args.severity < 0 || args.severity > 5 || !Number.isInteger(args.severity))) {
      return { error: "severity must be an int 0-5, or null to clear." };
    }
    body.severity = args.severity;
  }
  if (args.assignee_id !== undefined) {
    if (args.assignee_id !== null && !Number.isInteger(args.assignee_id)) {
      return { error: "assignee_id must be an int, or null to clear." };
    }
    body.assignee_id = args.assignee_id;
  }
  const reason = (args.exploitability_reason ?? "").trim();
  if (args.exploitability !== undefined && args.exploitability !== null) {
    const exploitability = args.exploitability.toUpperCase();
    if (!EXPLOITABILITY_VALUES.includes(exploitability)) return oneOf("exploitability", EXPLOITABILITY_VALUES);
    if (exploitability !== "UNKNOWN" && !reason) {
      return { error: "exploitability_reason is required unless exploitability is UNKNOWN." };
    }
    body.exploitability = exploitability;
    body.exploitability_reason = reason || null;
  } else if (reason) {
    return { error: "exploitability_reason requires exploitability." };
  }
  if (!Object.keys(body).length) {
    return { error: "Provide at least one of status, severity, assignee_id or exploitability." };
  }

  const updated = await client.patch(`/findings/${id}`, body);
  return shaping.detailFinding(updated);
});

export interface ListFindingEventsArgs {
  execution_id: string;
  quantity?: number;
  page?: number;
  order?: string | null;
}

export const listFindingEvents = safe(async (args: ListFindingEventsArgs): Promise<Dict> => {
  const { execution_id, page = 1 } = args;
  let order = args.order ? args.order.toUpperCase() : null;
  if (order && !ORDERS.includes(order)) return oneOf("order", ORDERS);
  const quantity = clamp(args.quantity ?? 25, 1, 25);
  const params: Dict = { execution_id, quantity, page };
  if (order) params.order = order;
  const data = await client.get("/findings/events", params);
  return shaping.paged(
    (data.items ?? []).map(shaping.summarizeFindingEvent),
    data.total,
    page,
    quantity,
  );
});

export const addFindingComment = safe(async ({ finding_id: id, body }: { finding_id: string; body: string }) => {
  if (!body || !body.trim()) return { error: "body must be a non-empty comment." };
  if (body.length > shaping.MAX_COMMENT_CHARS) {
    return { error: `comment exceeds ${shaping.MAX_COMMENT_CHARS} characters.` };
  }
  const comment = await client.post(`/findings/${id}/comments`, { body });
  return { finding_id: id, comment_id: comment.id };
});

export const editFindingComment = safe(
  async ({
    finding_id: id,
    comment_id,
    body,
  }: {
    finding_id: string;
    comment_id: number;
    body: string;
  }): Promise<Dict> => {
    if (!body || !body.trim()) return { error: "body must be a non-empty comment." };
    if (body.length > shaping.MAX_COMMENT_CHARS) {
      return { error: `comment exceeds ${shaping.MAX_COMMENT_CHARS} characters.` };
    }
    const comment = await client.patch(`/findings/${id}/comments/${comment_id}`, { body });
    return {
      finding_id: id,
      comment_id: comment.id ?? comment_id,
      edited_at: comment.edited_at ?? null,
    };
  },
);

export const deleteFindingComment = safe(
  async ({ finding_id: id, comment_id }: { finding_id: string; comment_id: number }): Promise<Dict> => {
    await client.delete(`/findings/${id}/comments/${comment_id}`);
    return { finding_id: id, comment_id, deleted: true };
  },
);

function shapeAiAnalysis(analysis: Dict): Dict {
  return shaping.summarizeAiAnalysis(analysis);
}

/** POST a finding's AI job (`ai-analysis` or `fix`): the row it returns is PENDING until Satori completes it. */
async function queueFindingAiJob(path: string, force: boolean): Promise<Dict> {
  const response = await client.request("POST", path, {
    params: force ? { force: true } : undefined,
  });
  return response.json() as Promise<Dict>;
}

async function pollWhilePending(path: string, deadlineMs: number, row: Dict): Promise<Dict> {
  while (row.status === "PENDING" && deps.now() < deadlineMs) {
    await deps.sleep(AI_ANALYSIS_POLL_MS);
    row = await client.get(path);
  }
  return row;
}

/** Collect analysis rows for the given ids from the execution-scoped list (paginated). */
async function fetchExecutionAnalysesByIds(executionId: string, ids: Set<number>): Promise<Map<number, Dict>> {
  const found = new Map<number, Dict>();
  let page = 1;
  while (found.size < ids.size) {
    const data = await client.get("/findings/ai-analyses", {
      execution_id: executionId,
      quantity: 100,
      page,
      order: "DESC",
    });
    for (const item of data.items as Dict[]) {
      if (ids.has(item.id)) found.set(item.id, item);
    }
    const total = data.total ?? 0;
    if (!data.items.length || page * 100 >= total) break;
    page += 1;
  }
  return found;
}

async function waitForExecutionAiAnalyses(
  executionId: string,
  analysisIds: number[],
  deadlineMs: number,
  initial: Dict[],
): Promise<Dict[]> {
  const ids = new Set(analysisIds);
  let byId = new Map(initial.map((a) => [a.id as number, a]));
  const pending = () => [...byId.values()].some((a) => a.status === "PENDING" && ids.has(a.id));
  while (pending() && deps.now() < deadlineMs) {
    await deps.sleep(AI_ANALYSIS_POLL_MS);
    byId = await fetchExecutionAnalysesByIds(executionId, ids);
  }
  return analysisIds.map((id) => byId.get(id)).filter(Boolean) as Dict[];
}

export const getFindingAiAnalysis = safe(async ({ finding_id: id }: { finding_id: string }): Promise<Dict> => {
  try {
    return shapeAiAnalysis(await client.get(`/findings/${id}/ai-analysis`));
  } catch (e) {
    if (e instanceof HttpStatusError && e.status === 404) {
      return {
        error: shaping.clip(e.text, 2000),
        status: 404,
        hint: "No analysis yet. Call analyze_finding(finding_id) when the user asks to analyze.",
      };
    }
    throw e;
  }
});

export interface AnalyzeFindingArgs {
  finding_id: string;
  force?: boolean;
  wait?: boolean;
  wait_seconds?: number;
}

const _analyzeFinding = safe(async (args: AnalyzeFindingArgs): Promise<Dict> => {
  const { finding_id: id, force = false, wait = true, wait_seconds: waitSeconds = AI_ANALYSIS_DEFAULT_WAIT } = args;
  const path = `/findings/${id}/ai-analysis`;
  let analysis = await queueFindingAiJob(path, force);
  if (wait && analysis.status === "PENDING") {
    const deadline = deps.now() + clamp(waitSeconds, 0, AI_ANALYSIS_MAX_WAIT) * 1000;
    analysis = await pollWhilePending(path, deadline, analysis);
  }
  const result = shapeAiAnalysis(analysis);
  if (wait && analysis.status === "PENDING") {
    result.hint = `Still PENDING after ${waitSeconds}s. Call get_finding_ai_analysis(finding_id) later.`;
  }
  return result;
});

export const analyzeFinding = async (args: AnalyzeFindingArgs): Promise<Dict> =>
  withAi409Hint(await _analyzeFinding(args));

export const getFindingFix = safe(async ({ finding_id: id }: { finding_id: string }): Promise<Dict> => {
  try {
    return shaping.summarizeFix(await client.get(`/findings/${id}/fix`));
  } catch (e) {
    if (e instanceof HttpStatusError && e.status === 404) {
      return {
        error: shaping.clip(e.text, 2000),
        status: 404,
        hint: "No fix yet. Call generate_finding_fix(finding_id) when the user asks for one.",
      };
    }
    throw e;
  }
});

const _generateFindingFix = safe(async (args: AnalyzeFindingArgs): Promise<Dict> => {
  const { finding_id: id, force = false, wait = true, wait_seconds: waitSeconds = AI_ANALYSIS_DEFAULT_WAIT } = args;
  const path = `/findings/${id}/fix`;
  let fix = await queueFindingAiJob(path, force);
  if (wait) {
    const deadline = deps.now() + clamp(waitSeconds, 0, AI_ANALYSIS_MAX_WAIT) * 1000;
    fix = await pollWhilePending(path, deadline, fix);
  }
  return shaping.summarizeFix(fix);
});

export const generateFindingFix = async (args: AnalyzeFindingArgs): Promise<Dict> =>
  withAiSettingsHint(await _generateFindingFix(args));

export const openFindingFixPullRequest = safe(async ({ finding_id: id }: { finding_id: string }): Promise<Dict> =>
  shaping.summarizeFix(await client.post(`/findings/${id}/fix/pull-request`, undefined)),
);

export interface AnalyzeExecutionArgs {
  execution_id: string;
  finding_ids?: string[] | null;
  force?: boolean;
  wait?: boolean;
  wait_seconds?: number;
}

const _analyzeExecution = safe(async (args: AnalyzeExecutionArgs): Promise<Dict> => {
  const {
    execution_id: executionId,
    finding_ids: findingIds,
    force = false,
    wait = true,
    wait_seconds: waitSeconds = AI_ANALYSIS_DEFAULT_WAIT,
  } = args;

  if (findingIds !== null && findingIds !== undefined) {
    if (!findingIds.length) return { error: "finding_ids must be non-empty when provided (or omit it)." };
    if (findingIds.length > MAX_AI_ANALYSIS_FINDING_IDS) {
      return { error: `At most ${MAX_AI_ANALYSIS_FINDING_IDS} findings can be queued at once.` };
    }
  }

  const body: Dict = { execution_id: executionId, force };
  if (findingIds !== null && findingIds !== undefined) body.finding_ids = findingIds;

  const batch = await client.post("/findings/ai-analysis", body);
  let items: Dict[] = batch.items ?? [];

  if (wait && items.some((a) => a.status === "PENDING")) {
    const deadline = deps.now() + clamp(waitSeconds, 0, AI_ANALYSIS_MAX_WAIT) * 1000;
    const ids = items.map((a) => a.id as number);
    items = await waitForExecutionAiAnalyses(executionId, ids, deadline, items);
  }

  const shaped = items.map(shapeAiAnalysis);
  const stillPending = items.some((a) => a.status === "PENDING");
  const result: Dict = {
    items: shaped,
    skipped: batch.skipped ?? [],
    omitted: batch.omitted ?? [],
  };
  if (wait && stillPending) {
    result.hint = `Some analyses still PENDING after ${waitSeconds}s. Call get_finding_ai_analysis per finding_id.`;
  } else if (shaped.some((a) => a.suggested_status)) {
    result.hint =
      "`suggested_status` is advisory only. Call update_finding_status only when the user asked to triage.";
  }
  return result;
});

export const analyzeExecution = async (args: AnalyzeExecutionArgs): Promise<Dict> =>
  withAi409Hint(await _analyzeExecution(args));

export interface ListJobsArgs {
  type?: string | null;
  visibility?: string | null;
  quantity?: number;
  page?: number;
}

export const listJobs = safe(async (args: ListJobsArgs = {}): Promise<Dict> => {
  const { type, page = 1 } = args;
  const visibility = args.visibility ? args.visibility.toUpperCase() : null;
  if (type && !LISTABLE_JOB_TYPES.includes(type)) return oneOf("type", LISTABLE_JOB_TYPES);
  if (visibility && !VISIBILITIES.includes(visibility)) return oneOf("visibility", VISIBILITIES);
  const quantity = clamp(args.quantity ?? 25, 1, 25);
  const params: Dict = { quantity, page, order: "DESC" };
  if (type) params.type = type;
  if (visibility) params.visibility = visibility;
  const data = await client.get("/jobs", params);
  return shaping.paged(data.items.map(shaping.summarizeJob), data.total, page, quantity);
});

export const getJob = safe(async ({ job_id: id }: { job_id: string }): Promise<Dict> => {
  const result = shaping.summarizeJob(await client.get(`/jobs/${id}`));
  const { items } = await client.get("/executions", { job_id: id, quantity: 5, order: "DESC" });
  result.executions = items.map((e: Dict) => shaping.summarizeExecutionRow(e, reportUrl(e.id)));
  return result;
});

export const deleteJob = safe(async ({ job_id: id }: { job_id: string }): Promise<Dict> => {
  const job = await client.get(`/jobs/${id}`);
  const status = job.status ?? null;
  if (!DELETABLE_JOB_STATUSES.includes(status)) {
    return {
      job_id: id,
      type: job.type ?? null,
      status,
      deleted: false,
      hint: "Job must be CANCELED or FINISHED before delete (stop_scan / stop_execution first if needed).",
    };
  }
  await client.delete(`/jobs/${id}`);
  return { job_id: id, type: job.type ?? null, deleted: true };
});

export interface ScanRepositoryArgs
  extends PlaybookSourceArgs,
    Pick<ContainerSettingsArgs, "cpu" | "memory" | "image" | "environment_variables"> {
  repository: string;
  parameters?: Record<string, string[]> | null;
  secrets?: Record<string, string> | null;
  regions?: string[] | null;
  visibility?: string | null;
  quantity?: number;
}

export const scanRepository = safe(async (args: ScanRepositoryArgs): Promise<Dict> => {
  const repository = args.repository || "";
  const wildcard = repository.endsWith("/*") && Boolean(wildcardOwner(repository));
  if (!wildcard && !isGithubRepo(repository)) return { error: "repository must be 'owner/repo' or 'owner/*'." };
  const provided = [args.playbook_path, args.playbook_yaml, args.playbook_uri].filter(Boolean).length;
  if (provided > 1) return { error: "Provide at most one of playbook_path, playbook_yaml or playbook_uri." };
  const visibility = (args.visibility ?? "PRIVATE").toUpperCase();
  if (!VISIBILITIES.includes(visibility)) return oneOf("visibility", VISIBILITIES);
  const source =
    provided === 1 ? await bundleSource(args.playbook_path, args.playbook_yaml, args.playbook_uri) : null;
  const quantity = wildcard ? 1 : clamp(args.quantity ?? 1, 1, MAX_SCAN_QUANTITY);
  const body: Dict = {
    parameters: args.parameters || {},
    secrets: args.secrets || {},
    regions: args.regions || [],
    repository_data: { repository },
    criteria: { quantity },
    visibility,
  };
  if (source !== null) body.playbook_source = source;
  const container = containerSettings(args);
  if (container) body.container_settings = container;
  const scan = await client.post("/jobs/scans", body);
  return {
    job_id: scan.id,
    status: scan.status ?? null,
    repository,
    playbook_source: scan.playbook_source || source,
    hint: "Call get_job(job_id) to follow progress and see its executions.",
  };
});

type VisibilityPageArgs = { visibility?: string | null; quantity?: number; page?: number };

export const listScans = safe(async (args: VisibilityPageArgs = {}) => listJobs({ ...args, type: "SCAN" }));

async function requireJobType(id: string, type: string): Promise<Dict | { error: string }> {
  const job = await client.get(`/jobs/${id}`);
  if (job.type !== type) return { error: `Job ${id} is type ${job.type ?? "unknown"}, not ${type}.` };
  return job;
}

async function requireScan(id: string): Promise<Dict | { error: string }> {
  return requireJobType(id, "SCAN");
}

async function requireMonitor(id: string): Promise<Dict | { error: string }> {
  return requireJobType(id, "MONITOR");
}

async function requireRun(id: string): Promise<Dict | { error: string }> {
  return requireJobType(id, "RUN");
}

/** Newest runs stop_all_runs looks at, the same window as the CLI's `stop all`. */
export const STOP_ALL_RUNS_WINDOW = 100;

async function cancelRun(id: string): Promise<void> {
  // API returns 200 with an empty body.
  await client.request("PATCH", `/jobs/runs/${id}`, { json: { status: "CANCELED" } });
}

export const stopRun = safe(async ({ run_id: id }: { run_id: string }): Promise<Dict> => {
  const job = await requireRun(id);
  if ("error" in job) return job;
  const status = job.status ?? null;
  if (DELETABLE_JOB_STATUSES.includes(status)) {
    return { run_id: id, status, stopped: false, hint: "Run is already terminal; only active runs can be stopped." };
  }
  await cancelRun(id);
  return {
    run_id: id,
    stopped: true,
    hint: "Canceling a run also stops its in-flight executions. Call get_job to confirm.",
  };
});

export const stopAllRuns = safe(async (): Promise<Dict> => {
  const { items } = await client.get("/jobs", {
    type: "RUN",
    quantity: STOP_ALL_RUNS_WINDOW,
    page: 1,
    order: "DESC",
  });
  const active: string[] = items
    .filter((job: Dict) => !DELETABLE_JOB_STATUSES.includes(job.status))
    .map((job: Dict) => job.id);
  const results = await Promise.allSettled(active.map(cancelRun));
  const stopped: string[] = [];
  const failed: Dict[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") stopped.push(active[i]);
    else failed.push({ run_id: active[i], ...(errorResult(result.reason) ?? { error: String(result.reason) }) });
  });
  const summary: Dict = { checked: items.length, stopped, failed };
  if (active.length === 0) summary.hint = `No active runs among the newest ${STOP_ALL_RUNS_WINDOW}.`;
  return summary;
});

/** Page all executions for a job and bulk-delete non-RUNNING ones. Returns how many ids were sent. */
async function cleanJobExecutions(jobId: string): Promise<number> {
  const executionIds: string[] = [];
  let page = 1;
  while (true) {
    const data = await client.get("/executions", { job_id: jobId, quantity: 100, page });
    const items: Dict[] = data.items ?? [];
    if (!items.length) break;
    executionIds.push(...items.map((item) => item.id as string));
    if (executionIds.length >= (data.total ?? 0)) break;
    page += 1;
  }
  if (executionIds.length) {
    await client.request("POST", "/executions/delete", { json: executionIds });
  }
  return executionIds.length;
}

export const stopScan = safe(async ({ scan_id: id }: { scan_id: string }): Promise<Dict> => {
  const job = await requireScan(id);
  if ("error" in job) return job;
  const status = job.status ?? null;
  if (status === "CANCELED" || status === "FINISHED") {
    return {
      scan_id: id,
      status,
      stopped: false,
      hint: "Scan is already terminal; only non-finished scans can be stopped.",
    };
  }
  await client.patch(`/jobs/scans/${id}`, { status: "CANCELED" });
  return {
    scan_id: id,
    stopped: true,
    hint: "Stop cancels the scan job and its RUNNING executions. Call get_job to confirm.",
  };
});

export const pauseScan = safe(async ({ scan_id: id }: { scan_id: string }): Promise<Dict> => {
  const job = await requireScan(id);
  if ("error" in job) return job;
  const status = job.status ?? null;
  if (status !== "RUNNING") {
    return {
      scan_id: id,
      status,
      paused: false,
      hint: "Only RUNNING scans can be paused.",
    };
  }
  await client.patch(`/jobs/scans/${id}`, { status: "PAUSED" });
  return {
    scan_id: id,
    paused: true,
    hint: "Scan paused (no new executions). Call resume_scan to continue, or get_job to confirm.",
  };
});

export const resumeScan = safe(async ({ scan_id: id }: { scan_id: string }): Promise<Dict> => {
  const job = await requireScan(id);
  if ("error" in job) return job;
  const status = job.status ?? null;
  if (status !== "PAUSED") {
    return {
      scan_id: id,
      status,
      resumed: false,
      hint: "Only PAUSED scans can be resumed.",
    };
  }
  await client.patch(`/jobs/scans/${id}`, { status: "RUNNING" });
  return {
    scan_id: id,
    resumed: true,
    hint: "Scan resumed. Call get_job to follow progress.",
  };
});

export const cleanScan = safe(async ({ scan_id: id }: { scan_id: string }): Promise<Dict> => {
  const job = await requireScan(id);
  if ("error" in job) return job;
  const deleted = await cleanJobExecutions(id);
  return {
    scan_id: id,
    deleted,
    hint: "Deleted non-RUNNING reports for this scan (RUNNING ones are skipped by the API). The scan job itself remains — use stop_scan / delete_job if you want to stop or remove it.",
  };
});

export const listMonitors = safe(async (args: VisibilityPageArgs = {}) => listJobs({ ...args, type: "MONITOR" }));

export const pauseMonitor = safe(async ({ monitor_id: id }: { monitor_id: string }): Promise<Dict> => {
  const job = await requireMonitor(id);
  if ("error" in job) return job;
  const status = job.status ?? null;
  if (status !== "RUNNING") {
    return {
      monitor_id: id,
      status,
      paused: false,
      hint: "Only RUNNING monitors can be paused.",
    };
  }
  await client.patch(`/jobs/monitors/${id}`, { status: "PAUSED" });
  return {
    monitor_id: id,
    paused: true,
    hint: "Monitor paused (no scheduled runs). Call resume_monitor to continue, or get_job to confirm.",
  };
});

export const resumeMonitor = safe(async ({ monitor_id: id }: { monitor_id: string }): Promise<Dict> => {
  const job = await requireMonitor(id);
  if ("error" in job) return job;
  const status = job.status ?? null;
  if (status !== "PAUSED") {
    return {
      monitor_id: id,
      status,
      resumed: false,
      hint: "Only PAUSED monitors can be resumed.",
    };
  }
  await client.patch(`/jobs/monitors/${id}`, { status: "RUNNING" });
  return {
    monitor_id: id,
    resumed: true,
    hint: "Monitor resumed; its next run is scheduled from its expression. Call get_job to confirm.",
  };
});

export const stopMonitor = safe(async ({ monitor_id: id }: { monitor_id: string }): Promise<Dict> => {
  const job = await requireMonitor(id);
  if ("error" in job) return job;
  const status = job.status ?? null;
  if (status === "CANCELED" || status === "FINISHED") {
    return {
      monitor_id: id,
      status,
      stopped: false,
      hint: "Monitor is already terminal; only non-finished monitors can be stopped.",
    };
  }
  await client.patch(`/jobs/monitors/${id}`, { status: "CANCELED" });
  return {
    monitor_id: id,
    stopped: true,
    hint: "Stop cancels the monitor for good (it cannot be resumed). Use delete_job to remove it.",
  };
});

export const cleanMonitor = safe(async ({ monitor_id: id }: { monitor_id: string }): Promise<Dict> => {
  const job = await requireMonitor(id);
  if ("error" in job) return job;
  const deleted = await cleanJobExecutions(id);
  return {
    monitor_id: id,
    deleted,
    hint: "Deleted non-RUNNING reports for this monitor (RUNNING ones are skipped by the API). The monitor job itself remains — use delete_job after it is CANCELED or FINISHED.",
  };
});

export interface ListPlaybooksArgs {
  q?: string | null;
  category?: string | null;
  quantity?: number;
  page?: number;
}

export const listPlaybooks = safe(async (args: ListPlaybooksArgs = {}): Promise<Dict> => {
  const { q, category, page = 1 } = args;
  const quantity = clamp(args.quantity ?? 25, 1, 25);
  const catalog: Dict[] = (await playbooksClient.get("/playbooks")).playbooks;
  const needle = q ? q.toLowerCase() : null;
  const matches = catalog.filter(
    (p) =>
      (!category || String(p.category ?? "").toLowerCase() === category.toLowerCase()) &&
      (!needle ||
        ["id", "name", "description"]
          .map((k) => String(p[k] ?? ""))
          .join(" ")
          .toLowerCase()
          .includes(needle)),
  );
  const start = (page - 1) * quantity;
  return shaping.paged(
    matches.slice(start, start + quantity).map(shaping.summarizeCatalogPlaybook),
    matches.length,
    page,
    quantity,
  );
});

export const getPlaybook = safe(async ({ playbook_uri: uri }: { playbook_uri: string }): Promise<Dict> => {
  const id = uri.startsWith("satori://") ? uri.slice("satori://".length) : uri;
  const data = await playbooksClient.get(`/playbooks/${id}`);
  const result = shaping.summarizeCatalogPlaybook(data);
  const content: string = data.content || "";
  result.image = data.image ?? null;
  result.example = data.example ?? null;
  result.yaml = shaping.clip(content, shaping.MAX_PLAYBOOK_CHARS);
  result.truncated = content.length > shaping.MAX_PLAYBOOK_CHARS;
  return result;
});

export const PUBLISH_ADVISORY_TIMEOUT_MS = 30_000;

export interface ListAdvisoriesArgs {
  execution_id?: string | null;
  finding_id?: string | null;
  kind?: string | null;
  provider?: string | null;
  order?: string | null;
  reported?: boolean | null;
  remote_state?: string | null;
  last_word?: string | null;
  order_by?: string | null;
  quantity?: number;
  page?: number;
}

export const listAdvisories = safe(async (args: ListAdvisoriesArgs = {}): Promise<Dict> => {
  const { page = 1 } = args;
  const kind = args.kind ? args.kind.toUpperCase() : null;
  const provider = args.provider ? args.provider.toUpperCase() : null;
  const order = args.order ? args.order.toUpperCase() : null;
  if (kind && !ADVISORY_KINDS.includes(kind)) return oneOf("kind", ADVISORY_KINDS);
  if (provider && !ADVISORY_PROVIDERS.includes(provider)) return oneOf("provider", ADVISORY_PROVIDERS);
  const lastWord = args.last_word ? args.last_word.toUpperCase() : null;
  const orderBy = args.order_by ? args.order_by.toLowerCase() : null;
  if (lastWord && !ADVISORY_LAST_WORDS.includes(lastWord)) return oneOf("last_word", ADVISORY_LAST_WORDS);
  if (orderBy && !ADVISORY_ORDER_BY.includes(orderBy)) return oneOf("order_by", ADVISORY_ORDER_BY);
  if (order && !ORDERS.includes(order)) return oneOf("order", ORDERS);
  const quantity = clamp(args.quantity ?? 25, 1, 25);
  const params: Dict = { quantity, page };
  const optional: Dict = {
    execution_id: args.execution_id,
    finding_id: args.finding_id,
    kind,
    provider,
    order,
    reported: args.reported,
    remote_state: args.remote_state ? args.remote_state.toLowerCase() : null,
    last_word: lastWord,
    order_by: orderBy,
  };
  for (const [k, v] of Object.entries(optional)) if (v !== null && v !== undefined) params[k] = v;
  const data = await client.get("/external_issues", params);
  return shaping.paged(data.items.map(shaping.summarizeAdvisory), data.total, page, quantity);
});

function shapeAdvisoryDetail(advisory: Dict, fullDescription = false): Dict {
  const id = advisory.id as string | null | undefined;
  return shaping.detailAdvisory(advisory, id != null ? advisoryUrl(id) : null, fullDescription);
}

async function findSecurityAdvisoryForFinding(findingId: string): Promise<Dict | null> {
  const data = await client.get("/external_issues", {
    finding_id: findingId,
    quantity: 1,
  });
  return data.items?.[0] ?? null;
}

export const getAdvisory = safe(
  async ({ advisory_id: id, full_description }: { advisory_id: string; full_description?: boolean | null }) =>
    shapeAdvisoryDetail(await client.get(`/external_issues/${id}`), full_description ?? false),
);

export interface CreateSecurityAdvisoryArgs {
  finding_id: string;
  visibility?: string | null;
}

export const createSecurityAdvisory = safe(async (args: CreateSecurityAdvisoryArgs): Promise<Dict> => {
  const { finding_id: findingId } = args;
  const visibility = args.visibility ? args.visibility.toUpperCase() : null;
  if (visibility && !REPORT_VISIBILITIES.includes(visibility)) return oneOf("visibility", REPORT_VISIBILITIES);

  const body: Dict = { finding_id: findingId };
  if (visibility) body.visibility = visibility;

  let advisory: Dict;
  let existed = false;
  try {
    advisory = await client.post("/external_issues/security_advisory", body);
  } catch (e) {
    if (!(e instanceof HttpStatusError) || e.status !== 409) throw e;
    const existing = await findSecurityAdvisoryForFinding(findingId);
    if (!existing) {
      return { error: shaping.clip(e.text, 2000), status: 409 };
    }
    advisory = existing;
    existed = true;
  }

  const result = shapeAdvisoryDetail(advisory);
  if (existed) {
    result.hint = "A security advisory already exists for this finding; returning the existing one.";
  } else if (!advisory.external_id) {
    result.hint =
      "Draft created (not on GitHub yet). Call publish_security_advisory(finding_id) only when the user asks to publish.";
  }
  return result;
});

export const publishSecurityAdvisory = safe(async ({ finding_id: findingId }: { finding_id: string }): Promise<Dict> => {
  try {
    const response = await client.request("POST", "/external_issues/security_advisory/publish", {
      json: { finding_id: findingId },
      timeoutMs: PUBLISH_ADVISORY_TIMEOUT_MS,
    });
    const advisory = (await response.json()) as Dict;
    const result = shapeAdvisoryDetail(advisory);
    if (advisory.external_url) {
      result.hint = "Published to GitHub. external_url is the remote advisory link.";
    }
    return result;
  } catch (e) {
    const result = errorResult(e);
    if (result === null) throw e;
    if (result.status === 409) result.hint = PUBLISH_ADVISORY_409_HINT;
    return result;
  }
});

const ISSUE_HINT =
  "Published as a public GitHub issue (external_url). It only links to the report on Satori; the details are not in the issue.";
const ADVISORY_HINT = "Published to GitHub as a security advisory (external_url).";

/** Publish the finding's report through `path`, creating its draft first. */
async function publishDraft(findingId: string, path: string): Promise<Dict> {
  const body = { finding_id: findingId };
  try {
    try {
      await client.post("/external_issues/security_advisory", body);
    } catch (e) {
      // 409: the finding already has its draft
      if (!(e instanceof HttpStatusError) || e.status !== 409) throw e;
    }
    const response = await client.request("POST", path, { json: body, timeoutMs: PUBLISH_ADVISORY_TIMEOUT_MS });
    const advisory = (await response.json()) as Dict;
    const result = shapeAdvisoryDetail(advisory);
    result.hint = advisory.kind === "ISSUE" ? ISSUE_HINT : ADVISORY_HINT;
    return result;
  } catch (e) {
    const result = errorResult(e);
    if (result === null) throw e;
    if (result.status === 409) result.hint = PUBLISH_ADVISORY_409_HINT;
    return result;
  }
}

export const publishIssue = safe(
  ({ finding_id: findingId }: { finding_id: string }): Promise<Dict> =>
    publishDraft(findingId, "/external_issues/issue/publish"),
);

export const publishReport = safe(
  ({ finding_id: findingId }: { finding_id: string }): Promise<Dict> =>
    publishDraft(findingId, "/external_issues/publish"),
);

export const getReportChannel = safe(
  ({ finding_id: findingId }: { finding_id: string }): Promise<Dict> =>
    client.get("/external_issues/report-channel", { finding_id: findingId }),
);

export const getAdvisoryStatus = safe(async ({ advisory_id: id }: { advisory_id: string }): Promise<Dict> => {
  const data = await client.get(`/external_issues/${id}/status`);
  return { advisory_id: id, status: data.status ?? null };
});

export const updateAdvisoryVisibility = safe(
  async ({ advisory_id: id, visibility }: { advisory_id: string; visibility: string }): Promise<Dict> => {
    visibility = visibility.toUpperCase();
    if (!REPORT_VISIBILITIES.includes(visibility)) return oneOf("visibility", REPORT_VISIBILITIES);
    // API returns 200 with an empty body.
    await client.request("PATCH", `/external_issues/${id}`, { json: { visibility } });
    return { id, visibility };
  },
);

export interface UpdateAdvisoryArgs {
  advisory_id: string;
  title?: string | null;
  description?: string | null;
  severity?: string | null;
  cvss_vector?: string | null;
}

export const updateAdvisory = safe(async (args: UpdateAdvisoryArgs) => {
  const { advisory_id: id, title, description, severity, cvss_vector: cvssVector } = args;
  const json: Dict = {};
  if (title != null) json.title = title;
  if (description != null) json.description = description;
  if (severity != null) {
    const upper = severity.toUpperCase();
    if (!ADVISORY_SEVERITIES.includes(upper)) return oneOf("severity", ADVISORY_SEVERITIES);
    json.severity = upper;
  }
  if (cvssVector != null) json.cvss_vector = cvssVector;
  if (Object.keys(json).length === 0) return { error: "Pass title, description, severity and/or cvss_vector." };
  try {
    // API returns 200 with an empty body.
    await client.request("PATCH", `/external_issues/${id}`, { json });
  } catch (e) {
    const result = errorResult(e);
    if (result === null) throw e;
    if (result.status === 409) {
      result.hint = "Only a draft can be edited; a published advisory's text is fixed on GitHub, edit it there.";
    }
    return result;
  }
  return { id, updated: Object.keys(json), advisory_url: advisoryUrl(id) };
});

export const deleteSecurityAdvisory = safe(
  async ({ finding_id: findingId }: { finding_id: string }): Promise<Dict> => {
    const response = await client.request("DELETE", "/external_issues/security_advisory", {
      json: { finding_id: findingId },
    });
    let warning: string | null = null;
    const text = await response.text();
    if (text) {
      try {
        const data = JSON.parse(text) as Dict;
        if (data.warning) warning = String(data.warning);
      } catch {
        // Empty or non-JSON body is fine.
      }
    }
    const result: Dict = { finding_id: findingId, deleted: true };
    if (warning) {
      result.warning = warning;
      result.hint = "Local advisory deleted; closing on GitHub may have failed — see warning.";
    }
    return result;
  },
);

export const listRepos = safe(async (args: { order?: string | null; quantity?: number; page?: number } = {}) => {
  const { page = 1 } = args;
  const order = args.order ? args.order.toUpperCase() : null;
  if (order && !ORDERS.includes(order)) return oneOf("order", ORDERS);
  const quantity = clamp(args.quantity ?? 50, 1, 50);
  const params: Dict = { quantity, page };
  if (order) params.order = order;
  const data = await client.get("/repos", params);
  return shaping.paged(data.items.map(shaping.summarizeRepo), data.total, page, quantity);
});

export const MAX_REPO_PLAYBOOKS = 20;
export const PLAYBOOK_PR_BRANCH = "satori/add-playbooks";

export const GITHUB_APP_404_HINT =
  `The Satori GitHub App is not installed on this repository for the active account or organization. ` +
  `Ask the user to install it at ${GITHUB_APP_INSTALL_URL}, choose the repository, and try again ` +
  "(or switch with use_organization if the App belongs to an organization).";
export const GITHUB_APP_PERMISSIONS_HINT =
  "Ask the user to accept the Satori GitHub App's requested permissions (Contents and Pull requests: write) " +
  "in the installation's settings on GitHub, then try again.";
export const HAS_PLAYBOOK_HINT =
  "The repository already has a .satori.yml. To add catalog playbooks (list_playbooks), add their satori:// " +
  "URIs to its `import:` list by hand, with the user's approval.";

/** The GitHub App's own failures on /repos/{owner}/{repo}/..., with what the user has to do. */
function withGithubAppHint(result: Dict): Dict {
  if (result.status === 404) result.hint = GITHUB_APP_404_HINT;
  else if (result.status === 422 && /permissions/i.test(String(result.error))) result.hint = GITHUB_APP_PERMISSIONS_HINT;
  else if (result.status === 409) result.hint = HAS_PLAYBOOK_HINT;
  return result;
}

const repoPath = (repository: string) => {
  const [owner, repo] = repository.split("/");
  return `/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}`;
};

const _recommendRepoPlaybooks = safe(async ({ repository }: { repository: string }): Promise<Dict> => {
  if (!isGithubRepo(repository)) return { error: "repository must be 'owner/repo'." };
  const data = await client.get(`${repoPath(repository)}/playbook-recommendations`);
  const recommendations = (data.recommendations ?? []).map((r: Dict) => ({
    uri: r.uri ?? null,
    name: r.name ?? null,
    language: r.language ?? null,
    description: shaping.clip(r.description ?? null, 300),
  }));
  return {
    repository,
    languages: data.languages ?? {},
    has_playbook: Boolean(data.has_playbook),
    recommendations,
    hint: data.has_playbook
      ? HAS_PLAYBOOK_HINT
      : "Show these to the user and call open_playbook_pull_request with the URIs they choose.",
  };
});

export const recommendRepoPlaybooks = async (args: { repository: string }): Promise<Dict> =>
  withGithubAppHint(await _recommendRepoPlaybooks(args));

const _openPlaybookPullRequest = safe(
  async ({ repository, playbooks }: { repository: string; playbooks: string[] }): Promise<Dict> => {
    if (!isGithubRepo(repository)) return { error: "repository must be 'owner/repo'." };
    const uris = [...new Set((playbooks ?? []).map((p) => p.trim()))];
    if (!uris.length) return { error: "playbooks must be a non-empty list of satori:// URIs" };
    if (uris.length > MAX_REPO_PLAYBOOKS) return { error: `At most ${MAX_REPO_PLAYBOOKS} playbooks` };
    const invalid = uris.filter((u) => !u.startsWith("satori://"));
    if (invalid.length) return { error: `Not catalog URIs (satori://...): ${invalid.join(", ")}` };
    const pr = await client.post(`${repoPath(repository)}/playbook-pull-request`, { playbooks: uris });
    return {
      repository,
      pr_url: pr.url ?? null,
      pr_number: pr.number ?? null,
      branch: PLAYBOOK_PR_BRANCH,
      hint:
        "Satori never merges it. Once merged, every push to the default branch runs these playbooks " +
        "and the results show up as reports.",
    };
  },
);

export const openPlaybookPullRequest = async (args: { repository: string; playbooks: string[] }): Promise<Dict> =>
  withGithubAppHint(await _openPlaybookPullRequest(args));

/** `repository` ("owner/repo") scopes saved inputs to that repository's runs and scans. */
const savedScope = (repository?: string | null): Dict => (repository ? { repository } : {});
const savedPath = (kind: "parameters" | "secrets", name: string) =>
  `/settings/${kind}/${encodeURIComponent(name)}`;

/** `Personal (owner)` for a personal account, as the CLI and the dashboard name it. */
const organizationLabel = (o: Dict): string =>
  o.personal ? (o.owner?.name ? `Personal (${o.owner.name})` : "Personal") : o.name;

/** A personal account is a user's own workspace: theirs when you are its OWNER, else one you were added to. */
const shapeOrganization = (o: Dict): Dict => ({
  id: o.id,
  name: organizationLabel(o),
  plan: o.plan,
  role: o.role,
  ...(o.personal ? { personal: true, owner: o.owner ?? null } : {}),
});

export const listOrganizations = safe(async (): Promise<Dict> => ({
  active: activeOrganization(),
  organizations: (await client.get<Dict[]>("/organizations")).map(shapeOrganization),
}));

export const getOrganization = safe(async ({ organization_id: id }: { organization_id: number }) =>
  shapeOrganization(await client.get(`/organizations/${id}`)),
);

const shapeMember = (m: Dict): Dict => ({ user_id: m.user_id, name: m.name, email: m.email, role: m.role });

export const ROLES = ["OWNER", "ADMIN", "MEMBER"];

export const listOrganizationMembers = safe(async ({ organization_id: id }: { organization_id: number }) => ({
  organization_id: id,
  members: (await client.get<Dict[]>(`/organizations/${id}/members`)).map(shapeMember),
}));

export const createOrganization = safe(async ({ name }: { name: string }): Promise<Dict> => {
  const organization = shapeOrganization(await client.post("/organizations", { name }));
  return { ...organization, hint: `Call use_organization(organization_id=${organization.id}) to act on it.` };
});

export const renameOrganization = safe(
  async ({ organization_id: id, name }: { organization_id: number; name: string }): Promise<Dict> =>
    shapeOrganization(await client.patch(`/organizations/${id}`, { name })),
);

/** Saves the active organization like the CLI's `organization ID use` / `organization personal`. */
function saveActiveOrganization(id: number | null): Dict {
  if (isRemote()) throw new SatoriError(REMOTE_ORGANIZATION_ERROR);
  config.save("organization", id);
  const result: Dict = { active: activeOrganization(), profile: config.profile };
  if (config.envOverrides("organization")) {
    result.hint = "SATORI_ORGANIZATION is set and takes precedence over the saved organization.";
  }
  return result;
}

export const deleteOrganization = safe(
  async ({ organization_id: id, confirm_name }: { organization_id: number; confirm_name: string }): Promise<Dict> => {
    const { name } = await client.get(`/organizations/${id}`);
    if (confirm_name !== name) {
      return {
        organization_id: id,
        deleted: false,
        hint: `confirm_name must be the organization's exact name (${JSON.stringify(name)}).`,
      };
    }
    await client.delete(`/organizations/${id}`);
    const result: Dict = { organization_id: id, deleted: true };
    if (activeOrganization() === String(id)) result.active = saveActiveOrganization(null).active;
    return result;
  },
);

function parseRole(role: string): string | { error: string } {
  role = role.toUpperCase();
  return ROLES.includes(role) ? role : oneOf("role", ROLES);
}

export const addOrganizationMember = safe(
  async ({
    organization_id: id,
    email,
    github,
    role = "MEMBER",
  }: {
    organization_id: number;
    email?: string;
    github?: string;
    role?: string;
  }) => {
    const parsed = parseRole(role);
    if (typeof parsed !== "string") return parsed;
    if (!email === !github) return { error: "Pass either email or github" };
    const who = email ? { email } : { github };
    return shapeMember(await client.post(`/organizations/${id}/members`, { ...who, role: parsed }));
  },
);

export const updateOrganizationMemberRole = safe(
  async ({ organization_id: id, user_id, role }: { organization_id: number; user_id: number; role: string }) => {
    const parsed = parseRole(role);
    if (typeof parsed !== "string") return parsed;
    return shapeMember(await client.patch(`/organizations/${id}/members/${user_id}`, { role: parsed }));
  },
);

export const removeOrganizationMember = safe(
  async ({ organization_id: id, user_id }: { organization_id: number; user_id: number }): Promise<Dict> => {
    await client.delete(`/organizations/${id}/members/${user_id}`);
    return { organization_id: id, user_id, removed: true };
  },
);

export const useOrganization = safe(async ({ organization_id: id }: { organization_id: number }): Promise<Dict> => {
  await client.get(`/organizations/${id}`);
  return saveActiveOrganization(id);
});

export const usePersonalAccount = safe(async (): Promise<Dict> => saveActiveOrganization(null));

export const listSavedInputs = safe(async ({ repository }: { repository?: string | null } = {}): Promise<Dict> => {
  const params = savedScope(repository);
  const [parameters, secrets] = await Promise.all([
    client.get<Dict[]>("/settings/parameters", params),
    client.get<Dict[]>("/settings/secrets", params),
  ]);
  return {
    repository: repository ?? null,
    parameters: parameters.map((p) => ({ name: p.name, values: p.values })),
    secrets: secrets.map((s) => ({ name: s.name, created_at: s.created_at })),
  };
});

export const saveParameter = safe(
  async ({ name, values, repository }: { name: string; values: string[]; repository?: string | null }) => {
    const saved = await client.put(savedPath("parameters", name), { values }, savedScope(repository));
    return { ...saved, repository: repository ?? null };
  },
);

export const deleteParameter = safe(async ({ name, repository }: { name: string; repository?: string | null }) => {
  await client.delete(savedPath("parameters", name), savedScope(repository));
  return { deleted: name, repository: repository ?? null };
});

export const saveSecret = safe(
  async ({ name, value, repository }: { name: string; value: string; repository?: string | null }) => {
    const saved = await client.put(savedPath("secrets", name), { value }, savedScope(repository));
    return { name: saved.name, created_at: saved.created_at, repository: repository ?? null };
  },
);

export const deleteSecret = safe(async ({ name, repository }: { name: string; repository?: string | null }) => {
  await client.delete(savedPath("secrets", name), savedScope(repository));
  return { deleted: name, repository: repository ?? null };
});

const webhookPath = (name: string, action = "") => `/settings/webhooks/${encodeURIComponent(name)}${action}`;

export const listWebhooks = safe(async (): Promise<Dict> => ({
  webhooks: await client.get<Dict[]>("/settings/webhooks"),
}));

export const saveWebhook = safe(
  async ({
    name,
    url,
    headers,
    wrap,
    include_findings,
  }: {
    name: string;
    url: string;
    headers?: Record<string, string> | null;
    wrap?: string | null;
    include_findings?: boolean | null;
  }): Promise<Dict> => {
    const saved = await client.put(webhookPath(name), {
      url,
      headers: headers ?? {},
      wrap: wrap ?? null,
      include_findings: include_findings ?? false,
    });
    if (!saved.secret) return saved;
    return {
      ...saved,
      secret_hint:
        "Show this signing secret to the user now: it can't be read again, only replaced with rotate_webhook_secret.",
    };
  },
);

export const testWebhook = safe(async ({ name }: { name: string }): Promise<Dict> => {
  const result = await client.post(webhookPath(name, "/test"), {});
  return { name, ...result };
});

export const rotateWebhookSecret = safe(async ({ name }: { name: string }): Promise<Dict> => {
  const result = await client.post(webhookPath(name, "/secret"), {});
  return {
    name,
    secret: result.secret,
    secret_hint: "Show this signing secret to the user now: it can't be read again.",
  };
});

export const deleteWebhook = safe(async ({ name }: { name: string }): Promise<Dict> => {
  await client.delete(webhookPath(name));
  return { deleted: name };
});

export const SSH_EXEC_MAX_TIMEOUT = 3600;
/** Margin over the command timeout for connecting and returning the result. */
const SSH_EXEC_GRACE_MS = 30_000;
/** How long exec_in_session waits for READY+host before giving up. */
export const SSH_EXEC_READY_WAIT_MS = 120_000;
/** Lifetime of the JWT from GET /executions/{id}/ssh. */
const SSH_TOKEN_TTL_SECONDS = 300;

export interface CreateSshSessionArgs extends ContainerSettingsArgs {
  regions?: string[] | null;
  timeout?: number | null;
  save_files?: boolean;
  wait?: boolean;
  wait_seconds?: number;
}

export const createSshSession = safe(async (args: CreateSshSessionArgs = {}): Promise<Dict> => {
  const { wait = true, wait_seconds: waitSeconds = 300 } = args;
  const body: Dict = { save_files: args.save_files ?? false };
  const container = containerSettings(args);
  if (container) body.container_settings = container;
  if (args.regions?.length) body.regions = args.regions;
  if (args.timeout !== null && args.timeout !== undefined) body.timeout = args.timeout;

  let session = await client.post("/ssh_sessions", body);
  if (wait) {
    session = await waitForSshSession(session.id, deps.now() + clamp(waitSeconds, 0, 600) * 1000, session);
  }
  return sshSessionResult(session);
});

/** READY only means the task was launched; commands work once the task's host is known. */
const sshSessionStarting = (session: Dict) =>
  session.status === "PREPARING" || (session.status === "READY" && !session.host);

const sshSessionReady = (session: Dict) => session.status === "READY" && Boolean(session.host);

/** Poll until the session has a host, finishes, or the deadline passes. */
async function waitForSshSession(id: number, deadlineMs: number, initial?: Dict): Promise<Dict> {
  let session: Dict = initial ?? (await client.get<Dict>(`/ssh_sessions/${id}`));
  while (sshSessionStarting(session) && deps.now() < deadlineMs) {
    await deps.sleep(2000);
    session = await client.get<Dict>(`/ssh_sessions/${id}`);
  }
  return session;
}

function sshSessionNotReadyResult(id: number, session: Dict): Dict {
  return {
    session_id: id,
    error: "SSH session still starting (no host yet)",
    status: session.status ?? null,
    host: session.host ?? null,
    hint: "Call get_ssh_session later, then retry exec_in_session.",
  };
}

function isSshNotReadyError(e: HttpStatusError): boolean {
  if (e.status !== 503) return false;
  const text = e.text.toLowerCase();
  return text.includes("ssh host unavailable") || text.includes("session not ready");
}

function sshSessionResult(session: Dict): Dict {
  const result = shaping.summarizeSshSession(session);
  if (sshSessionStarting(session)) {
    result.hint = "Still starting (no host yet; this can take a few minutes). Call get_ssh_session(session_id) later.";
  } else if (session.status === "READY") {
    result.hint = "Run commands with exec_in_session(session_id, command). Call stop_ssh_session when done.";
  }
  return result;
}

export const getSshSession = safe(async ({ session_id: id }: { session_id: number }): Promise<Dict> =>
  sshSessionResult(await client.get(`/ssh_sessions/${id}`)),
);

export const listSshSessions = safe(async ({ quantity = 10, page = 1 }: { quantity?: number; page?: number } = {}) => {
  quantity = clamp(quantity, 1, 25);
  const data = await client.get("/ssh_sessions", { quantity, page });
  return shaping.paged(data.items.map(shaping.summarizeSshSession), data.total, page, quantity);
});

export interface ExecInSessionArgs {
  session_id: number;
  command: string;
  timeout?: number;
}

export const execInSession = safe(async (args: ExecInSessionArgs): Promise<Dict> => {
  const { session_id: id, command } = args;
  const timeout = clamp(args.timeout ?? 60, 1, SSH_EXEC_MAX_TIMEOUT);

  const session = await waitForSshSession(id, deps.now() + SSH_EXEC_READY_WAIT_MS);
  if (!sshSessionReady(session)) return sshSessionNotReadyResult(id, session);

  try {
    // The API streams keepalive spaces before the JSON result; JSON parsing skips them.
    const response = await client.request("POST", `/ssh_sessions/${id}/exec`, {
      json: { command, timeout },
      timeoutMs: timeout * 1000 + SSH_EXEC_GRACE_MS,
    });
    const result = (await response.json()) as Dict;
    // Failures after the stream started still arrive as HTTP 200.
    if (result.error) return { session_id: id, error: shaping.clip(result.error, 2000) };
    return {
      session_id: id,
      return_code: result.return_code ?? null,
      stdout: shaping.clip(result.stdout ?? "", shaping.MAX_OUTPUT_CHARS),
      stderr: shaping.clip(result.stderr ?? "", shaping.MAX_OUTPUT_CHARS),
      timed_out: result.timed_out ?? false,
      truncated:
        Boolean(result.truncated) ||
        String(result.stdout ?? "").length > shaping.MAX_OUTPUT_CHARS ||
        String(result.stderr ?? "").length > shaping.MAX_OUTPUT_CHARS,
      duration: result.duration ?? null,
    };
  } catch (e) {
    if (e instanceof HttpStatusError && isSshNotReadyError(e)) {
      return sshSessionNotReadyResult(id, session);
    }
    throw e;
  }
});

export const stopSshSession = safe(async ({ session_id: id }: { session_id: number }): Promise<Dict> => {
  try {
    // 202 with an empty body, so no .json().
    await client.request("POST", `/ssh_sessions/${id}/stop`);
  } catch (e) {
    if (e instanceof HttpStatusError && e.status === 409) {
      return { session_id: id, status: "FINISHED", stopped: false, hint: "The session already finished." };
    }
    throw e;
  }
  return { session_id: id, stopped: true, hint: "Stopping is asynchronous; call get_ssh_session to confirm FINISHED." };
});

export const sshIntoExecution = safe(async ({ execution_id: id }: { execution_id: string }): Promise<Dict> => {
  const { host, token } = await client.get(`/executions/${id}/ssh`);
  return {
    execution_id: id,
    host,
    username: "root",
    password: token,
    expires_in_seconds: SSH_TOKEN_TTL_SECONDS,
    hint:
      "Short-lived SSH credentials for an interactive shell; the MCP cannot host a TTY. " +
      `Have the user run: satori shell ${id}`,
  };
});

export async function fetchDoc(name: string): Promise<string> {
  const url = `${DOCS_URL}/${DOC_PAGES[name]}.md`;
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return shaping.clip(await res.text(), DOC_MAX_CHARS);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return `Could not fetch ${url} (${reason}). Docs source: satori-docs/satori_help/docs/${DOC_PAGES[name]}.md`;
  }
}

export function writeAndRunPlaybookPrompt(goal: string): string {
  return (
    `Goal: ${goal}\n\n` +
    "1. Read the satori-docs://playbooks/language resource (and asserts if needed).\n" +
    "2. If the playbook runs a security/analysis tool, read " +
    "satori-docs://playbooks/tool-output and prefer that tool's JSON/JSONL flags " +
    "over human-readable defaults.\n" +
    "3. Write the playbook YAML.\n" +
    "4. Call run_playbook with playbook_yaml (a validation error is returned verbatim; fix and retry).\n" +
    "5. Call get_execution; if there are failures, call get_execution_output with a `test` " +
    "filter (never request full logs) and list_findings(execution_id=...).\n" +
    "6. Summarize the result and include the report_url."
  );
}
