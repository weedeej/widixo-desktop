# Codex CLI providers

Standard and Local use the provider configured in the desktop’s Codex CLI. The [Codex client](../src/main/codex/client.ts) checks `account/read`. Without an account, it proceeds to model discovery only when the CLI explicitly returns `requiresOpenaiAuth: false`. If an older CLI omits the flag, Widixo still asks for sign-in. A successful connection check does not verify the provider’s credentials, quota or access to a particular model.

The [Desktop controller](../src/main/controller.ts) shares the [Core provider status and model choices](https://github.com/weedeej/widixo-core/blob/main/src/shared/bridge.ts) with the editor and [paired clients](../src/main/companion/host.ts). Android and the paired PWA use the host’s selection. CLI configuration and credentials stay on Desktop. Standalone Widixo Web uses its own saved API provider and has no local CLI connection.

## Installation and sign-in

Both editions use [Windows Setup](../scripts/windows/setup.nsi) and the same [CLI discovery and installer](../src/main/codex/install.ts). Setup offers Codex only when missing, including on an upgrade. The optional download uses OpenAI’s standalone Windows package. Widixo verifies it before extraction and checks the installed path directly, so the user does not need Node.js or a new terminal session. Existing custom, native and npm installations take priority over the per-user Widixo copy.

The [Assistant controls](https://github.com/weedeej/widixo-core/blob/main/src/ui/CodexConnection.tsx) offer installation when needed on Desktop, including Portable and older profiles that skipped Setup. Installation and sign-in are separate user actions. The controller checks the existing session before opening a browser. The CLI owns the callback and credentials. On completion Widixo refreshes the model list and sends the updated status to the editor. Unlinking preserves the CLI session. A saved Standard API selection stays active until the user switches providers.

The optional status fields on the Core provider are additive. Installation and sign-in commands are desktop-only. Paired Android and PWA clients continue to use the host's connection and cannot start either action. Standalone Web keeps its own provider settings.

To verify, update a profile with an existing project and no CLI. Skip the Setup offer, open Assistant and install Codex there. Sign in with a draft in the composer and confirm the draft stays editable until sent. Reopen the project and check that the session is recognized. Repeat Setup with an existing CLI and check that no installation choice appears. Test a custom provider that needs no OpenAI sign-in and confirm that Desktop and a paired client see the same models. In Standard, verify that a saved API provider survives the update and remains active until explicitly changed.

## Desktop access

The [controller](../src/main/controller.ts) enables native Codex tools only for the main edit started on Desktop in **Full access**. The [edit loop](../src/main/codex/agent.ts) keeps Widixo’s editing tools available alongside the CLI’s own tools, apps, plugins and MCP servers. Search, agent settings, hooks, sandbox and approval policy come from the CLI. CLI permissions apply independently of Widixo’s tool selections.

[Desktop prompts](../src/main/codex/native-approvals.ts) handle one-time command and patch approvals, permissions for the current turn and simple MCP confirmations. Widixo declines forms that request data. Only Desktop can steer these edits or answer their creative briefs.

**Request approval** and paired requests use the restricted CLI session. Read-only summaries, reviews and template extraction also stay isolated. The paired Android app and PWA still use the host’s Widixo tools. Standalone Web uses its existing API providers.

To verify, configure a harmless CLI tool and an action that requires approval. Start a desktop edit in **Full access** and confirm the tool is available and the approval appears only on Desktop. Decline the action and check it did not run. Check that a paired client cannot steer or answer the brief. Repeat the tool check in **Request approval** and from a paired client to confirm the CLI tool stays unavailable.
