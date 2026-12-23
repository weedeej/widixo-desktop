# Templates and libraries

Desktop Standard, Desktop Local and both paired clients share the same template editor. The active Desktop profile owns installed packages. The Android app and the paired PWA send commands to that host. Standalone Widixo Web has its own runtime and does not enable these features.

## Try it

1. Select **Extensions** in the top bar or open **Settings → Libraries**. Search npm for `motion`. Click its name to check the package page, select a version and choose **Install**. When working from a companion, approve the request on Desktop.
2. Start a new project and open **Templates**. Customize a template, give the copy a name and select the library under **Required libraries**. The template records the exact selected version.
3. Choose the saved template and enter a prompt such as “Reveal the festival name, then bring in the dates as sliding cards.” Select **Create from prompt**. Review any generated code before approving it. Review the resulting rough cut, then apply it or ask for a revision.
4. In Assistant, try “Update the festival template to fade the dates in, and keep the current library version.” Inspect the template to see the new revision. You can also type `@` in the composer to select an enabled library directly.

Changing an installed version affects future renders across projects in that profile. Existing rendered clips remain playable. If a template calls for a different version, change the installed version or edit the template. The template itself never authorizes an install.

## Recommended libraries

The shared [Libraries panel](https://github.com/weedeej/widixo-core/blob/main/src/ui/Extensions.tsx) lists Sculta WASM (`sculta-3d`) under **Recommended**. This entry is metadata only. Choosing **Install** uses the same version picker, npm registry and approval rules as a search result. npm downloads the complete package to Desktop. Widixo ships no modeling engine and adds no package-specific loader. The [3D skill](../assets/reference/3d.md) keeps its `remotion-3d` name and describes how to model, animate and review a shot with available libraries.

To verify, open **Libraries** on Desktop and a paired client. Check that the recommendation alone leaves the installed catalog and assistant mentions unchanged. Decline a paired install and confirm the same result. Approve an install on Desktop, check the selected version appears once, then disable the library and check that it disappears from mentions. After uninstalling, check that the recommendation returns. Confirm the 3D skill remains available throughout.

## Data contracts

Core defines the catalog in [extensions.ts](https://github.com/weedeej/widixo-core/blob/main/src/shared/extensions.ts) and reusable rules in [direction.ts](https://github.com/weedeej/widixo-core/blob/main/src/shared/direction.ts). A template's numeric `version` tracks edits. Package versions are exact npm version strings. This example shows the optional field on a template.

```json
{
  "requiredLibraries": [
    { "name": "@radix-ui/react-slot", "version": "1.2.3" },
    { "name": "motion", "version": "12.23.24" }
  ]
}
```

- Each name appears once. A template without this field has no package requirements. `update_template` preserves omitted fields, merges partial direction changes and replaces the requirements list when supplied. An empty list clears it. An edit must match the saved template ID and revision. The built-in template is read-only.
- A draft retains the template's direction and requirements. Generated media records the packages its composition imported. `captureLibraries(project)` combines the timeline's requirements with those of media actually in the cut, including layers. If versions conflict, choose one version per name before saving.
- `ExtensionCatalog.libraries` contains installed `{name, version, enabled}` records. An empty array means the feature is available. Omitting the field keeps the library UI hidden on unsupported hosts. A composer reference uses `kind: "library"` and the full package name as `id`. The composer displays `@motion` or `@radix-ui/react-slot` and revalidates selections against enabled entries.

## Host commands

The editor uses [controller.ts](../src/main/controller.ts). The [paired server](../src/main/companion/host.ts) checks the active project and connection. [Extension management](../src/main/extensions/management.ts) requests Desktop approval for paired mutations, including in Full access mode. Refresh the catalog after `extensions_changed`.

| Command | Arguments | Result |
| --- | --- | --- |
| `extensions` | none | Catalog including enabled and disabled libraries |
| `library_search` | `query` | Public npm results with name and version. An exact name or `name@version` can be looked up directly. |
| `library_versions` | `name` | Published versions for the version dropdown |
| `library_install` | `name`, `version` | Install or replace a package. The prior version stays active if installation fails. |
| `library_toggle` | `name`, `enabled` | Change availability without deleting package files |
| `library_remove` | `name` | Remove the installation from this profile |
| `library_open` | `name` | Open a validated npm package URL on Desktop. Paired clients open the link locally. |
| `save_direction` | `name`, `direction`, optional `requiredLibraries`, plus `id` and `version` on update | Save or revise a reusable template |

The [registry](../src/main/extensions/libraries.ts) stores each installation in an isolated directory under the profile's `ui-libraries` folder. npm lifecycle scripts and binary links are disabled. The catalog is switched after the package metadata matches the request. The editor loads metadata only. Package code runs in the custom rendering workflow, so review packages and compositions before use.

## Assistant and rendering

- [Codex](../src/main/codex/agent.ts) and the [Desktop API adapter](../src/main/accounts/api-edit.ts) supply the enabled versions to the model even without a mention. Core exposes Desktop's `templateTools` to editing turns. Read-only template suggestions cannot save, update or render. A named or selected template is checked against the enabled catalog before drafting.
- An explicit empty `selection.mediaIds` in `desktopSelectionSchema` selects no sources. The user prompt and template can produce editable title cards through `draft_graphics`. The draft still passes through preview, review and apply. A custom scene goes through `render_composition` with `preview: false` to become media. Generated media enters the selected pool and follows the usual survey and evidence checks before `draft_storyboard`.
- [Workshop](../src/main/workshop/engine.ts) supplies enabled package locations to the [Remotion bundle](../assets/workshop/render.cjs). The resolver handles imports and subpaths such as `motion/react` from the composition. It keeps the host's React and Remotion runtime and reports the packages actually resolved. [Publishing](../src/main/workshop/tools.ts) attaches their exact versions to media. Use `useCurrentFrame()` and `useVideoConfig()` to compute animation state independently for each frame.
- Codex and the API adapter use the same project workspace access setting. In Request approval mode, Desktop shows the full TSX entry for review. Full access allows saving, rendering and importing without further prompts. The API tool has no general script, package installation or filesystem command. Already rendered media is independent of subsequent library changes.

## Account compatibility

Local and guest saves use the Core data shapes. [Account documents](../src/main/accounts/documents.ts) retain template and media requirements inline. Older Desktop versions validate timeline keys strictly and expect a nonempty source selection. Account JSON therefore stores a source-free selection as `story.graphicsSelection` and stores timeline requirements in a top-level `timelineLibraries` map.

The map uses slots `project`, `story`, `undo-<index>`, `redo-<index>` and `checkpoint-<id>`. Each value contains `requiredLibraries` and `key`, the SHA-256 hex digest of the JSON-serialized, schema-normalized timeline with its library field removed. Restore a slot only if its key still matches. Restore `graphicsSelection` as `selection` when the usual selection is absent. The older client can open the document, but edits there can discard unsupported metadata. Package directories, local paths, approval state and installed catalogs stay on the host.

## Proposed Web port

The following maps the implementation to the standalone Web checkout. These steps are for a future port. The paired PWA already uses Desktop.

1. In `src/ui/local-workspace.ts`, implement the catalog and commands alongside `LocalSkills`, forward `requiredLibraries` through `save_direction` and refresh open tabs after library changes. Keep installed artifacts scoped to the account and browser. Reuse Core's validation, mention resolution and version selection. Expose `libraries` only when the runtime supports it.
2. Review the `cloud` guards in Core's `main.tsx`, `PhoneEditor.tsx`, `Settings.tsx`, `settings-search.ts` and `Production.tsx`. Gate the controls on the capability. Open package pages as validated external browser links. Keep the ordinary catalog for clients without the capability.
3. In `src/cloud/assistant.ts` and `src/cloud/browser-tools.ts`, pass enabled library metadata and the supported tool catalog to `assistApi`. Use the same catalog for validation and dispatch. Keep read-only turns restricted. Check exact versions for both selected and named templates. Support empty selections, graphics review and apply before exposing the new prompt flow.
4. Use `src/ui/local-render/` for preview and export integration. The Desktop resolver depends on Node, disk and Webpack. A browser implementation needs a separate isolated bundling and rendering context for third-party code, without access to the signed-in editor, browser storage, provider credentials or arbitrary media. Resolve the same package versions in preview and export and return the actual imports with the generated media. Keep the existing approval and source-evidence boundaries.
5. Share the account conversion described above with Web's document adapter. The existing `src/cloud/sync.ts` transports JSON file contents. Round-trip a template, a graphics draft, checkpoints and undo history through both clients before enabling writes. Keep media and executable packages out of project sync.
6. Verify an old template with no requirements, scoped package mentions, a disabled or mismatched version, failed upgrade recovery, a stale template update, an empty-project draft, and a rendered composition with an unused installed library. Check that only the imported library carries forward and that the rendered clip still plays after uninstall.
