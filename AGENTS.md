# Widixo Desktop

Work here on the Electron host, assistant integration, local production, media tools, paired-device server and signed desktop releases. Standard renders run directly on the host. Keep desktop approval for generated scripts, dependency installs and custom compositions.

Windows Setup downloads and verifies yt-dlp and provisions missing FFmpeg and FFprobe during installation. Portable fetches missing tools on demand, including yt-dlp on the first YouTube search or import. Keep yt-dlp and the standalone FFmpeg and FFprobe executables out of Git, the installer payload and the Portable ZIP. Retain Remotion’s internal ffmpeg.exe and ffprobe.exe only inside its required Windows compositor package in both downloads.

Use the sibling widixo-core checkout for shared editing logic and UI. The paired client and PWA are in widixo-companion. Refresh installed copies with npm ci when a sibling dependency changes. Use the shared timeline commands and source evidence when editing. Source names, links, identifiers and timecodes are allowed in template names and guidance. Keep personal details, project notes and quotations separate.

Run npm start for development. Keep signing keys, local models and built releases outside Git. Preserve existing user profiles, update signatures and device pairing compatibility.

Always follow the current design scheme for UI primitives and components. Reuse the shared components, theme tokens and interaction styles in both light and dark modes.

## Build and release

For a completed product change, deliver a verified build unless the user narrows the scope. Skip version bumps, builds and restarts for documentation, instructions or tests alone unless requested.

1. Coordinate with ../widixo-companion. Choose the next unused patch version by default, matching both package versions and lockfiles. Keep `cutline.androidVersionCode` and `cutline.bridge` aligned in both manifests. Increment the Android code for native shell or bridge changes. Increment the bridge for incompatible native API changes and ship a new native build with it.
2. Refresh changed sibling packages with `npm ci` in their consumers, companion before desktop. Check the existing update signing key and Android keystore before packaging. Preserve both identities across upgrades.
3. For every approved Desktop release, run `npm run downloads` to create both Windows downloads, `release/Widixo-Setup-<version>.exe` and `release/Widixo-Portable-<version>.zip`. Verify the installed and extracted apps launch with the correct version using isolated profiles.
4. Separately, run `npm run companion` here once. It builds the Android client, PWA and Windows host, signs the update manifests and updates the local feed. For iterative builds use `npm run build`. Use `npm run package` for the unpacked standalone Windows app.
5. Create `release/Widixo-Companion-Kit-<version>.zip` containing the entire `release/Widixo-Host-<version>/` directory and the matching `../widixo-companion/release/Widixo-Companion-<version>.apk` at the ZIP root. Keep the launcher, versions directory, update manifests and hidden release files intact.
6. Check the manifest signatures and file hashes, APK certificate continuity, bundled APK hash and ZIP layout. Verify the versioned launcher and changed behavior with an isolated profile. Distinguish signed update manifests from Windows Authenticode signing. The stable desktop installation may still run a previous version.

Review and commit task changes separately in each affected repo. Push to the configured branches, verify the remote commits and check working trees for leftover changes. Preserve unrelated edits and repository visibility. Link verified deliverables and report any unfinished checks. Include absolute links to Setup, Portable, the new versioned launcher, APK and Companion kit ZIP.

For every approved Desktop release, unless the user narrows the scope, attach the Setup EXE and Portable ZIP to the matching `widixo-desktop` GitHub Release for the verified commit. Compare both uploaded files’ names, sizes and SHA-256 digests with the local builds and link both downloads. Preserve the repository’s existing visibility, currently private.

## Testing

For each change, add, retain, modify or run only targeted tests of the affected features’ observable behavior. Leave unrelated tests untouched. Do not test implementation details such as private methods, internal call order or source structure.

Change an existing test’s expectations only when the feature’s intended behavior changes. If unchanged behavior regresses, fix the implementation. Never weaken, skip, remove or rewrite a test just to make it pass.

Do not run or save a full test suite or its output. Select individual test cases or a focused test file. Keep successful output to a short summary and inspect only the relevant failure details. Reuse passing results while the behavior and its dependencies are unchanged.
