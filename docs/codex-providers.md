# Codex CLI providers

Standard and Local use the provider configured in the desktop’s Codex CLI. The [Codex client](../src/main/codex/client.ts) checks `account/read`. Without an account, it proceeds to model discovery only when the CLI explicitly returns `requiresOpenaiAuth: false`. If an older CLI omits the flag, Widixo still asks for sign-in. A successful connection check does not verify the provider’s credentials, quota or access to a particular model.

The [Desktop controller](../src/main/controller.ts) shares the [Core provider status and model choices](https://github.com/weedeej/widixo-core/blob/main/src/shared/bridge.ts) with the editor and [paired clients](../src/main/companion/host.ts). Android and the paired PWA use the host’s selection. CLI configuration and credentials stay on Desktop. Standalone Widixo Web uses its own saved API provider and has no local CLI connection.

To verify, link a CLI configured for a provider that requires no OpenAI sign-in. Refresh status and check that Desktop and a paired client show the same available models. Then switch the CLI to a provider that requires OpenAI authentication. Refresh with no account and confirm that Desktop offers sign-in. With a signed-in account, confirm the model picker returns.
