# Widixo Desktop

Work here on the Electron host, assistant integration, local production, media tools, paired-device server and signed desktop releases. Standard renders run directly on the host. Keep desktop approval for generated scripts, dependency installs and custom compositions. Keep the verified first-use downloader out of the repository and installer.

Use the sibling widixo-core checkout for shared editing logic and UI. The paired client and PWA are in widixo-companion. Refresh installed copies with npm ci when a sibling dependency changes. Use the shared timeline commands and source evidence when editing. Source names, links, identifiers and timecodes are allowed in template names and guidance. Keep personal details, project notes and quotations separate.

Run npm start for development. Keep signing keys, local models and built releases outside Git. Preserve existing user profiles, update signatures and device pairing compatibility.

Always follow the current design scheme for UI primitives and components. Reuse the shared components, theme tokens and interaction styles in both light and dark modes.

## Build and release

For a completed product change, deliver a verified build unless the user narrows the scope. Skip version bumps, builds and restarts for documentation, instructions or tests alone unless requested.

1. Coordinate with ../widixo-companion. Choose the next unused patch version by default, matching both package versions and lockfiles. Keep `cutline.androidVersionCode` and `cutline.bridge` aligned in both manifests. Increment the Android code for native shell or bridge changes. Increment the bridge for incompatible native API changes and ship a new native build with it.
2. Refresh changed sibling packages with `npm ci` in their consumers, companion before desktop. Check the existing update signing key and Android keystore before packaging. Preserve both identities across upgrades.
3. Run `npm run companion` here once. It builds the Android client, PWA and Windows host, signs the update manifests and updates the local feed. For iterative builds use `npm run build`. For a separate portable Windows build use `npm run package`.
4. Create `release/Widixo-Companion-Kit-<version>.zip` containing the entire `release/Widixo-Host-<version>/` directory and the matching `../widixo-companion/release/Widixo-Companion-<version>.apk` at the ZIP root. Keep the launcher, versions directory, update manifests and hidden release files intact.
5. Check the manifest signatures and file hashes, APK certificate continuity, bundled APK hash and ZIP layout. Verify the versioned launcher and changed behavior with an isolated profile. Distinguish signed update manifests from Windows Authenticode signing. The stable desktop installation may still run a previous version.

Review and commit task changes separately in each affected repo. Push to the configured branches, verify the remote commits and check working trees for leftover changes. Preserve unrelated edits and repository visibility. Link verified deliverables and report any unfinished checks. Include absolute links to the new versioned launcher, APK and ZIP.

## Testing

For each change, add, retain, modify or run only targeted tests of the affected features’ observable behavior. Leave unrelated tests untouched. Do not test implementation details such as private methods, internal call order or source structure.

Change an existing test’s expectations only when the feature’s intended behavior changes. If unchanged behavior regresses, fix the implementation. Never weaken, skip, remove or rewrite a test just to make it pass.

Do not run or save a full test suite or its output. Select individual test cases or a focused test file. Keep successful output to a short summary and inspect only the relevant failure details. Reuse passing results while the behavior and its dependencies are unchanged.
