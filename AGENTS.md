# Widixo Desktop

Work here on the Electron host, assistant integration, local production, media tools, paired-device server and signed desktop releases. Timeline renders run directly on the host. Keep desktop approval for generated scripts, dependency installs and custom compositions.

Keep Standard and Local as separate Windows editions. Standard retains the Widixo installation, guest library and optional Widixo account features. Local uses its own Widixo Local installation and profile. Open Local directly as a guest and keep Widixo account UI, sessions, sync and account providers disabled regardless of `WIDIXO_ACCOUNT_ORIGIN`. Preserve local editing, Codex CLI and Android pairing in both editions.

In both editions, Setup downloads and verifies yt-dlp and provisions missing FFmpeg and FFprobe during installation. Portable fetches missing tools on demand, including yt-dlp on the first YouTube search or import. Keep yt-dlp and the standalone FFmpeg and FFprobe executables out of Git, the installers and the Portable ZIPs. Retain Remotion’s internal ffmpeg.exe and ffprobe.exe only inside its required Windows compositor package in all four downloads.

Use the sibling widixo-core checkout for shared editing logic and UI. The paired client and PWA are in widixo-companion. Refresh installed copies with npm ci when a sibling dependency changes. Use the shared timeline commands and source evidence when editing. Source names, links, identifiers and timecodes are allowed in template names and guidance. Keep personal details, project notes and quotations separate.

Run npm start for development. Keep signing keys, local models and built releases outside Git. Preserve existing user profiles, update signatures and device pairing compatibility.

Always follow the current design scheme for UI primitives and components. Reuse the shared components, theme tokens and interaction styles in both light and dark modes.

## Build and release

For a completed product change, deliver a verified build unless the user narrows the scope. Skip version bumps, builds and restarts for documentation, instructions or tests alone unless requested.

After every build, keep only the latest verified local artifacts for each target, edition and format. Remove older downloads, `release/Widixo-Host-<version>/` folders, kits and update notes only after verifying their replacements. Preserve the stable installation in `release/Widixo-Desktop/` and all its rollback versions. Keep current aliases and update feeds, files in use, user data, signing keys and published releases intact.

1. Coordinate with ../widixo-companion. Choose the next unused patch version by default, matching both package versions and lockfiles. Keep `cutline.androidVersionCode` and `cutline.bridge` aligned in both manifests. Increase the Android code for every new published APK. Increment the bridge for incompatible native API changes and ship a new native build with it.
2. Refresh changed sibling packages with `npm ci` in their consumers, companion before desktop. For releases, check the existing update signing key before packaging and the Android keystore before building the Companion kit. Preserve both identities across upgrades.
3. For every approved Desktop release, run `npm run downloads` from this repository to build all four files in `release/`. Keep this command usable with just the Desktop and Core checkouts. See [Develop](README.md#develop) for prerequisites.
   - `Widixo-Standard-Setup-<version>.exe`
   - `Widixo-Local-Setup-<version>.exe`
   - `Widixo-Standard-Portable-<version>.zip`
   - `Widixo-Local-Portable-<version>.zip`

   Launch both installed and both extracted apps using isolated profiles. Check the version, separate installation paths, shortcuts and uninstall entries. Verify Standard retains the guest and sign-in choices against a loopback Web preview. Verify Local can edit and save without Web, ignores saved account state and makes no Widixo account requests even with a test origin configured.

4. Separately, run `npm run companion` here once. It builds the Android client, PWA and Standard Windows host, signs the update manifests and updates the local feed. For iterative builds use `npm run build`. Use `npm run package` for the unpacked Standard Windows app.
5. Create `release/Widixo-Companion-Kit-<version>.zip` containing the entire `release/Widixo-Host-<version>/` directory and the matching `../widixo-companion/release/Widixo-Companion-<version>.apk` at the ZIP root. Keep the launcher, versions directory, update manifests and hidden release files intact.
6. Run `node scripts/companion-release.mjs` after creating the ZIP. Check the manifest signatures, file hashes, bundled APK hash and ZIP layout. Match the APK certificate to the dedicated [Companion release fingerprint](https://github.com/weedeej/widixo-companion#updates). Debug keys are for development only. Verify the versioned launcher and changed behavior with an isolated profile. Distinguish signed update manifests from Windows Authenticode signing. The stable desktop installation may still run a previous version.

Review and commit task changes separately in each affected repo. Push to the configured branches, verify the remote commits and check working trees for leftover changes. Preserve unrelated edits and repository visibility. Report any unfinished checks. Include absolute links to the four verified Windows downloads, the new versioned launcher, APK and Companion kit ZIP.

For every approved Desktop release, unless the user narrows the scope, attach the Standard and Local Setup EXEs and Portable ZIPs to the matching `widixo-desktop` GitHub Release for the verified commit. Compare each uploaded file’s name, size and SHA-256 digest with its local build and link all four downloads. Preserve the repository’s public visibility.

Include the generated `Widixo-Standard-Setup.exe` in the same release for the README badge. Verify it matches the versioned Standard installer. Append the exact signed comment from `release/Widixo-GitHub-Update-<version>.md` once to the release notes. Keep the Markdown file local. Verify that the updater can read the published notes and the badge downloads the latest Standard installer.

For each approved Desktop or Companion release, unless the user narrows the scope, publish the matching public `widixo-companion` release at its verified commit. Attach `Widixo-Companion-<version>.apk`, `Widixo-Companion-Kit-<version>.zip` and the signed `release/Widixo-Host-<version>/versions/<version>/resources/app/dist/companion-update.json`. Append the exact signed comment from `release/Widixo-Companion-Update-<version>.md` once to the Companion notes. Verify all asset names, sizes and SHA-256 digests and link the APK and kit. Mark the verified releases as latest stable. Check unauthenticated discovery from older compatible builds that skip an intervening version.

## Testing

For each change, add, retain, modify or run only targeted tests of the affected features’ observable behavior. Leave unrelated tests untouched. Do not test implementation details such as private methods, internal call order or source structure.

Change an existing test’s expectations only when the feature’s intended behavior changes. If unchanged behavior regresses, fix the implementation. Never weaken, skip, remove or rewrite a test just to make it pass.

Do not run or save a full test suite or its output. Select individual test cases or a focused test file. Keep successful output to a short summary and inspect only the relevant failure details. Reuse passing results while the behavior and its dependencies are unchanged.
