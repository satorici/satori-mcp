# satori-mcp

Stdio MCP server for Satori CI, a TypeScript port of the `satori mcp` server from
`cli-v2` (same tools, resources, prompt, output shaping and error messages).

## Install

Run it straight from GitHub (npm clones the repo and builds it through the `prepare` script):

```sh
npx -y github:satorici/satori-mcp
```

Log in once. `login` opens the dashboard, where you approve a new API token for this computer.
The dashboard posts the token to a listener on `127.0.0.1`, and `login` checks it against the
API and stores it in `~/.satori_credentials.yml`:

```sh
npx -y github:satorici/satori-mcp login
```

The token is named `MCP (<hostname>)`, and logging in again replaces it. It has the scopes the
tools call, saved parameters, secrets and organizations included. A token from before those
had write scopes is refused there: log in again. On a machine without a browser, create a
token in the dashboard's API tokens page and run `login --paste` (hidden prompt), or pipe the
token on stdin.

Repositories reach Satori through its GitHub App,
[SatoriCI](https://github.com/apps/satorici) (published by the `satorici` organization).
Install it at <https://github.com/apps/satorici/installations/new>, choosing the account or
organization and the repositories; `list_repos` then shows them.

MCP client config:

```json
{ "mcpServers": { "satori": { "command": "npx", "args": ["-y", "github:satorici/satori-mcp"] } } }
```

Agent setup (Cursor, Claude Code, Codex), verification rules, and using Satori as a
subagent after implementing a feature: https://docs.satori.ci/modes/mcp

### AI settings

`get_settings` shows the AI provider, which providers have a key (never the key), the
defaults of official playbooks that call an LLM through Satori's proxy (`ai.playbooks`: pinned
provider and budget in USD per execution, 10 by default; the model is the playbook's own) and the OpenRouter connection
(`ai.openrouter`: state, limit, usage; null until connected). `update_settings` takes
Anthropic and OpenAI keys and the `ai_playbooks_provider` and `ai_playbooks_budget` defaults (null resets one). OpenRouter keys are not pasted: OpenRouter
connects with OAuth. `connect_openrouter` returns OpenRouter's consent URL for the user to open
in a browser; OpenRouter then returns to the dashboard, which finishes the connection.
`ai_api_keys: {"openrouter": null}` disconnects it, and the key is revoked at
https://openrouter.ai/settings/keys.

Pin a version with `github:satorici/satori-mcp#<tag-or-sha>`. npx caches git installs, so to
pick up new commits on `main` use an explicit ref or clear the cache (`npm cache clean --force`).

## Remote server

The hosted server is `https://mcp.satori.ci/mcp`. In claude.ai, add it under **Settings → Connectors →
Add custom connector**, choose **API key** as the sign-in method, send it as `Authorization: Bearer`
and paste a Satori API token created under [API tokens](https://dashboard.satori.ci/tokens). Sign-in
with OAuth is not enabled in production yet, so select **Add anyway** when claude.ai warns about it.
Other clients that take a remote server with a header use the same URL and header.

`dist/http.js` serves the same tools over Streamable HTTP for clients such as claude.ai, without
`run_local` and `recommend_playbook` (no access to the user's machine) and without switching
organizations (it keeps no state). Auth0 is the authorization server; the server publishes
`/.well-known/oauth-protected-resource` and accepts an Auth0 access token issued for `MCP_URL`,
or a Satori API token (`sat_…`) as `Authorization: Bearer`. Either is forwarded to the API.

```sh
pnpm build
MCP_URL=http://localhost:8080/mcp AUTH0_DOMAIN=satorici.us.auth0.com node dist/http.js
```

The image (`Dockerfile`) is built by AWS CodeBuild from `buildspec.yml` on pushes to `main` and
`v*` tags and pushed to ECR; the infrastructure lives in the private `infra` repository.

## Develop

```sh
pnpm install          # also builds dist/ (prepare)
pnpm build            # tsc -> dist/
pnpm test             # vitest
```

Local build config: `{"command": "node", "args": ["/path/to/satori-mcp/dist/index.js"]}`.

Credentials are shared with the CLI: `~/.satori_credentials.yml` profiles (`--profile X` or
`SATORI_PROFILE`), written by `login` or by `satori config token`, and overridden by `SATORI_*` env vars (e.g. `SATORI_TOKEN`). Endpoints:
`SATORI_ENDPOINT`, `SATORI_PLAYBOOKS_ENDPOINT`, `SATORI_DASHBOARD_URL`, `SATORI_DOCS_URL`.
Requests act on the profile's `organization` (`satori organization ID use`) or
`SATORI_ORGANIZATION`, sent as `X-Satori-Organization`; your own account if unset.

## Layout

| File | Role |
|---|---|
| `src/server.ts` | Tool/resource/prompt registration, instructions, descriptions |
| `src/tools.ts` | Tool handlers (`safe` turns API errors into `{error}` objects) |
| `src/shaping.ts` | Caps and summaries applied to every response |
| `src/recommend.ts` + `data/recommendations.yaml` | `recommend_playbook` stack detection and rules |
| `src/local/` | `run_local` engine: recipe runner, result substitution, upload |
| `src/login.ts` | The `login` command: get a token from the dashboard (or a pasted one), check it and save it |
| `src/api.ts`, `src/config.ts`, `src/bundle.ts`, `src/git.ts` | API client, CLI-compatible config, playbook bundles, shallow clones |

stdout is the protocol channel: nothing may print to it.

`recommend_playbook` does not run the Python playbook validator. The test suite checks the
structure of the generated playbooks, and the generated YAML was verified once against
`satorici.validator`.

## License

Apache License 2.0, see [LICENSE](LICENSE).
