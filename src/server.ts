/** The MCP server (stdio or HTTP): registers the Satori tools, doc resources and prompt. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GITHUB_APP_INSTALL_URL } from "./constants.js";
import { MAX_ADVISORY_DESCRIPTION_CHARS } from "./shaping.js";
import type { Mode } from "./session.js";
import * as tools from "./tools.js";

const LOCAL_INSTRUCTIONS =
  "run_local runs a playbook's commands on THIS machine (results are uploaded; " +
  "analyze them with get_execution_output/list_findings). " +
  "recommend_playbook inspects a repo and proposes a lint/format/types/unit/security " +
  "playbook for .satori-llm.yml (checks only, no install) or changes to an existing one; " +
  ".satori.yml is for CI/manual: put install there and import file://.satori-llm.yml. " +
  "Relay `questions` to the user, call again with `prefs`, and write files only with " +
  "their approval. Before editing code, run_local .satori-llm.yml once as a baseline; " +
  "if a check fails because a tool or deps are missing, install on the host and re-run " +
  "(do not add install: to .satori-llm.yml); afterwards fix only failures that were " +
  "not in the baseline. While iterating, run_local with changed=true checks only what your " +
  "changes affect (playbooks that read ${{CHANGED_FILES}} / ${{CHANGED_SINCE}}); run it once " +
  "without changed before you finish. ";

const LOCAL_ORGANIZATION =
  "switch with use_organization / use_personal_account, saved to the CLI config like `satori organization ID use`, " +
  "or SATORI_ORGANIZATION), else the user's own account. ";

const REMOTE_ORGANIZATION =
  "the one an API token is limited to, since this remote server cannot switch it), else the user's own account. ";

const REMOTE_NOTE =
  " This is the remote server: it cannot read or run anything on the user's machine, so pass playbooks " +
  "as playbook_yaml or playbook_uri; run_local and recommend_playbook are only in the local server " +
  "(npx -y github:satorici/satori-mcp).";

const HEAD_INSTRUCTIONS =
  "Satori CI. Write a playbook (read the satori-docs://playbooks/language resource), " +
  "call run_playbook, then get_execution for pass/fail and get_execution_output " +
  "with a `test` filter for logs. When a playbook runs a security/analysis tool, " +
  "prefer that tool's JSON/JSONL stdout flags (read satori-docs://playbooks/tool-output). " +
  "In Satori, reports = executions; use " +
  "list_executions (or list_reports) to list reports. Use get_execution_playbook " +
  "to read the YAML of a run, and stop_execution to cancel a running one. " +
  "Use list_jobs/get_job to find a job and its executions, and " +
  "update_finding_status to triage a finding (only when asked). " +
  "Use update_finding to change severity/assignee/status/exploitability without a comment (only when asked); " +
  "add_finding_comment / edit_finding_comment / delete_finding_comment for comments (only when asked); " +
  "get_finding_timeline for one finding's history, list_finding_events for an execution's event feed. " +
  "analyze_finding / analyze_execution queue server-side AI analysis with the account's AI key " +
  "(only when asked); get_finding_ai_analysis reads the latest. suggested_status is advisory — " +
  "do not call update_finding_status unless the user asked to triage. " +
  "generate_finding_fix writes a fix for a confirmed finding and open_finding_fix_pull_request opens its " +
  "pull request on GitHub (each only when asked); get_finding_fix reads the latest fix and its diff. " +
  "get_settings shows whether the AI key and GitHub PAT those need are set; update_settings changes settings (only when asked, " +
  "and only with values the user gave you). connect_openrouter connects an OpenRouter account through the browser " +
  "(only when asked; a pasted OpenRouter key through update_settings works too). " +
  "create_security_advisory / publish_security_advisory / publish_issue / publish_report / update_advisory / " +
  "update_advisory_visibility / delete_security_advisory only when asked; get_advisory, get_advisory_status " +
  "and get_report_channel are read-only. publish_report picks advisory or issue for the repository. " +
  "delete_job / delete_execution / delete_executions only when asked (jobs must be CANCELED or FINISHED). " +
  "update_execution_visibility changes a report's visibility (only when asked). " +
  "Repositories reach Satori through its GitHub App, SatoriCI (github.com/apps/satorici, published by the " +
  `satorici organization): when the user wants to connect repositories, give them ${GITHUB_APP_INSTALL_URL}; ` +
  "they install it themselves on GitHub, choosing the account or organization and the repositories, and the " +
  "installation binds to the installer's own Satori account. Then list_repos shows them. " +
  "list_playbooks/get_playbook browse ready-made catalog playbooks (use via " +
  "playbook_uri); scan_repository scans one named owner/repo; " +
  "recommend_repo_playbooks suggests catalog playbooks for a GitHub repo and open_playbook_pull_request " +
  "adds them as its .satori.yml through the Satori GitHub App (only when asked; unrelated to the local " +
  ".satori-llm.yml of recommend_playbook); " +
  "stop_scan / pause_scan / resume_scan / clean_scan manage an existing scan (only when asked); " +
  "stop_run cancels one RUN job and its in-flight executions, stop_all_runs every active run " +
  "(only when asked). " +
  "create_monitor schedules a playbook (only when asked); pause_monitor / resume_monitor / stop_monitor " +
  "manage an existing monitor and clean_monitor deletes its reports (only when asked). ";

const ORGANIZATION_INSTRUCTIONS =
  "Every tool acts on the active organization (whoami, list_organizations: ";

const TAIL_INSTRUCTIONS =
  "create_organization / rename_organization / delete_organization and add/update_role/remove " +
  "organization members only when asked. " +
  "Saved parameters/secrets (list_saved_inputs) are applied to every new job automatically; " +
  "change them with save_parameter/save_secret/delete_* only when asked. " +
  "Playbooks read both as ${{NAME}}. " +
  "A notify rule with to webhook://NAME sends a signed JSON event to a saved webhook (list_webhooks); " +
  "save_webhook / test_webhook / rotate_webhook_secret / delete_webhook only when asked. " +
  "create_ssh_session starts a remote sandbox container: run commands in it with " +
  "exec_in_session and always stop_ssh_session when done. ssh_into_execution returns " +
  "short-lived SSH credentials for a RUNNING execution (live debugging). " +
  "Output is always capped.";

/** The server's instructions; the remote one has no local tools and cannot switch organizations. */
export function instructions(mode: Mode = "local"): string {
  const local = mode === "local";
  return (
    HEAD_INSTRUCTIONS +
    (local ? LOCAL_INSTRUCTIONS : "") +
    ORGANIZATION_INSTRUCTIONS +
    (local ? LOCAL_ORGANIZATION : REMOTE_ORGANIZATION) +
    TAIL_INSTRUCTIONS +
    (local ? "" : REMOTE_NOTE)
  );
}

export const INSTRUCTIONS = instructions("local");

const int = () => z.number().int();
const optStr = () => z.string().nullish();
const optInt = () => int().nullish();
// Jobs, executions, findings and advisories: opaque public IDs (rest-api PUBLIC_IDS.md).
const publicId = () =>
  z
    .string()
    .regex(/^[0-9A-Za-z]{21}$/)
    .describe("ID de 21 caracteres alfanuméricos");
