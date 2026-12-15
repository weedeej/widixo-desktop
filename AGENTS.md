# Widixo Desktop

Work here on the Electron host, assistant integration, local production, media tools, paired-device server and signed desktop releases. Standard renders run directly on the host. Keep desktop approval for generated scripts, dependency installs and custom compositions. Keep the verified first-use downloader out of the repository and installer.

Use the sibling widixo-core checkout for shared editing logic and UI. The paired client and PWA are in widixo-companion. Refresh installed copies with npm ci when a sibling dependency changes. Use the shared timeline commands and source evidence when editing. Keep source context out of reusable templates.

Run npm start for development. Keep signing keys, local models and built releases outside Git. Preserve existing user profiles, update signatures and device pairing compatibility.

## Testing

Run only targeted behavior checks for the change at hand. Do not run or save a full test suite or its output. Select individual test cases or a focused test file. Keep successful output to a short summary and inspect only the relevant failure details. Reuse passing results while the behavior and its dependencies are unchanged.
