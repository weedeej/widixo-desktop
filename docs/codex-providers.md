# Codex CLI providers

Standard and Local use the provider configured in the desktop’s Codex CLI. The [Codex client](../src/main/codex/client.ts) checks `account/read`. Without an account, it proceeds to model discovery only when the CLI explicitly returns `requiresOpenaiAuth: false`. If an older CLI omits the flag, Widixo still asks for sign-in. A successful connection check does not verify the provider’s credentials, quota or access to a particular model.

The [Desktop controller](../src/main/controller.ts) shares the [Core provider status and model choices](https://github.com/weedeej/widixo-core/blob/main/src/shared/bridge.ts) with the editor and [paired clients](../src/main/companion/host.ts). Android and the paired PWA use the host’s selection. CLI configuration and credentials stay on Desktop. Standalone Widixo Web uses its own saved API provider and has no local CLI connection.

To verify, link a CLI configured for a provider that requires no OpenAI sign-in. Refresh status and check that Desktop and a paired client show the same available models. Then switch the CLI to a provider that requires OpenAI authentication. Refresh with no account and confirm that Desktop offers sign-in. With a signed-in account, confirm the model picker returns.

## Desktop access

The [controller](../src/main/controller.ts) enables native Codex tools only for the main edit started on Desktop in **Full access**. The [edit loop](../src/main/codex/agent.ts) keeps Widixo’s editing tools available alongside the CLI’s own tools, apps, plugins and MCP servers. Search, agent settings, hooks, sandbox and approval policy come from the CLI. CLI permissions apply independently of Widixo’s tool selections.

[Desktop prompts](../src/main/codex/native-approvals.ts) handle one-time command and patch approvals, permissions for the current turn and simple MCP confirmations. Widixo declines forms that request data. Only Desktop can steer these edits or answer their creative briefs.

**Request approval** and paired requests use the restricted CLI session. Read-only summaries, reviews and template extraction also stay isolated. The paired Android app and PWA still use the host’s Widixo tools. Standalone Web uses its existing API providers.

To verify, configure a harmless CLI tool and an action that requires approval. Start a desktop edit in **Full access** and confirm the tool is available and the approval appears only on Desktop. Decline the action and check it did not run. Check that a paired client cannot steer or answer the brief. Repeat the tool check in **Request approval** and from a paired client to confirm the CLI tool stays unavailable.