const optPublicId = () => publicId().nullish();
const parameters = () => z.record(z.string(), z.array(z.string())).nullish();
const secrets = () => z.record(z.string(), z.string()).nullish();
const playbookSource = {
  playbook_path: optStr(),
  playbook_yaml: optStr(),
  playbook_uri: optStr(),
};
const paging = (quantity = 25) => ({ quantity: int().default(quantity), page: int().default(1) });

const listExecutionsShape = {
  job_id: optPublicId(),
  status: z.array(z.string()).nullish(),
  report_status: optStr(),
  job_type: optStr(),
  from_: optStr(),
  to: optStr(),
  q: optStr(),
  visibility: optStr(),
  severity: optInt(),
  playbook: optStr(),
  tags: z.array(z.string()).nullish(),
  id_gt: optPublicId(),
  id_lt: optPublicId(),
  global_: z.boolean().default(false),
  order: optStr(),
  ...paging(),
};

const LIST_EXECUTIONS_DESCRIPTION = `List reports (executions), newest first.

In Satori, reports = executions. Use list_executions (or list_reports) to list reports.
status: any of QUEUED, RUNNING, FINISHED, CANCELED. report_status: PASS or FAIL.
job_type: RUN, SCAN, MONITOR, GITHUB or LOCAL. from_/to: ISO datetimes (from_ < to).
visibility: PUBLIC, PRIVATE or UNLISTED. severity: report severity 0-5 (0=Blocker, 1=Critical, 2=High, 3=Medium, 4=Low, 5=Info).
playbook: playbook filter. tags: key:value strings. id_gt/id_lt: an execution ID; only executions created after/before it.
global_: include public executions from others. order: ASC or DESC (default DESC).
q: free-text search. Max 25 per page; use next_page to continue.`;

function asContent(result: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
}

/** Tools that read or run on the user's machine: the remote server leaves them out. */
export const LOCAL_ONLY_TOOLS = ["run_local", "recommend_playbook"];

