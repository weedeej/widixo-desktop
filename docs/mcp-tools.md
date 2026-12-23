# MCP tool selection and review

Desktop Standard and Local use MCP with Codex CLI. Each Desktop profile remembers tool names under the saved server ID. The paired Android app and PWA use that profile’s selections. Standalone Widixo Web and Desktop’s account API providers do not run these servers.

## Desktop and paired clients

- [Server settings](../src/main/extensions/servers.ts) keep the selection and the approved definition for each tool. Each connection and manual refresh checks the current list. New names start off. A missing tool remains selected but unavailable. When it returns, its definition still has to match the approval. Turning a server off preserves its selections.
- [MCP connections](../src/main/extensions/mcp.ts) use Streamable HTTP or start a local program over stdio. Definition checks cover the input schema, description and annotations. Object key order has no effect. Older profiles store only the previous fingerprint and display metadata. Exact matches carry forward. If the old fingerprint differs, Widixo cannot tell whether the earlier definition changed or its keys moved, so that tool can need a review after upgrading.
- [On-demand discovery](../src/main/extensions/updates.ts) lets Codex request a selected tool by name. Mentioning a server with a single selected tool can load it directly. Desktop asks for approval before exposing an updated definition. Declining leaves other tools available. Approving remembers that definition for the same connection. Ordinary OAuth token renewal preserves choices. Replacing credentials or signing out invalidates the old approvals.
- [Extension management](../src/main/extensions/management.ts) limits the details sent to paired clients. The [controller](../src/main/controller.ts) keeps approval decisions on Desktop even in **Full access** mode. The host owns OAuth, encrypted credentials, local programs and the profile’s `extensions/servers.json`. These stay out of project sync.

Core provides the [server and tool types](https://github.com/weedeej/widixo-core/blob/main/src/shared/extensions.ts), [Settings controls](https://github.com/weedeej/widixo-core/blob/main/src/ui/Extensions.tsx), [mention resolution](https://github.com/weedeej/widixo-core/blob/main/src/shared/composer.ts) and [approval dialog](https://github.com/weedeej/widixo-core/blob/main/src/ui/HostAccess.tsx). The editor reloads the catalog on `extensions_changed`. Settings sends the review ID from the displayed catalog with a selection so the host can reject stale edits. A paired editor connected to an older host still warns before refreshing because that host clears selections.

Older Desktop versions reject unknown fields in MCP settings. After Desktop 0.11.2 saves new metadata in `extensions/servers.json`, an older host may be unable to read that profile’s MCP settings. If you plan to downgrade, keep a private copy of the file from before the upgrade.

## Verification

Use an isolated profile and a test server with several tools. Select a subset, refresh and restart. Reorder input fields and add a tool. Confirm the same selections work without a prompt and the new tool remains off. Change a selected tool’s input type and use an unchanged tool first. Decline the changed tool on Desktop, then approve it on a later request and verify the decision survives restart. Remove and restore a tool, then repeat from a paired client and check that only Desktop can approve updates. Exercise both HTTP and stdio.

## Proposed Web port

Standalone Web currently returns an empty server list from `src/ui/local-skills.ts`. A future port could reuse Core’s controls and mention handling in `src/ui/local-workspace.ts`, then connect approved tools to `src/cloud/assistant.ts` and `src/cloud/browser-tools.ts`. Extract the transport-independent selection and comparison logic into Core. An HTTP adapter would need its own account-scoped credential storage, origin checks and approval flow. Browsers cannot launch Desktop’s stdio programs. Desktop grants would remain local.

To verify a port, repeat the HTTP checks across reloads and tabs. Check that an older tab cannot approve a changed definition, that switching accounts cannot reuse a grant and that project sync carries no connection data. Confirm existing browser edits still work without a server.