export function createServer({ mode = "local" }: { mode?: Mode } = {}): McpServer {
  const server = new McpServer({ name: "satori", version: "1.0.0" }, { instructions: instructions(mode) });

  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: S,
    handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ) => {
    if (mode === "remote" && LOCAL_ONLY_TOOLS.includes(name)) return;
    server.registerTool(name, { description, inputSchema }, (async (args: any) =>
      asContent(await handler(args))) as any);
  };

  tool("whoami", "Show which Satori account, profile and endpoint this server is using.", {}, () =>
    tools.whoami(),
  );

  tool(
    "get_settings",
    `The account's settings (read-only): whether a GitHub PAT is stored, the AI provider and model,
which providers have an API key, whether AI is \`ready\` (analyze_finding, analyze_execution and
generate_finding_fix are refused otherwise), and the notification destinations.
\`ai.playbooks\` is what official playbooks that call an LLM through Satori's proxy use by default:
OpenRouter \`model\` and pinned \`provider\` (null: the playbook's own) and \`budget\`, the most USD
each execution may spend (10 unless set). \`ai.openrouter\` is null until an OpenRouter account is
connected, else its \`state\` (active, rejected: connect again, unknown), label, limit,
limit_remaining, usage (USD) and expiry as OpenRouter reports them.
Secrets are never returned. When something is missing, the user sets it at \`settings_url\`, or
gives you the value for update_settings (OpenRouter: connect_openrouter).`,
    {},
    () => tools.getSettings(),
  );

  tool(
    "update_settings",
    `Change the account's settings. Only when the user asked, and only with values they gave you:
never invent, guess or reuse a token or key from elsewhere.

Pass only what changes; null clears a setting. github_token: the GitHub PAT used to publish
advisories and issues. ai_provider: anthropic, openai or openrouter (its model stays, or
becomes the provider's first one, unless ai_model_id is given; see get_settings \`ai.models\`).
ai_model_id alone changes the model of the current provider. ai_api_keys: provider -> API key,
anthropic, openai or openrouter (OpenRouter can also connect with OAuth: connect_openrouter);
null removes a key, and openrouter: null disconnects OpenRouter.
ai_playbooks_provider, ai_playbooks_budget: defaults for official playbooks that call an LLM
through Satori's proxy: the one OpenRouter provider to pin, and the most USD each execution may
spend (more than 0, at most 1000; 10 by default). The model is the playbook's own (or the job's
MODEL parameter). null resets one to its default.
notify: any of default (slack, email, discord or telegram), email, slack_workspace,
slack_channel, discord, telegram. name: the profile's display name.
automatically_open_fix_prs: open a pull request for each fix without asking.
Returns the settings as get_settings does; stored secrets are never echoed.`,
    {
      github_token: optStr(),
      ai_provider: optStr(),
      ai_model_id: optStr(),
      ai_api_keys: z.record(z.string(), z.string().nullable()).nullish(),
      notify: z
        .object({
          default: z.enum(["slack", "email", "discord", "telegram"]).nullable(),
          email: z.string().nullable(),
          slack_workspace: z.string().nullable(),
          slack_channel: z.string().nullable(),
          discord: z.string().nullable(),
          telegram: z.string().nullable(),
        })
        .partial()
        .strict()
        .nullish(),
      name: optStr(),
      automatically_open_fix_prs: z.boolean().nullish(),
      ai_playbooks_provider: optStr(),
      ai_playbooks_budget: z.number().gt(0).lte(tools.PLAYBOOKS_BUDGET_MAX).nullish(),
    },
    (args) => tools.updateSettings(args),
  );

  tool(
    "connect_openrouter",
    `Start connecting the user's OpenRouter account (only when asked). Returns \`url\`, OpenRouter's
consent page: tell the user to open it in their browser and approve; it expires in 10 minutes.
OpenRouter then returns the browser to the Satori dashboard, which finishes the connection and
stores the key (never shown to you). Afterwards get_settings shows \`ai.openrouter\`; AI analysis
uses it once ai_provider is openrouter. Connecting again replaces the key; update_settings
ai_api_keys {openrouter: null} disconnects, and the user revokes it at
https://openrouter.ai/settings/keys.`,
    {},
    () => tools.connectOpenrouter(),
  );

  tool(
    "recommend_playbook",
    `Recommend a quality-check playbook (lint, format, types, unit, security) for a repo.

Detects the stack in \`directory\` (default: the server's current directory) for Python,
JS/TS, Go, Java, C#, Rust, Ruby, PHP, Swift, C/C++ (CMake), Solidity (Foundry) or
Dart/Flutter, and
returns content for \`.satori-llm.yml\` (checks only — no \`install:\`) plus a \`checks\`
list explaining why each check is there. \`.satori.yml\` is for CI/manual: put \`install\`
there and \`import: [file://.satori-llm.yml]\` (see \`ci_playbook_yaml\`).

If \`.satori-llm.yml\` already exists (or a legacy \`.satori.yml\` with
\`# satori:recommended\`), returns \`changes\` instead of the full file; merge into
\`.satori-llm.yml\` yourself (\`move_install_to_ci\` means drop install from the LLM file).
Only questions the repo cannot answer come back in \`questions\`: ask the user in chat,
then call again with \`prefs\` (e.g. {"formatter": "black", "dead_code": false}). Prefs
are saved in the LLM playbook's \`# satori:recommended\` header. Never write files without
the user's approval.
Workflow: run_local \`.satori-llm.yml\` BEFORE changing code to capture a baseline.
If a check fails because a tool or deps are missing, install on the host and re-run —
do not add \`install:\` to \`.satori-llm.yml\`. After each change fix only the failures
that are not in the baseline. While iterating use run_local(changed=true), and a full
run_local once before finishing.`,
    { directory: optStr(), prefs: z.record(z.string(), z.any()).nullish() },
    (args) => tools.recommendPlaybook(args),
  );

  tool(
    "run_playbook",
    `Run a playbook on Satori and (optionally) wait for the result.

Provide EXACTLY ONE of playbook_path (local .yml file), playbook_yaml (inline YAML) or
playbook_uri (a catalog playbook such as satori://code/python/pyspector_v2.yml; see list_playbooks).
\`repository\` is an optional "owner/repo" to associate the run with (see list_repos).
If the run is still going after wait_seconds (max 600), call get_execution later.
Playbook syntax: read the satori-docs://playbooks/language resource first.
For security/analysis tools, prefer JSON/JSONL stdout flags
(satori-docs://playbooks/tool-output).
\`secrets\` (NAME -> value) are read like parameters (\${{NAME}}) but never stored with
the job and redacted from output; saved parameters/secrets are added automatically.
\`parameters\` is NAME -> list of values (pass a list already split, there is no delimiter
option); \`parameter_files\` (NAME -> local path) adds each non-empty line of a file as one
more value, for lists too long to pass inline.
Container (cpu, memory and environment_variables need a PRO or ENTERPRISE plan; image works on
any plan): cpu (256, 512, 1024, 2048, 4096, 8192 or 16384; default 1024), memory in MiB
(default 2048; must be a valid Fargate pair with cpu), image (default ubuntu:noble).
\`tags\` are key -> value words to find the run with later (list_executions tags "key:value").
\`timeout\` is the execution's limit in seconds (default: the playbook's settings.timeout).
\`expire\` deletes the report after "N hours", "N days" or "N weeks".
\`notify\` replaces the playbook's settings.notify: each rule has \`to\` (slack://WORKSPACE:CHANNEL,
email://user@example.com, discord://CHANNEL, telegram://CHAT_ID or webhook://NAME, a webhook from
list_webhooks) and optionally \`result\`
(pass or fail; both when omitted), \`severity\` and \`watch\` (finish, the default, and/or
issue-status, which fires when a finding is marked TP).
visibility: PUBLIC, PRIVATE or UNLISTED (default PRIVATE). \`count\` runs the playbook that many
times (ENTERPRISE only above 1); the result then lists execution_ids and waits on the first.
delete_report / delete_output drop the report or the output once the run ends, so
get_execution / get_execution_output have nothing to show for it; only when the user asked.`,
    {
      ...playbookSource,
      repository: optStr(),
      parameters: parameters(),
      parameter_files: z.record(z.string(), z.string()).nullish(),
      secrets: secrets(),
      regions: z.array(z.string()).nullish(),
      cpu: optInt(),
      memory: optInt(),
      image: optStr(),
      environment_variables: z.record(z.string(), z.string()).nullish(),
      tags: z.record(z.string(), z.string()).nullish(),
      timeout: optInt(),
      expire: optStr(),
      notify: z
        .array(
          z.object({
            to: z.string().min(1),
            result: z.enum(["pass", "fail"]).nullish(),
            severity: z.array(z.enum(["info", "low", "medium", "high", "critical", "blocker"])).nullish(),
            watch: z.array(z.enum(["issue-status", "finish"])).min(1).nullish(),
          }),
        )
        .nullish(),
      visibility: optStr(),
      count: int().default(1),
      delete_report: z.boolean().default(false),
      delete_output: z.boolean().default(false),
      wait: z.boolean().default(true),
      wait_seconds: int().default(120),
    },
    (args) => tools.runPlaybook(args),
  );

  tool(
    "run_local",
    `Run a playbook's commands on THIS machine, upload the results and return the execution.

Unlike run_playbook, commands execute locally with the user's privileges, so only run
playbooks the user asked for or that you wrote for them. Provide EXACTLY ONE of
playbook_path, playbook_yaml or playbook_uri. Working directory: \`repository\`
("owner/repo", shallow-cloned to a temp dir) OR \`directory\` (existing local dir);
default is the server's current directory. Without \`repository\`, the run is linked to the
GitHub repo of the working directory's git \`origin\` remote, if any. \`run\` limits execution to test paths with
those prefixes. timeout_seconds max 3600.
\`changed\` (needs \`directory\` or the current directory, not \`repository\`) runs only what your
changes affect: it passes the files changed since \`since\` (default HEAD: uncommitted and
untracked) as \${{CHANGED_FILES}} and the ref as \${{CHANGED_SINCE}}, replacing the playbook's own
defaults for them, so checks that read them narrow themselves. It runs everything when nothing
changed or a manifest, lockfile, tool config or playbook did; \`scope\` in the result says which
(mode changed or full, reason). Use it while iterating and a full run before finishing.
\`tags\` are key -> value words to find the run with later; visibility: PUBLIC, PRIVATE or UNLISTED (default PRIVATE).
Returns the same shape as run_playbook; analyze with get_execution_output and list_findings.`,
    {
      ...playbookSource,
      repository: optStr(),
      directory: optStr(),
      parameters: parameters(),
      run: z.array(z.string()).nullish(),
      changed: z.boolean().default(false),
      since: optStr(),
      tags: z.record(z.string(), z.string()).nullish(),
      visibility: optStr(),
      timeout_seconds: int().default(tools.LOCAL_DEFAULT_TIMEOUT),
    },
    (args) => tools.runLocal(args),
  );

  tool(
    "get_execution",
    "Status and assertion results of an execution (no logs; use get_execution_output).",
    { execution_id: publicId() },
    (args) => tools.getExecution(args),
  );

  tool("list_executions", LIST_EXECUTIONS_DESCRIPTION, listExecutionsShape, (args) => tools.listExecutions(args));

  tool(
    "list_reports",
    "Alias for list_executions. In Satori, reports = executions.",
    listExecutionsShape,
    (args) => tools.listExecutions(args),
  );

  tool(
    "stop_execution",
    "Cancel a RUNNING execution (e.g. after run_playbook with wait=false).",
    { execution_id: publicId() },
    (args) => tools.stopExecution(args),
  );

  tool(
    "update_execution_visibility",
    `Change an execution/report's visibility (PUBLIC, PRIVATE, UNLISTED or CONTRIBUTORS).

CONTRIBUTORS shows it only to the owner and to the GitHub contributors of its repository, who
open it by link while logged in with GitHub. It needs a public repository: the API answers 422
for a private one or an execution without a repository.

Only when the user asked.`,
    { execution_id: publicId(), visibility: z.string() },
    (args) => tools.updateExecutionVisibility(args),
  );

  tool(
    "delete_execution",
    `Permanently delete one execution/report.

Only when the user asked. Soft-fails if RUNNING — stop_execution first.`,
    { execution_id: publicId() },
    (args) => tools.deleteExecution(args),
  );

  tool(
    "delete_executions",
    `Bulk-delete executions by id (max ${tools.MAX_DELETE_EXECUTIONS}).

Only when the user asked. RUNNING ids in the list are skipped by the API.`,
    { execution_ids: z.array(publicId()).min(1) },
    (args) => tools.deleteExecutions(args),
  );

  tool(
    "get_execution_playbook",
    "The playbook YAML an execution ran (capped), to debug or iterate on it.",
    { execution_id: publicId() },
    (args) => tools.getExecutionPlaybook(args),
  );

  tool(
    "get_execution_output",
    `Read execution logs, always capped.

Without \`test\`, returns only an index of tests with line counts per stream.
With \`test\` (a test path such as "cmd.0", or "cmd.0.stderr" to pick a stream),
returns the last \`tail_lines\` (max 500, 20k chars) lines of \`stream\`.
Use offset_from_end (from next_offset_from_end) to page backwards.`,
    {
      execution_id: publicId(),
      test: optStr(),
      stream: z.string().default("stdout"),
      tail_lines: int().default(100),
      offset_from_end: int().default(0),
    },
    (args) => tools.getExecutionOutput(args),
  );

  tool(
    "list_findings",
    `List findings (severity 0-5, where 0=BLOCKER … 5=INFO, or the names).

status: OPEN, INVESTIGATING, TP, FIXED, FP, ACCEPTED.
exploitability: UNKNOWN, EXPLOITABLE, NOT_EXPLOITABLE, INCONCLUSIVE.
source: ASSERT (playbook assertion failures) or TOOL (findings parsed from tool output).
order: ASC or DESC by creation time.
reported: true lists the findings with a report published to GitHub (advisory or issue), false
the ones without. public_repository: true lists the findings with a repository that is not a
known private one (a cloud scan has no repository, so it is left out), false only the known
private ones. The list is the active organization's, or only the caller's own findings on a
personal account. Each row carries its repository and reported. The findings left to report
are exploitability=EXPLOITABLE with reported=false and public_repository=true.`,
    {
      execution_id: optPublicId(),
      severity: z.array(z.union([int(), z.string()])).nullish(),
      status: optStr(),
      exploitability: optStr(),
      source: optStr(),
      order: optStr(),
      reported: z.boolean().nullish(),
      public_repository: z.boolean().nullish(),
      ...paging(),
    },
    (args) => tools.listFindings(args),
  );

  tool(
    "get_finding",
    "Details of one finding plus its recent timeline (status changes and comments).",
    { finding_id: publicId(), include_timeline: z.boolean().default(true) },
    (args) => tools.getFinding(args),
  );

  tool(
    "get_finding_timeline",
    `Status changes and comments for a finding (capped), without the finding body.

Prefer this when you only need history; use get_finding for full details.`,
    { finding_id: publicId() },
    (args) => tools.getFindingTimeline(args),
  );

  tool(
    "update_finding_status",
    `Triage a finding: set its status, optionally adding a comment explaining why.

status: OPEN, INVESTIGATING, TP (true positive), FIXED, FP (false positive) or ACCEPTED.
Changes shared triage state; use only when the user asked to triage this finding.`,
    { finding_id: publicId(), status: z.string(), comment: optStr() },
    (args) => tools.updateFindingStatus(args),
  );

  tool(
    "update_finding",
    `Update a finding's status, severity, assignee and/or exploitability (no comment).

Only when the user asked. Provide at least one of status, severity (0-5, or null to clear),
assignee_id (null to clear) or exploitability (UNKNOWN, EXPLOITABLE, NOT_EXPLOITABLE,
INCONCLUSIVE). exploitability_reason is required unless exploitability is UNKNOWN and is recorded
in the finding timeline. To triage and comment together, use update_finding_status.`,
    {
      finding_id: publicId(),
      status: optStr(),
      severity: optInt(),
      assignee_id: optInt(),
      exploitability: optStr(),
      exploitability_reason: optStr(),
    },
    (args) => tools.updateFinding(args),
  );

  tool(
    "list_finding_events",
    `Event feed for an execution's findings (CREATED, STATUS_CHANGED, SEVERITY_CHANGED, ASSIGNED, …).

Does not include comments — use get_finding_timeline for those. Requires execution_id.
order: ASC or DESC. Max 25 per page.`,
    {
      execution_id: publicId(),
      order: optStr(),
      ...paging(),
    },
    (args) => tools.listFindingEvents(args),
  );

  tool(
    "add_finding_comment",
    `Post a comment on a finding without changing its status.

Use only when the user asked to comment. To triage and comment together, use
update_finding_status with comment=... instead.`,
    { finding_id: publicId(), body: z.string() },
    (args) => tools.addFindingComment(args),
  );

  tool(
    "edit_finding_comment",
    `Edit one of your own comments on a finding (author-only).

Only when the user asked.`,
    { finding_id: publicId(), comment_id: int(), body: z.string() },
    (args) => tools.editFindingComment(args),
  );

  tool(
    "delete_finding_comment",
    `Soft-delete one of your own comments on a finding (author-only).

Only when the user asked.`,
    { finding_id: publicId(), comment_id: int() },
    (args) => tools.deleteFindingComment(args),
  );

  tool(
    "get_finding_ai_analysis",
    `Latest AI analysis for a finding (PENDING, COMPLETED or FAILED).

Uses the account's configured AI provider. 404 if none exists yet — call
analyze_finding when the user asks to analyze. suggested_status is advisory only.`,
    { finding_id: publicId() },
    (args) => tools.getFindingAiAnalysis(args),
  );

  tool(
    "analyze_finding",
    `Queue AI analysis for one finding (uses the account's AI API key; costs apply).

Only when the user asked to analyze. force=true queues again even if one is pending
or completed. With wait (default true), polls until COMPLETED/FAILED or wait_seconds
(max 600). suggested_status is advisory — do not update_finding_status unless asked.`,
    {
      finding_id: publicId(),
      force: z.boolean().default(false),
      wait: z.boolean().default(true),
      wait_seconds: int().default(tools.AI_ANALYSIS_DEFAULT_WAIT),
    },
    (args) => tools.analyzeFinding(args),
  );

  tool(
    "analyze_execution",
    `Queue AI analysis for an execution's findings in one provider call (account AI key; costs apply).

Only when the user asked to analyze. Optional finding_ids (max 20); otherwise the API
picks up to 20 by severity. force, wait and wait_seconds work as in analyze_finding.
Returns items, skipped and omitted. suggested_status is advisory only.`,
    {
      execution_id: publicId(),
      finding_ids: z.array(publicId()).nullish(),
      force: z.boolean().default(false),
      wait: z.boolean().default(true),
      wait_seconds: int().default(tools.AI_ANALYSIS_DEFAULT_WAIT),
    },
    (args) => tools.analyzeExecution(args),
  );

  tool(
    "get_finding_fix",
    `Latest fix written for a finding (PENDING, COMPLETED or FAILED), with its diff.

The diff is what the pull request would change in one file of the repository's default
branch. source is TOOL (the finding's tool proved it) or AI. pr_url is set once the pull
request is open. 404 if none exists yet.`,
    { finding_id: publicId() },
    (args) => tools.getFindingFix(args),
  );

  tool(
    "generate_finding_fix",
    `Write a fix for the file a confirmed (TP) finding points at.

Only when the user asked for a fix. Uses the fix the finding's tool proved when it still
applies; otherwise the account's AI provider writes it (costs apply). Needs the Satori
GitHub App on the repository. Returns the existing fix unless force=true; a fix with a
pull request is final. With wait (default true), polls until COMPLETED/FAILED or
wait_seconds (max 600). Show the diff to the user; it does not open a pull request.`,
    {
      finding_id: publicId(),
      force: z.boolean().default(false),
      wait: z.boolean().default(true),
      wait_seconds: int().default(tools.AI_ANALYSIS_DEFAULT_WAIT),
    },
    (args) => tools.generateFindingFix(args),
  );

  tool(
    "open_finding_fix_pull_request",
    `Open a pull request on GitHub with the latest COMPLETED fix of a finding.

Only when the user asked for the pull request, after they saw the diff. The Satori GitHub
App commits it on a satori/fix-... branch (needs Contents and Pull requests write);
Satori never merges it. Returns the same pull request when it is already open. Fails
when the file changed since the fix was written: generate the fix again with force=true.`,
    { finding_id: publicId() },
    (args) => tools.openFindingFixPullRequest(args),
  );

  tool(
    "list_jobs",
    `List jobs, newest first (a job is the parent of executions; use it to recover a job_id).

type: RUN, SCAN or MONITOR. visibility: PUBLIC, PRIVATE or UNLISTED.
Max 25 per page; use next_page to continue.`,
    { type: optStr(), visibility: optStr(), ...paging() },
    (args) => tools.listJobs(args),
  );

  tool(
    "get_job",
    "A job and its 5 most recent executions (no playbook body; see get_execution_playbook).",
    { job_id: publicId() },
    (args) => tools.getJob(args),
  );

  tool(
    "delete_job",
    `Permanently delete a job (RUN, SCAN, MONITOR or LOCAL) and its S3 data.

Only when the user asked. Soft-fails unless status is CANCELED or FINISHED.`,
    { job_id: publicId() },
    (args) => tools.deleteJob(args),
  );

  tool(
    "scan_repository",
    `Start a scan of a GitHub repository with a playbook. Returns immediately.

\`repository\` is required, as "owner/repo" (see list_repos), or "owner/*" to scan
the HEAD of every repository of owner (up to 100) in one job; only use "owner/*"
when the user asked for all of an owner's repositories. Optionally provide
EXACTLY ONE of playbook_path, playbook_yaml or playbook_uri (e.g.
satori://code/python/pyspector_v2.yml, see list_playbooks). When none are given,
the API uses the repository root .satori.yml (each repository's own for "owner/*",
skipping repositories without one). \`quantity\` is how many executions to create
(max 10; always 1 per repository for "owner/*"). Poll with get_job(job_id) /
list_executions(job_id=...); results via get_execution.
\`secrets\` work as in run_playbook; saved parameters/secrets for each repository are
added automatically.
Container (cpu, memory and environment_variables need a PRO or ENTERPRISE plan; image works on
any plan): cpu (256, 512, 1024, 2048, 4096, 8192 or 16384; default 1024), memory in MiB
(default 2048; must be a valid Fargate pair with cpu), image (default ubuntu:noble).
visibility: PUBLIC, PRIVATE or UNLISTED (default PRIVATE).`,
    {
      repository: z.string(),
      ...playbookSource,
      parameters: parameters(),
      secrets: secrets(),
      regions: z.array(z.string()).nullish(),
      cpu: optInt(),
      memory: optInt(),
      image: optStr(),
      environment_variables: z.record(z.string(), z.string()).nullish(),
      visibility: optStr(),
      quantity: int().default(1),
    },
    (args) => tools.scanRepository(args),
  );

  tool(
    "list_scans",
    "List scan jobs, newest first (same as list_jobs with type=SCAN).",
    { visibility: optStr(), ...paging() },
    (args) => tools.listScans(args),
  );

  tool(
    "stop_scan",
    `Cancel a scan job so it stops launching new executions.

Only when the user asked. Also cancels the scan's RUNNING executions; finished reports
are kept. Soft-fails if the scan is already CANCELED or FINISHED.`,
    { scan_id: publicId() },
    (args) => tools.stopScan(args),
  );

  tool(
    "stop_run",
    `Cancel a RUN job and its in-flight executions.

Only when the user asked. Soft-fails if the run is already CANCELED or FINISHED.`,
    { run_id: publicId() },
    (args) => tools.stopRun(args),
  );

  tool(
    "stop_all_runs",
    `Cancel every active RUN job among the newest ${tools.STOP_ALL_RUNS_WINDOW}.

Only when the user asked. Scans and monitors are left alone; use stop_scan for a scan.`,
    {},
    () => tools.stopAllRuns(),
  );

  tool(
    "pause_scan",
    `Pause a RUNNING scan (no new executions until resume_scan).

Only when the user asked. Soft-fails if the scan is not RUNNING.`,
    { scan_id: publicId() },
    (args) => tools.pauseScan(args),
  );

  tool(
    "resume_scan",
    `Resume a PAUSED scan. Only when the user asked. Soft-fails if not PAUSED.`,
    { scan_id: publicId() },
    (args) => tools.resumeScan(args),
  );

  tool(
    "clean_scan",
    `Delete this scan's non-RUNNING reports (executions). Does not delete the scan job.

Only when the user asked. RUNNING executions are skipped by the API.`,
    { scan_id: publicId() },
    (args) => tools.cleanScan(args),
  );

  tool(
    "pause_monitor",
    `Pause a RUNNING monitor (no scheduled runs until resume_monitor).

Only when the user asked. Soft-fails if the monitor is not RUNNING.`,
    { monitor_id: publicId() },
    (args) => tools.pauseMonitor(args),
  );

  tool(
    "resume_monitor",
    `Resume a PAUSED monitor. Only when the user asked. Soft-fails if not PAUSED.`,
    { monitor_id: publicId() },
    (args) => tools.resumeMonitor(args),
  );

  tool(
    "stop_monitor",
    `Cancel a monitor for good: it stops scheduling runs and cannot be resumed (pause_monitor is the reversible one).

Only when the user asked. Soft-fails if the monitor is already CANCELED or FINISHED.`,
    { monitor_id: publicId() },
    (args) => tools.stopMonitor(args),
  );

  tool(
    "clean_monitor",
    `Delete this monitor's non-RUNNING reports (executions). Does not delete the monitor job.

Only when the user asked. RUNNING executions are skipped by the API. Use delete_job after the monitor is CANCELED or FINISHED.`,
    { monitor_id: publicId() },
    (args) => tools.cleanMonitor(args),
  );

  tool(
    "list_playbooks",
    `Search the catalog of ready-made playbooks (satori://...) instead of writing YAML.

q: case-insensitive match on id, name or description. category: e.g. api, code, cloud.
Run one with run_playbook/scan_repository(playbook_uri=...); read details with get_playbook.`,
    { q: optStr(), category: optStr(), ...paging() },
    (args) => tools.listPlaybooks(args),
  );

  tool(
    "get_playbook",
    "Details and YAML of a catalog playbook (satori://... URI or its id), capped.",
    { playbook_uri: z.string() },
    (args) => tools.getPlaybook(args),
  );

  tool(
    "list_advisories",
    `List external issues you already created from findings (read-only).

kind: SECURITY_ADVISORY or ISSUE. provider: GITHUB. order: ASC or DESC.
Optional finding_id or execution_id filters. Returns titles and links (external_url),
not the full advisory text; use get_advisory for details.

Each row carries GitHub's side as of the last sync: remote_state, reported_at,
last_comment_at / last_comment_by and last_word (REPORTER = we commented last, OTHER = someone
else did, null = no comments). reported=true lists the published ones, false the drafts.
remote_state (e.g. triage, closed, open), last_word (REPORTER, OTHER or NONE) and
order_by (created_at, reported_at, last_comment_at) work on those fields: the reports waiting
on us are reported=true with last_word=OTHER. The sync runs when the dashboard's issues page
is opened; get_advisory_status refreshes one.`,
    {
      execution_id: optPublicId(),
      finding_id: optPublicId(),
      kind: optStr(),
      provider: optStr(),
      order: optStr(),
      reported: z.boolean().nullish(),
      remote_state: optStr(),
      last_word: optStr(),
      order_by: optStr(),
      ...paging(),
    },
    (args) => tools.listAdvisories(args),
  );

  tool(
    "get_advisory",
    `Details of one external issue / security advisory, with advisory_url. The description is
capped at ${MAX_ADVISORY_DESCRIPTION_CHARS} chars unless full_description=true (use that before update_advisory).`,
    { advisory_id: publicId(), full_description: z.boolean().nullish() },
    (args) => tools.getAdvisory(args),
  );

  tool(
    "create_security_advisory",
    `Create a local GitHub security-advisory draft from a finding (PRO/ENTERPRISE).

Only when the user asked. Derives title/description from the finding (and completed AI
analysis if any). Optional visibility (PUBLIC, PRIVATE, UNLISTED or CONTRIBUTORS; default
UNLISTED; CONTRIBUTORS as in update_advisory_visibility).
Does not contact GitHub — call publish_security_advisory when asked to publish.
Creating a draft can promote a PRIVATE execution to UNLISTED. If one already exists
for the finding, returns the existing row.`,
    { finding_id: publicId(), visibility: optStr() },
    (args) => tools.createSecurityAdvisory(args),
  );

  tool(
    "publish_security_advisory",
    `Submit an existing security-advisory draft to GitHub (PRO/ENTERPRISE; needs GitHub PAT in Settings).

Only when the user asked to publish. Uses finding_id (not advisory_id). Requires a
prior create_security_advisory draft. On Satori a PRIVATE or UNLISTED advisory becomes
CONTRIBUTORS (the owner plus the repository's GitHub contributors) when GitHub lists them.
Returns external_url on success.`,
    { finding_id: publicId() },
    (args) => tools.publishSecurityAdvisory(args),
  );

  tool(
    "publish_issue",
    `Report a finding through a PUBLIC GitHub issue (PRO/ENTERPRISE; needs GitHub PAT in Settings).

Only when the user asked to publish it as an issue. For repositories without private
vulnerability reporting: the issue only says there is a security problem and links to the
report on Satori. The report and its execution become CONTRIBUTORS (the owner plus the
repository's GitHub contributors, logged in to Satori) unless they are PUBLIC. When GitHub does
not list the contributors (a private repository) they keep their visibility, except a PRIVATE
report, which becomes UNLISTED so the link opens. Uses finding_id; creates the draft when the finding has none. A finding is published once, as an advisory or as an issue.
Returns external_url on success.`,
    { finding_id: publicId() },
    (args) => tools.publishIssue(args),
  );

  tool(
    "publish_report",
    `Report a finding to GitHub through the channel its repository takes (PRO/ENTERPRISE; needs
GitHub PAT in Settings).

Only when the user asked to publish. A security advisory when the repository accepts private
vulnerability reports (the draft needs its severity and CVSS vector, as in
publish_security_advisory), else a PUBLIC issue as in publish_issue. Uses finding_id; creates
the draft when the finding has none. kind in the result says which one was used
(SECURITY_ADVISORY or ISSUE). Returns external_url on success.`,
    { finding_id: publicId() },
    (args) => tools.publishReport(args),
  );

  tool(
    "get_report_channel",
    `How a finding's repository takes a report, without publishing (needs GitHub PAT in Settings).

channel is SECURITY_ADVISORY when the repository accepts private vulnerability reports
(private_vulnerability_reporting=true), else ISSUE. Asked to GitHub on every call.`,
    { finding_id: publicId() },
    (args) => tools.getReportChannel(args),
  );

  tool(
    "get_advisory_status",
    `Live GitHub state of a published report, advisory or issue (e.g. triage, closed, open).

Needs a GitHub PAT in Settings. advisory_id from get_advisory / list_advisories.
Also stores the state and the last comment, so list_advisories and get_advisory show them.`,
    { advisory_id: publicId() },
    (args) => tools.getAdvisoryStatus(args),
  );

  tool(
    "update_advisory_visibility",
    `Change an advisory's visibility (PUBLIC, PRIVATE, UNLISTED or CONTRIBUTORS).

Only when the user asked. Does not change the GitHub remote advisory.
CONTRIBUTORS shows it only to the owner and to the GitHub contributors of its repository, who
open it by link while logged in with GitHub. It needs a public repository: the API answers 422
for a private one or an advisory without a repository.`,
    { advisory_id: publicId(), visibility: z.string() },
    (args) => tools.updateAdvisoryVisibility(args),
  );

  tool(
    "update_advisory",
    `Edit a draft advisory's title, description (Markdown), severity and/or CVSS vector, e.g. to
humanize the generated technical detail before publishing. Each field passed replaces the whole value.
severity: low, medium, high or critical (independently assessed advisory severity).
cvss_vector: CVSS 4.0 Base vector, e.g. CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N.

Only when the user asked. Drafts only; a published advisory is edited on GitHub. Read the full
text first with get_advisory(full_description=true).`,
    {
      advisory_id: publicId(),
      title: optStr(),
      description: optStr(),
      severity: optStr(),
      cvss_vector: optStr(),
    },
    (args) => tools.updateAdvisory(args),
  );

  tool(
    "delete_security_advisory",
    `Delete the security advisory for a finding (PRO/ENTERPRISE; by finding_id).

Only when the user asked. Removes the local row and best-effort closes on GitHub (warning if that fails).`,
    { finding_id: publicId() },
    (args) => tools.deleteSecurityAdvisory(args),
  );

  tool(
    "list_monitors",
    "List monitor jobs with their schedule `expression` (read-only; same as list_jobs type=MONITOR).",
    { visibility: optStr(), ...paging() },
    (args) => tools.listMonitors(args),
  );

  tool(
    "create_monitor",
    `Create a monitor: a playbook Satori runs on a schedule (UTC), each run a new execution/report.

Only when the user asked. Provide EXACTLY ONE of playbook_path, playbook_yaml or playbook_uri.
\`expression\` is rate(N minute|hour|day[s]) or cron(<5-field cron>), e.g. rate(1 hour) or
cron(0 3 * * *). Without it the playbook's settings.monitor, settings.rate or settings.cron is
used (a catalog playbook_uri needs an explicit expression). visibility: PUBLIC, PRIVATE or
UNLISTED (default PRIVATE). Saved parameters/secrets are added automatically.
Container (cpu, memory and environment_variables need a PRO or ENTERPRISE plan; image works on
any plan): cpu (256, 512, 1024, 2048, 4096, 8192 or 16384; default 1024), memory in MiB
(default 2048; must be a valid Fargate pair with cpu), image (default ubuntu:noble).
\`tags\` are key -> value words on every report of the monitor. \`timeout\` is each execution's
limit in seconds (default: the playbook's settings.timeout).`,
    {
      ...playbookSource,
      expression: optStr(),
      parameters: parameters(),
      secrets: secrets(),
      regions: z.array(z.string()).nullish(),
      cpu: optInt(),
      memory: optInt(),
      image: optStr(),
      environment_variables: z.record(z.string(), z.string()).nullish(),
      tags: z.record(z.string(), z.string()).nullish(),
      timeout: optInt(),
      visibility: optStr(),
    },
    (args) => tools.createMonitor(args),
  );

  tool(
    "list_repos",
    `List repositories (owner/repo) Satori can target, with their last execution.

Repositories appear after the Satori GitHub App is installed on them (${GITHUB_APP_INSTALL_URL}).
order: ASC or DESC by last activity.`,
    { order: optStr(), ...paging(50) },
    (args) => tools.listRepos(args),
  );

  tool(
    "recommend_repo_playbooks",
    `Suggest ready-made catalog playbooks (satori://) for a GitHub repository, from its languages.

repository: "owner/repo". Read through the Satori GitHub App, which must be installed on the
repository (the error's hint has the install link). The featured analyzer of a language comes
first, then generic ones (secrets, dependencies). When the repository already has a root
.satori.yml, has_playbook is true and nothing is recommended. Show the list to the user; then
open_playbook_pull_request adds the ones they choose.`,
    { repository: z.string() },
    (args) => tools.recommendRepoPlaybooks(args),
  );

  tool(
    "open_playbook_pull_request",
    `Open a pull request that adds a root .satori.yml importing catalog playbooks to a GitHub repository.

Only when the user asked for it, with the satori:// URIs they chose (see recommend_repo_playbooks;
at most ${tools.MAX_REPO_PLAYBOOKS}, parameter-less catalog playbooks only). The Satori GitHub App commits it on the
${tools.PLAYBOOK_PR_BRANCH} branch (needs Contents and Pull requests write) and never merges it.
Returns the already-open pull request instead of a second one. Refused when the repository
already has a .satori.yml.`,
    { repository: z.string(), playbooks: z.array(z.string()).min(1).max(20) },
    (args) => tools.openPlaybookPullRequest(args),
  );

  const savedRepository = { repository: optStr() };
  const savedScopeDoc = `Without \`repository\` these are the user's own values, applied to every job;
with "owner/repo" they apply only to that repository's runs and scans. Request values win
over saved ones, and a repository's over the user's.`;

  tool(
    "list_organizations",
    `List your personal account and the organizations you are a member of (id, name, plan, your
role) and the \`active\` one every other tool acts on (null: your own account). Personal
accounts are \`personal: true\` with their \`owner\`, named "Personal (owner)": yours (you are
its OWNER) and other users' you were added to. The active organization comes from
the CLI config (use_organization / use_personal_account, or \`satori organization ID use\`)
or SATORI_ORGANIZATION.`,
    {},
    () => tools.listOrganizations(),
  );

  tool(
    "get_organization",
    "Name, plan and your role in an organization you are a member of.",
    { organization_id: int() },
    (args) => tools.getOrganization(args),
  );

  tool(
    "list_organization_members",
    "List an organization's members (user_id, name, email, role).",
    { organization_id: int() },
    (args) => tools.listOrganizationMembers(args),
  );

  tool(
    "create_organization",
    `Create an organization; you become its OWNER. Needs your own account on the ENTERPRISE plan.

Only when the user asked. Does not switch to it; call use_organization for that.`,
    { name: z.string() },
    (args) => tools.createOrganization(args),
  );

  tool(
    "rename_organization",
    "Rename an organization (OWNER or ADMIN).\n\nOnly when the user asked.",
    { organization_id: int(), name: z.string() },
    (args) => tools.renameOrganization(args),
  );

  tool(
    "delete_organization",
    `Permanently delete an organization and all of its jobs, reports and findings (OWNER only).

Only when the user asked. confirm_name must be the organization's exact name. If it was the
active organization, you are switched back to your own account.`,
    { organization_id: int(), confirm_name: z.string() },
    (args) => tools.deleteOrganization(args),
  );

  tool(
    "add_organization_member",
    `Add a user by email or by GitHub username, exactly one of the two (they must have logged in to Satori before). role: ${tools.ROLES.join(", ")} (default MEMBER).
To share your personal account, use its id from list_organizations: it takes ADMIN and MEMBER
only, on any plan, and members act under your plan.

Only when the user asked. OWNER or ADMIN only; only an OWNER can add an OWNER.`,
    { organization_id: int(), email: z.string().optional(), github: z.string().optional(), role: z.string().optional() },
    (args) => tools.addOrganizationMember(args),
  );

  tool(
    "update_organization_member_role",
    `Change a member's role (${tools.ROLES.join(", ")}).

Only when the user asked. Only an OWNER grants or revokes OWNER; an organization keeps at least one.`,
    { organization_id: int(), user_id: int(), role: z.string() },
    (args) => tools.updateOrganizationMemberRole(args),
  );

  tool(
    "remove_organization_member",
    `Remove a member by user_id, or leave the organization with your own user_id.

Only when the user asked. An organization keeps at least one OWNER.`,
    { organization_id: int(), user_id: int() },
    (args) => tools.removeOrganizationMember(args),
  );

  tool(
    "use_organization",
    `Make every other tool act on this organization. Saved to the CLI config like
\`satori organization ID use\`, so the CLI follows it too.`,
    { organization_id: int() },
    (args) => tools.useOrganization(args),
  );

  tool(
    "use_personal_account",
    `Act on your own account again instead of an organization. Saved to the CLI config like
\`satori organizations personal\`.`,
    {},
    () => tools.usePersonalAccount(),
  );

  tool(
    "list_saved_inputs",
    `List saved parameters (with values) and saved secrets (names only; values are write-only).

${savedScopeDoc}`,
    savedRepository,
    (args) => tools.listSavedInputs(args),
  );

  tool(
    "save_parameter",
    `Save (create or replace) a parameter added to every new job. Only when the user asks.

Parameters are stored with each job and shown in its details: use save_secret for
credentials. ${savedScopeDoc}`,
    { name: z.string(), values: z.array(z.string()).min(1), ...savedRepository },
    (args) => tools.saveParameter(args),
  );

  tool(
    "delete_parameter",
    "Delete a saved parameter (only when the user asks). `repository` selects the scope.",
    { name: z.string(), ...savedRepository },
    (args) => tools.deleteParameter(args),
  );

  tool(
    "save_secret",
    `Save (create or replace) a secret added to every new job. Only when the user asks.

The value is encrypted and can't be read back; playbooks read it as \${{NAME}} and it is
redacted from output. NAME: letters, digits and _, not starting with a digit.
Local runs (run_local) don't get secrets. ${savedScopeDoc}`,
    { name: z.string(), value: z.string().min(1), ...savedRepository },
    (args) => tools.saveSecret(args),
  );

  tool(
    "delete_secret",
    "Delete a saved secret (only when the user asks). `repository` selects the scope.",
    { name: z.string(), ...savedRepository },
    (args) => tools.deleteSecret(args),
  );

  tool(
    "list_webhooks",
    `List the saved webhooks: name, URL, header names (values are write-only), wrap and
include_findings.

A webhook is what a notify rule with \`to: "webhook://NAME"\` sends a signed JSON event to
(execution.finished, or issue.status_changed with watch issue-status). They belong to the
active account, so an organization shares them.`,
    {},
    () => tools.listWebhooks(),
  );

  tool(
    "save_webhook",
    `Save a webhook, or replace everything but its signing secret. Only when the user asks, and
only with the URL and header values they gave you: never invent or reuse a key from elsewhere.

\`name\`: lowercase letters, digits, - and _. \`url\` must be https and public. \`headers\` are sent
with every delivery (e.g. {"Authorization": "Bearer KEY"}); replacing a webhook replaces all
of them, so pass every header again. \`wrap\` sends {FIELD: "<the event as a JSON string>"}
for a receiver that only takes one field. \`include_findings\` adds the findings to
execution.finished. Creating one returns \`secret\`, the signing secret, once: show it to the
user. In an organization only an OWNER or ADMIN can do this.`,
    {
      name: z.string(),
      url: z.string(),
      headers: z.record(z.string(), z.string().min(1)).nullish(),
      wrap: optStr(),
      include_findings: z.boolean().nullish(),
    },
    (args) => tools.saveWebhook(args),
  );

  tool(
    "test_webhook",
    `Send a webhook.test event to a saved webhook now (only when the user asks). Returns
\`delivered\`, and the receiver's HTTP \`status\` or an \`error\`.`,
    { name: z.string() },
    (args) => tools.testWebhook(args),
  );

  tool(
    "rotate_webhook_secret",
    `Replace the signing secret of a webhook (only when the user asks). Deliveries are signed
with the new one at once, so the receiver must be updated. Returns the new \`secret\` once:
show it to the user.`,
    { name: z.string() },
    (args) => tools.rotateWebhookSecret(args),
  );

  tool(
    "delete_webhook",
    "Delete a saved webhook (only when the user asks). Rules that name it are then skipped.",
    { name: z.string() },
    (args) => tools.deleteWebhook(args),
  );

  tool(
    "create_ssh_session",
    `Start a remote sandbox container on Satori and (optionally) wait until it accepts commands
(READY with a host; startup can take a few minutes).

Container settings are optional: cpu (256, 512, 1024, 2048, 4096, 8192 or 16384; default 1024),
memory in MiB (default 2048; must be a valid Fargate pair with cpu), storage in GiB (20-200),
image (default ubuntu:noble), os (linux or windows), environment_variables.
\`regions\` limits where it may run; \`timeout\` is the session lifetime in seconds.
With save_files, changed files are kept after the session stops.
Then run commands with exec_in_session, and ALWAYS call stop_ssh_session when done.`,
    {
      cpu: optInt(),
      memory: optInt(),
      storage: optInt(),
      image: optStr(),
      os: z.enum(["linux", "windows"]).nullish(),
      environment_variables: z.record(z.string(), z.string()).nullish(),
      regions: z.array(z.string()).nullish(),
      timeout: optInt(),
      save_files: z.boolean().default(false),
      wait: z.boolean().default(true),
      wait_seconds: int().default(300),
    },
    (args) => tools.createSshSession(args),
  );

  tool(
    "get_ssh_session",
    "Status (PREPARING, READY or FINISHED), region and settings of an SSH session.",
    { session_id: int() },
    (args) => tools.getSshSession(args),
  );

  tool(
    "list_ssh_sessions",
    "List SSH sessions, newest first.",
    { ...paging(10) },
    (args) => tools.listSshSessions(args),
  );

  tool(
    "exec_in_session",
    `Run a shell command in a READY SSH session and return stdout, stderr and return_code.

Each call is a fresh shell (no state between calls except the filesystem); stdin is closed.
\`timeout\` is in seconds (1-3600, default 60); on timeout the command is killed and
timed_out is true. Output is capped.`,
    { session_id: int(), command: z.string().min(1), timeout: int().default(60) },
    (args) => tools.execInSession(args),
  );

  tool(
    "stop_ssh_session",
    "Stop an SSH session and release its container. Stopping is asynchronous.",
    { session_id: int() },
    (args) => tools.stopSshSession(args),
  );

  tool(
    "ssh_into_execution",
    `Short-lived (5 min) SSH credentials for a RUNNING execution, for live debugging.

Returns host, username and a password token for an interactive shell; this tool cannot
run commands itself. Only call it when the user asks to debug a running execution.`,
    { execution_id: publicId() },
    (args) => tools.sshIntoExecution(args),
  );

  const docs: [string, string, string][] = [
    ["doc_language", "language", "Playbook language reference."],
    ["doc_asserts", "asserts", "Playbook asserts reference."],
    ["doc_inputs", "inputs", "Playbook inputs reference."],
    ["doc_settings", "settings", "Playbook settings reference."],
    ["doc_execution", "execution", "Playbook execution reference."],
    ["doc_tool_output", "tool-output", "Prefer JSON tool stdout so Satori can parse TOOL findings."],
  ];
  for (const [name, page, description] of docs) {
    const uri = `satori-docs://playbooks/${page}`;
    server.registerResource(name, uri, { description, mimeType: "text/plain" }, async (url) => ({
      contents: [{ uri: url.href, mimeType: "text/plain", text: await tools.fetchDoc(page) }],
    }));
  }

  server.registerPrompt(
    "write_and_run_playbook",
    {
      description: "Write a Satori playbook for a goal, run it and report the result.",
      argsSchema: { goal: z.string() },
    },
    ({ goal }) => ({
      messages: [{ role: "user", content: { type: "text", text: tools.writeAndRunPlaybookPrompt(goal) } }],
    }),
  );

  return server;
}
