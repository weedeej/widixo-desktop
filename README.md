<img src="docs/icon.png" width="72" height="72" alt="Widixo">

# Widixo

[![All-time downloads · Download the latest Widixo Standard Setup for Windows](https://img.shields.io/github/downloads/weedeej/widixo-desktop/total?label=all-time%20downloads)](https://github.com/weedeej/widixo-desktop/releases/latest/download/Widixo-Standard-Setup.exe "Download the latest Widixo Standard Setup for Windows")

A video editor with a persistent timeline, an editing assistant and deterministic rendering. You can change any cut in the inspector, undo it or restore a saved checkpoint.

![Afterglow in Widixo with a multitrack timeline and a draft request to cut on the next beat](docs/screenshots/editor.png)

This repository contains the Windows editor and its pairing server. The only sibling checkout needed to build and run Desktop is [widixo-core](https://github.com/weedeej/widixo-core). An installed Android companion can connect to the standalone desktop. The optional [Companion kit](#develop) also includes the installable web app, Android APK and signed phone updates.

## Run

Choose a Windows x64 edition from the [latest release](https://github.com/weedeej/widixo-desktop/releases/latest). **Standard** lets you edit as a guest or sign in to sync projects. **Local** opens directly in guest mode with its own library and no Widixo Web connection, sign-in, project sync or account-managed providers. You can install both side by side.

| Edition  | Setup                                 | Portable                                 |
| -------- | ------------------------------------- | ---------------------------------------- |
| Standard | `Widixo-Standard-Setup-<version>.exe` | `Widixo-Standard-Portable-<version>.zip` |
| Local    | `Widixo-Local-Setup-<version>.exe`    | `Widixo-Local-Portable-<version>.zip`    |

- **Setup** — Run the installer for your Windows account. Stay online while Setup downloads and verifies [yt-dlp](#import-from-youtube) and any missing FFmpeg and FFprobe tools. If the download fails, reconnect and retry. Open **Widixo** or **Widixo Local** from the Start menu or desktop shortcut.
- **Portable** — Extract the entire ZIP. Open `Widixo/Widixo.exe` for Standard or `Widixo Local/Widixo Local.exe` for Local. Keep the files together. Widixo fetches missing FFmpeg and FFprobe tools when needed, which can happen while preparing the demo project. The first YouTube search or import fetches yt-dlp if needed.

Within each edition, Setup and Portable share projects, preferences and verified tools under your Windows profile by default. Both editions can use existing FFmpeg and FFprobe installations on PATH and leave the system PATH unchanged. The Windows executables have no Authenticode certificate.

For the separate [Companion kit](https://github.com/weedeej/widixo-companion/releases/latest), extract everything into a writable folder and open the top-level `Widixo.exe` in the host folder. Keep its `versions` directory in place. The kit's update manifests carry Widixo's signature.

Manual editing, local analysis, instrumental music, saving creative templates and export work without a Codex account.

### Connect Assistant to ChatGPT

1. If Setup offers **Install Codex CLI**, select it to download Codex for your Windows account. You can skip it and choose **Install Codex** in Assistant later, including after an update or when using Portable.
2. In Assistant, choose **Sign in with ChatGPT** if prompted. Complete sign-in in your browser. Widixo recognizes an existing Codex session automatically.
3. Once **ChatGPT Connected** appears, send your request. Anything you typed before connecting stays in the message box. You can leave the API key fields alone.

Manage Codex in **Settings > Model & account** in Standard or **Settings > Codex CLI** in Local. In Standard, signed-in Widixo users can manage API connections under **Other providers**. If an API connection is active, choose **Use** beside **Codex CLI** to switch back.

Widixo also supports [custom providers](docs/codex-providers.md) that handle their own authentication. A connected status confirms communication with the CLI. The provider checks its own credentials when you send a request. For a custom CLI installation, set `CUTLINE_CODEX` to the absolute path of a native Codex executable. The [app-server interface](https://developers.openai.com/codex/app-server/) uses experimental dynamic tools.

## Feedback

Press **?** and choose **Send feedback** beside **Replay tour**. Enter a title and description, then choose **Review public issue on GitHub**. Check both fields in your browser. Only submitting on GitHub makes the issue public.

The [Core dialog](https://github.com/weedeej/widixo-core/blob/main/src/ui/Dialogs.tsx) uses [Desktop](src/main/controller.ts) to open the [prefilled issue](src/main/feedback.ts). Paired Android, the PWA and standalone Web do not show this action.

## Widixo account

In Standard, choose **As guest** to keep editing your local library, or **Sign in** to open Widixo Web in your usual browser. Confirm **Connect desktop** in the browser. Reopen the account dialog from the title bar to sync or sign out. Existing local projects stay in the guest library. Each signed-in account has its own local media links, settings, extensions and paired devices. Switching profiles disconnects the previous companion session. The Codex CLI connection is independent of Widixo sign-in.

Standard uses `https://widixo.weedeej.dev` for [Widixo Web](https://widixo.weedeej.dev/app) when `WIDIXO_ACCOUNT_ORIGIN` is unset or empty. Local ignores this variable. To change the Standard account service, set the origin without the `/app` path in the environment or copy `.env.example` to `.env.local` in the source checkout and edit it. Packaged launches can set `WIDIXO_ENV_FILE` to an absolute file path. Process values take precedence. Use a loopback Web preview for development.

If you previously signed in at `widixo.a2aletheia.com`, sign in again with the same account on the new domain. Desktop reuses your local media links and pending edits. Saved sessions stay tied to the domain that issued them.

**Settings > Model & account** lists Codex CLI and your saved OpenAI, OpenRouter and custom OpenAI-compatible connections. Choose **Add provider** to test and save another key, or **Use** to change the active provider on this desktop. Your Codex login and model preferences stay available. Account provider keys and headers go directly to the Web vault. Only a connection ID is saved on this device. Removing a connection removes it across the account. Sign out and back in to approve provider access if you previously granted only project access.

API edits use the Web broker, which tries Responses first and falls back to Chat Completions when Responses is unavailable. Tests and editing can incur provider charges. Each connection has separate video and audio analysis permissions shared with Web. Desktop decodes samples and executes edits locally. On supported connections, a separate opt-in for the default model allows the broker to send entire original files to the provider, including metadata and embedded audio. Changing the default model clears this permission. Original videos require both video and audio analysis. With audio analysis alone, only WAV and MP3 originals are eligible. The paired Android and web companions use the desktop selection.

Desktop sends the enabled library names and versions to the selected assistant. API providers can submit a self-contained Remotion composition. In **Request approval** mode, review the entire TSX entry before allowing it to run. **Full access** lets the assistant save, render and import the composition without prompting. MCP, general-purpose scripts and assistant-initiated dependency installs still require Codex CLI.

Signed-in projects save locally and sync edits, history, checkpoints, storyboards, templates, annotations and conversations. Desktop and Web check for changes when they regain focus and the editor is idle. Choose **Sync now** on Desktop to check manually. Relink original files once on each device. File paths, previews, exports, Codex credentials and host permissions stay local. If two clients edit the same document, **Load synced copy** saves the local state to a `conflict-*.json` backup in that account's projects directory before loading the shared version.

Annotated and analyzed originals use a local content digest so the same bytes can restore evidence at a different path. Replacing a source clears its old analysis and requires relinking the new source on other devices. If an older project contains analysis without a digest, open and save it with the original available before moving it.

## Preview media

On Android and the web companion, drag the divider below the preview up to give the selected panel the full workspace. Drag it down to restore the preview. In a side-by-side layout, drag left to expand and right to restore. You can also tap the divider. Hiding the preview pauses playback. Switching panels keeps your layout until you change projects.

Click a media card in **Media**, or tap a card in **Library** on the companion. A video or audio file opens in its own player with playback and seek controls. Photos open at a larger size. If your device cannot decode the original, the desktop creates a compatible preview and caches it for later. Closing the player cancels any pending preview conversion. The timeline and running agent are unaffected. In selection mode, tapping a card selects it.

## Select media in order

Open **Media** on desktop or **Library → Media** on Android or the web. Choose **Select**, then pick sources in the order you want. The numbers on the thumbnails show that order. Select a source again to remove it and renumber the rest. On desktop, Ctrl-click toggles a source and Shift-click extends the selection from the last pick. Search to narrow the list. **All shown** and **Clear shown** affect only the current matches. Relink missing files before selecting them.

- **Add to timeline** appends photos and videos to the original Video track and audio files to the original Audio track, preserving selection order on each. One Undo removes the batch.
- **Assistant** puts numbered sources above the message box. Remove any unwanted chips, then describe the edit. Try “Use these shots in order, trim the pauses and keep the last reaction.” The assistant can still see the project context.
- **Templates** starts a rough cut with the selected media as its source pool. Review the pool before starting.

## Import a media link

Choose **Media → Import URL** on desktop or a paired device. Paste a direct HTTPS link to an audio file, image or video, then choose **Import**. The desktop saves a local copy in the project that remains available after the link expires. The link must work without cookies or sign-in. Private network destinations and playlists are unsupported. For a YouTube page use **YouTube** instead.

## Import from YouTube

Use **Media → YouTube** for one public video or Short. Paste the full link, then choose **MP4** for video or **M4A**, **MP3** or **WAV** for audio. MP4 defaults to a maximum height of 1080 pixels. For an excerpt, enter absolute seconds in **Start** and **End**. For example, enter 70 and 80 for the ten seconds starting at 1 minute 10 seconds. A timestamp in the link is ignored. Leave both fields blank for the whole recording.

Choose **Import** to add the converted copy to Media. The Windows host downloads the source, converts it with FFmpeg and saves the result under `projects/downloads/<projectId>`. The excerpt starts at zero in Widixo. Back up these copies with the project. Playlists, ongoing live streams and sign-in prompts are unsupported. Keep the source download under 8 GiB. If YouTube requires sign-in, import an authorized local file instead.

To find a source, ask Assistant a question such as “Search YouTube for the Blender Foundation’s Big Buck Bunny trailer and show me three links.” To use a result, ask for an import or a cut. Widixo skips license checks unless requested.

The desktop host sends search terms directly to YouTube using yt-dlp. Search requires no browser, extension, signed-in account or separate Codex turn. Assistant receives public video titles, links, channels and durations when available. The default is five results, with up to twelve per search. Searching leaves your media library unchanged. If search is unavailable, you can still supply a public video link.

You can also give Assistant a direct link and ask for a specific excerpt or audio format. Widixo includes the [YouTube guide](assets/skills/youtube.md) automatically for links when the skill is enabled. You can select it with `$youtube`.

Setup downloads the [pinned official yt-dlp release](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.12) during installation. Portable downloads it on demand. Widixo verifies the file size and SHA-256 digest before caching it for the current Windows user in that edition. In Standard, guest and signed-in profiles can reuse that copy. To use a different executable for the current profile, select it under **Settings → Local processing**.

## Assistant shortcuts and extensions

Open Assistant on the desktop or a paired phone. Type a prefix or tap its button. Search by typing. On desktop, use the arrow keys and Enter to select a match. On mobile, tap a match. New Line inserts a line break and Send submits the message. Remove a mention with the × on its chip. Settings has a searchable category list. Use Ctrl+F within Settings to find a category, model, skill or server.

- `/` opens commands. Try `/beat`, `/review` or `/rough-cut` to insert an editable brief. Read it, add details and press Send. Commands like `/model`, `/export`, `/skills` and `/mcp` open the corresponding controls.
- `@` selects a project source, an individual timeline clip, an enabled library or an enabled MCP server. Widixo resolves the mention to an ID before sending. Mentioned visual sources get priority in the initial storyboard samples. Other project context remains available.
- `$` selects editing guidance. Assistant can reuse relevant guides in follow-ups. Try `$remotion-audio`. Selected instructions go to Codex with the request. Skills work without MCP.

### HTTP requests

Ask Assistant to call an endpoint directly. For example, “POST the current timeline as JSON to http://localhost:8080/cut and tell me the response status.” Localhost refers to the desktop, even when you ask from a paired phone.

With **Request approval**, review the method, URL, headers and body on Desktop. **Allow once** sends only that request. **Allow always** permits future requests with any method, path or body to the same origin (scheme, host and port). This applies across projects and paired devices in the current Desktop profile. In **Settings → Data sharing**, choose **Revoke** beside a site or **Clear HTTP approvals** to remove all saved sites.

With **Full access**, Widixo’s HTTP tool sends requests for Codex and API assistants without prompting, including requests from paired devices. Switching back to **Request approval** restores prompts for all origins you haven't explicitly allowed with **Allow always**.

Desktop imports successful WAV responses directly into **Media**. For speech generation, use `Accept: audio/wav` so the request has the same time allowance as a media download. The assistant receives the media ID and audio details. The audio stays on Desktop. Other binary responses are omitted.

The assistant receives text responses. Use HTTPS for sensitive data and keep credentials out of requests. For a private network service, use its IP address. Widixo checks other hostnames for public addresses and does not follow redirects.

### Libraries

Click the puzzle piece beside the theme and settings controls, or open **Settings → Libraries**. Browse **Recommended** or search the public npm registry. Click a package name to inspect it on npm and review its exact version before choosing **Install**. The desktop needs Node.js and npm for installation and custom rendering. Use packages you trust. An installed package can execute code when a composition imports it. Libraries that require their own build pipeline or interactive browser input may need adaptation.

**Recommended** lists `sculta-3d` as an optional modeling library. Widixo ships the recommendation only. The [3D guide](assets/reference/3d.md) works with the available libraries and the user's selection.

Install once for all projects in the current Desktop profile. Android and the paired web app use that same catalog. Approve changes requested by a paired device on Desktop. Switch a library off to keep its files and hide it from new compositions. To change its version, select a published version from the dropdown and choose **Update**. Use the trash icon and confirm **Uninstall** to remove the library from the profile. Previously rendered videos remain in their projects.

In Assistant, type `@` and select a library, for example “Use @motion for the title reveal.” Scoped packages use their normal spelling, such as `@radix-ui/react-slot`. Assistant can choose enabled libraries without a mention. For consistent previews and exports it drives animation from Remotion frames.

### Skills

In **Settings → Skills**, filter by category or search for a guide. Built-in guides are grouped under **Remotion** and **Media**. On the desktop you can create, install, categorize and disable skills. Enabled skills are also available on paired devices.

- **New skill** saves your own Markdown instructions. Choose an existing category or type a new one. Personal skills default to **Personal**.
- **Import Markdown** copies one trusted UTF-8 file up to 64 KiB. A `SKILL.md` can include YAML `name` and `description` fields. Importing a single file leaves linked files behind.
- **Install package** accepts `owner/repository`, an HTTPS source, or `owner/repository@skill`. You can also paste a command such as `npx skills add vercel-labs/skills --skill find-skills`. Choose a category and select **Install**. Existing skills with the same name are skipped. Open an installed skill to review its instructions and references or change its category with **Save category**.

Use only sources you trust. Package installation needs Node.js, npm, npx, Git and internet access on the desktop. Widixo runs the [skills CLI](https://github.com/vercel-labs/skills/blob/main/docs/commands.md) in a temporary directory and saves a local copy in its own library. Packages can include Markdown and text references that the assistant reads on demand when you select the skill. Widixo also keeps programs, hooks and binary assets. Each program or automatic hook needs desktop approval and runs with your local user privileges. See [Skill packages](docs/skill-packages.md).

### Optional MCP tools

Widixo ships with an empty server list. No asset service is connected. In **Settings → MCP servers** on desktop or a paired device, add a server you trust.

- For **Streamable HTTP**, enter an HTTPS endpoint. HTTP also works on localhost. Leave **Bearer token** blank to detect OAuth automatically. If the provider requires sign-in, finish in the desktop browser. Public servers can connect without sign-in. You can supply a bearer token directly if the service provides one.
- Turn on **Custom headers** for extra HTTP fields such as `X-API-Key`. Enter up to 24 distinct names and single-line values. Widixo manages fields such as `Authorization` and `Cookie`. Tokens, OAuth credentials and custom header values are encrypted on the desktop.
- For **stdio**, enter the executable, one argument per line and any extra environment variables by name. Arguments are saved in plain text. Keep secrets out of arguments, URLs and descriptions.

Connecting or refreshing contacts the service or starts the program to list tools. **Local programs run directly on the desktop with your account's permissions.** Review the tools and save your selection to enable the server. Disabling a server keeps its settings and hides its tools in Widixo. If you configured the same server in Codex CLI, [desktop edits with Full access](#production-workspace) can still use that connection.

Widixo checks the tool list whenever it connects. **Refresh tools** checks it manually. Both keep your selections for that server across restarts. New tools start unchecked. If a selected tool disappears, Widixo remembers your choice while the other tools remain available.

If a selected tool’s inputs, description or annotations change, Desktop asks you to review that tool when it’s needed. Choose **Approve update** to remember the new definition or **Cancel** to leave that tool unavailable. You can keep using the unchanged tools without returning to Settings. Reordering fields alone requires no review after Widixo has recorded the current definition.

To replace saved headers, open the server, choose **Change custom headers**, re-enter the full set and choose **Reconnect and review**. Switching off headers before reconnecting removes the saved set. Replacing headers or signing out clears local OAuth credentials and tool approvals. Signing in again through the browser requires a fresh selection. Automatic token renewal keeps your choices. To revoke access at the provider, use its account settings. To change the endpoint or bearer token, remove and add the server again.

Use `$skill` or `@your-server` to select an extension. Codex can also search enabled skills and approved MCP tools on demand, then load the matching guide or tool definition. It can reuse relevant selections in follow-ups. Tell Assistant when you want to change or stop using a tool. Widixo connects to a server when you select it or the assistant needs it for your request. Prior use does not authorize new external actions or charges. Tool arguments go to the server and results can go to Codex. Tools may take external actions or incur charges. Chat records a short activity summary. This integration supports MCP tools, including text and image results. When you ask for generated media, Assistant can use **import_url** to bring a direct HTTPS result into Media. Widixo keeps signed query strings on the host and gives the assistant a temporary reference for that edit.

Android and the web companion manage the active desktop profile’s skills and MCP servers. Approve package installs, connections, reconnects and tool grants on the desktop, even under **Full access**. Review the program, arguments and environment variable names before starting a local server. Complete any OAuth sign-in in the desktop browser. Paired devices can supply credentials and replace custom headers, but cannot retrieve saved credentials, program settings or private endpoint paths. The settings list and assistant menus refresh on both screens when the library changes.

## Creative templates and production

In an empty project, open **Templates**, choose a template, enter a **Prompt** and select **Create from prompt**. For example, try “Open with the words Midnight Market, then reveal the opening date in a neon title sequence.” Assistant can make editable titles or generate a custom Remotion scene. Review the draft before applying it. You can also start without footage in an existing project by clearing the source selection.

When you save or customize a template, **Required libraries** lets you choose an installed package or enter an npm name and select a published version from the dropdown. A template can have no requirements. Saving a cut picks up the versions used by its generated compositions. A template carries the package list across projects. Install, enable or change versions in **Libraries** if the template flags a mismatch.

To revise a saved template, ask Assistant “Update Midnight Market to use slower title entrances and keep its library versions.” Assistant edits the same template and increments its version. A built-in template can be customized and saved as a copy. See [Template and library integration](docs/template-libraries.md) for the data model, rendering path and Web port guide.

For a cut based on footage, follow these steps.

1. Open **Media → Discover moments** to search or annotate candidate shots. Leave the search empty for ranked highlights. Thumbnails, motion and music measurements are cached on the host. The assistant can request closer samples and a music map with local tempo, accents and confidence.

   <p align="center">
     <img src="docs/screenshots/discover-moments.png" width="600" alt="Discover moments with a timecoded note to hold on the sailboat until the next beat">
   </p>

2. In **Templates**, choose **Cinematic memories** or one of your saved creative templates. Review the guidance, choose the media pool and add any constraints for this project. **Make rough cut** starts a Codex turn and leaves the live edit in place. You can also ask Assistant to make a film from the project.
3. Select **Review rough cut** in Assistant or Templates. Click a scene to seek, read its source interval and editorial reason, or lock it before requesting revisions. Check any timing or framing notes. The preview must match the current edit, sources and template version before you can apply it. Recheck after changes. The draft keeps its own copy of the direction when the library changes.
4. Choose **Apply cut** or **Replace timeline**. One Undo restores the previous cut. Select a shot and edit its layers, motion, editorial notes and sound in the Inspector. A draft and its locks stay in the project until applied or discarded.
5. Choose **Templates → Save** to review the reusable rules. A production cut supplies its own direction. Older edits can supply measurable patterns. **Suggest rules with Codex** is an optional read-only analysis turn. Review the suggestions for private references before saving. The shared library stores the name, rules and optional library requirements. Per-shot explanations, analysis, source ranges and linked files stay in the project.

You can also ask “Save this cut as a template called Quiet weekends.” Template names and rules can include source names, links, identifiers and timecodes. Widixo captures the current cut’s creative direction or derives patterns from the timeline, such as typical shot length, framing, transitions and the balance between music and camera sound. It leaves out source files, media notes, transcripts, observations and shot-by-shot decisions. Review the reusable wording in **Templates** before using it in another project.

Widixo 0.9.0 removes fixed layout templates. To keep an exact version of a timeline in its original project, choose **Checkpoints → Save checkpoint**.

### Understanding the footage

For a new assistant rough cut, Widixo surveys the selected photos and videos in batches. Without a selection the survey covers the project library. It includes quiet images and reports unavailable files. Large libraries take more time and model input. Select a smaller source pool in **Templates** to focus the search.

The assistant groups related moments by event and records observations tied to sampled source times. Each selected shot and visual layer must have an observation and samples covering its source interval. The assistant checks a separate soundtrack using music analysis, a generated beat grid or a transcript. Direct assistant edits check newly introduced material without requiring a survey of the whole library. Manual edits stay available and older drafts can still open.

In **Review rough cut**, expand **Story context** for the narrative and coverage, then **Source notes** under a scene for observations, uncertain details and sample times. Sampling can miss a quick reaction. It cannot verify the assistant's interpretation or anyone’s identity. Give important background in the project brief or media notes. Ask for corrections before applying the cut.

### Rendering

New projects and production drafts default to **Production · Remotion**. Existing projects keep their original renderer. Select the aspect ratio above the monitor to open **Canvas** and switch between Production and **Quick edit · FFmpeg**. Adding layers or volume envelopes enables Production. The editor prevents switching to Quick while these features are in use.

The Windows host ships a prebuilt React composition, headless renderer, fonts and a native compositor. Production uses Remotion for animated layers, photo arrangements, graphics, titles and fades. FFmpeg prepares frame-aligned sources, mixes audio and finishes the MP4. Allow temporary disk space for intermediate media. The [Remotion license](https://www.remotion.dev/docs/license) applies. The built-in timeline worker honors `REMOTION_LICENSE_KEY` when configured. See [Remotion render reporting](https://www.remotion.dev/docs/telemetry).

### Production workspace

Timeline production and previews run directly on the host through the packaged Remotion renderer and FFmpeg. Docker is unnecessary. For custom compositions, install Node.js and npm, then open **Settings → Production workspace** to prepare the pinned dependencies. Python and Bash use the host’s installations when needed.

Choose the access mode below the Assistant message box or in **Settings → Production workspace**. **Request approval** is the default. Review each script, file write, package install, custom composition or workspace import on the desktop. **Allow once** applies only to the displayed action. **Full access** skips these prompts and Widixo’s HTTP approvals. This applies to Codex and API assistants across projects and paired devices until you switch back. Only the desktop can change access or approve an action. Custom code runs with your file and network permissions. Standard timeline edits and renders need no approval. Library changes requested from a companion still require desktop approval. Widixo’s MCP tools keep their separate permissions.

When you start a Codex edit on Desktop with **Full access**, the main assistant also uses your [Codex CLI configuration](docs/codex-providers.md#desktop-access). This includes native tools, apps, plugins, MCP servers, hooks, search and agent settings. CLI tools and hooks can read files, run commands or contact services under their own permissions, independently of the tools you enable in Widixo.

Your CLI sandbox and approval policy still apply. When Codex asks, you can approve a command or patch once, grant permissions for the current turn or confirm a simple MCP request on Desktop. Widixo declines forms that ask you to enter data.

Edits in **Request approval** mode and requests from paired clients stay isolated from these native tools and hooks. The same applies to Widixo’s read-only summaries and template extraction.

### Background tasks and reviews

For a larger edit, Widixo can assign up to three background subagents at once. Try “Have one subagent draft captions and another plan the beat cuts while you organize the shots.” Each gets a focused task, selected source samples and any additional context the main editor supplies. Subagents can inspect those samples and the bundled Remotion guides to prepare shot lists, title copy, caption drafts, beat plans or Remotion code. Helpers and specialist reviewers can run scripts under the same Desktop permissions and delegate focused tasks using their assigned sources. Nested subagents share the three outstanding slots. The main editor remains responsible for timeline changes.

The main editor can keep editing, wait for an individual result or cancel an assignment. It checks and applies the results. **Stop** cancels unfinished assignments. These tasks use additional tokens included in project usage.

Assistant can also consult up to three independent Codex reviewers at once about context, rhythm, direction or quality. Each receives the brief, a focused question and relevant samples or measurements. Reviews count toward project usage. Reviewers cannot edit the project. The read-only template extraction mode has no access to scripts, web research or parallel reviews.

## Updates

Check the version beside the **Settings** title. If you use Setup or Portable 0.10.26 or earlier, update manually once. Close Widixo and choose the [latest download](https://github.com/weedeej/widixo-desktop/releases/latest) for the same edition. Run Setup or extract the Portable ZIP into a fresh folder.

Standard and Local check GitHub Releases when the project loads at startup and every five minutes afterward. Click **Update to …** in the title bar or select **Settings → Desktop updates → Check for updates**. Widixo checks the signed release details, selects the matching edition and package, and waits for you to start the download. It verifies the file size and SHA-256 digest before opening the installer or showing the ZIP.

- **Setup** — Save unfinished work, then click **Download and install**. Widixo closes and opens the interactive installer.
- **Portable** — Click **Download ZIP**. Widixo shows the verified ZIP in Downloads. Close the old app and extract the ZIP into a fresh folder.

The packaged Companion host checks [Companion releases](https://github.com/weedeej/widixo-companion/releases/latest) on startup and every five minutes. Choose **Settings → Desktop updates → Check for updates** to check immediately. New versions also appear in the title bar. Save any unfinished text, finish transfers or renders, then choose **Update and restart**. The launcher waits for the new editor to load a project before switching versions. If verification or startup fails, the previous version reopens. Your project library and device settings live outside the installation.

Kit hosts through 0.11.6 check a signed folder only. To upgrade one, extract the latest kit and use **Choose folder** to select the extracted host folder containing `cutline-update.json`. The new host checks GitHub first and can use the signed folder if GitHub is unreachable. **Choose folder** checks a folder manually. Reserve space for the full new version locally. Older versions are kept for recovery.

For developers, increment the package version for each distribution and increase `cutline.androidVersionCode` in both repositories for every new published APK. Increase `cutline.bridge` when the editor requires an incompatible native API, and ship a new native version at the same time. Run `npm run companion` to create a signed host, publish the local feed and build the companion. The first build creates the permanent desktop installation. Later releases leave it running. Use `npm run build` for iterative work.

Back up the private update key in `%USERPROFILE%\.cutline\signing\updates.pem` and the separate [Android release keystore](https://github.com/weedeej/widixo-companion#updates) in `%USERPROFILE%\.cutline\signing\companion.p12`. Keep both outside release archives and source control. Use `WIDIXO_RELEASE_KEY` to supply the existing update key on another build computer. Losing either key breaks update continuity.

### Update paths

Core provides the [update controls](https://github.com/weedeej/widixo-core/blob/main/src/ui/Updates.tsx). The [Desktop update service](src/main/updates/service.ts) selects the [matching Windows download](src/main/updates/github.ts) for standalone builds. The [packaged kit host](src/main/updates/host.ts) verifies the signed ZIP details before using Windows `tar.exe` to unpack the new version. It reuses [signed folder staging](src/main/updates/desktop.ts) and launcher rollback. Both can skip intermediate releases. Verify a direct jump from an older version, matching edition and package, and rejection of altered files. Check the kit separately with a signed host folder.

The [Android updater](https://github.com/weedeej/widixo-companion/blob/main/android/app/src/main/java/com/cutline/companion/GitHubRelease.java) checks for the latest APK independently of Windows. Verify the Android version code and signer when testing direct upgrades. The paired Android app also gets signed editor updates from the [kit host](src/main/companion/updates.ts). Reload the paired PWA after updating its host. On either client, tap the sliders beside **Export** to check the editor version. Standalone Web receives its editor from the deployed site. Reload it and check the version in **Settings**.

## Web companion (PWA)

Use the Companion kit to open Widixo in a browser on another computer, tablet or phone. The Windows desktop hosts the editor on your network and does the processing. Keep it running while editing. Both companions share your active project. Only one companion can be connected at a time.

1. In **Settings → Companion devices** on Windows, choose the adapter on your trusted private network. Click **Start host**, then **Start web app**. The browser uses HTTPS on port 49462. The Android app keeps its own connection on port 49461. Keep both ports off the public internet. The loopback address works on this computer only.
2. For the local web address, choose **Save certificate** and transfer the public `.cer` file privately to the device. Open **How to trust it**. Check the SHA-256 fingerprint against the desktop before trusting it. A trusted root affects the device's security. If you cannot verify the file, or if a browser warning remains, stop and check the address and certificate. For a configured proxy, follow [External hosts](#external-hosts).
3. Scan the QR code or open the full web address. The QR code contains only the address. Choose **Install Widixo** for [browser-specific installation options](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable) or continue in the browser. If installing, open the installed app before pairing. A browser tab and an installed app can have separate sessions.
4. Enter a device name and choose **Connect**. Match the full code on both screens and approve it within 90 seconds on the desktop. **Allow once** lasts for this session. **Trust and connect** lets this browser return while the host is running. Only approve a device you trust with your media, edits and selected assistant provider.
5. Use **Library → Import** to copy media to the host. Use **Export → Save to device → Download** for a finished file. The browser loads the current editor from the host when you reopen it. Only the offline notice and its icon are stored by the service worker. Editing needs a connection.

The web editor keeps the page steady during pinches, double taps and typing. Use **Zoom in**, **Zoom out** and **Fit timeline** to change the timeline scale. Browser keyboard zoom shortcuts still work. After a desktop update, reopen the web app or reload its tab.

### External hosts

Android accepts a DNS name, IPv4 address or bracketed IPv6 address with an optional port. Use a trusted network route or TCP passthrough to the Android listener on port 49461. The phone pins the exact desktop TLS certificate. Terminating TLS at a proxy breaks pairing. Match the full code before granting access. After a certificate change, verify the new host and pair again.

For the PWA, use a dedicated HTTPS origin such as `https://studio.example.org`. The origin cannot include a path, query or credentials.

1. Set `WIDIXO_COMPANION_WEB_ORIGIN` in the environment or the file selected by `WIDIXO_ENV_FILE` before starting Widixo. Start the host and web app in **Settings → Companion devices**.
2. On your trusted reverse proxy, terminate browser TLS with a valid certificate for the external origin. Forward the entire site to the **Local address** over HTTPS. Verify the upstream certificate against the selected IP with the certificate from **Save certificate**. The proxy can read the session and media. Keep it private and disable credential and request-body logging.
3. Preserve the browser's exact `Host` and `Origin` headers, including any nondefault port. For the example, the host is `studio.example.org` and the origin is `https://studio.example.org`. Forwarded headers alone do not establish the origin. Pass through cookies and the `X-Cutline` header, and leave media, uploads, events and commands uncached.

The setting adds the external link and QR code to **Companion devices**. It creates no listener, tunnel or forwarding rule. Select **Local address** to access the original link and certificate. Pair separately at each origin.

### Local certificate setup

- **Windows** — Open the certificate, select **Install Certificate** for the current user and choose the [Trusted Root Certification Authorities store](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/trusted-root-certification-authorities-certificate-store).
- **Android** — Use the device's [certificate settings](https://support.google.com/pixelphone/answer/2844832?hl=en) to install the file as a CA certificate if your device allows it. The native Android companion needs no certificate installation.
- **iPhone or iPad** — Install the certificate profile in Settings. Follow [Apple's certificate trust instructions](https://support.apple.com/en-us/102390) to enable full trust under **General → About → Certificate Trust Settings**. In Safari use **Share → Add to Home Screen**. No sideloading or Developer Mode is needed for the web app.

Widixo generates a certificate for the selected IP, discards the issuer's private key and uses encrypted OS storage for the server key. If secure storage is unavailable, the desktop identifies the certificate as temporary. A new address, certificate expiry or loss of the saved key requires a fresh trust check. Remove unused Widixo roots in your device settings. A stable local IP avoids changing the installed app's address.

**Stop web app** keeps Android available. **Stop host** stops both listeners and disables automatic startup. **Forget device** revokes a trusted connection. Disconnect before switching devices. If you closed the browser first, you can end its session on the desktop. Starting the web app with automatic startup enabled also enables its automatic restart on that adapter.

## Android companion

Install the APK from the [latest Companion release](https://github.com/weedeej/widixo-companion/releases/latest). If you used a test-signed APK, uninstall it first. This removes saved pairings and local Companion data. Projects stay on Desktop.

Open **Settings → Companion devices** in Desktop. Choose your Wi-Fi adapter, select **Start host**, and enter the displayed Android address on the phone. If upgrading from a pre-0.6.0 host, forget its old pairing on the phone first. Compare the codes, then choose **Trust and connect** to remember this phone. Enable **Start this host when Widixo opens** for automatic reconnection on the same adapter and address.

With standalone Desktop, Android uses its installed or previously updated editor. When it connects to a kit host, it checks for a newer signed editor and retrieves changed assets from the host. The release app checks GitHub for APK updates on launch and asks for your approval before installation. A paired kit can offer a signed APK when GitHub is unavailable.

Both screens share the active project. The computer stores uploads and runs Codex, analysis, preview generation and final renders. You can save finished exports to the phone. See [Android setup and build instructions](https://github.com/weedeej/widixo-companion/blob/main/android/README.md) for pairing, permissions, file locations and troubleshooting.

Python is optional. See the [analysis guide](src/main/perception/README.md) for OpenCV tracking, local Whisper transcription, the optional model download, and how to interpret musical sections.

## Assistant controls

### Creative brief and steering

Codex can answer a greeting directly. For editing requests, Widixo supplies the actions your message calls for. Codex can look up more tools, project details and editing guidance as it works.

If you start a Codex edit on Desktop with **Full access**, only Desktop can answer the brief or steer that turn.

When important creative choices remain open, Codex can ask five questions during the same turn. Straightforward tasks and clear follow-ups can proceed without a brief. You can also ask Codex to proceed without questions. In **Creative brief**, type your own answer or pick an option when offered. **Skip** leaves one choice open. **Use your judgment** skips the entire brief, and **Use answers so far** submits a partial brief. You can revisit answers before choosing **Continue**. **Stop** cancels the request.

Drag the top of **Creative brief** down or tap its heading to check your footage before answering. Escape and Android Back do the same. The assistant waits while you browse. Select the **Creative brief** bar at the bottom to return to the same question with your answers intact. Unsubmitted answers stay on that screen until the request ends or you reload.

During an edit, type a correction such as “Keep the original sound during the toast.” **Stop** changes to **Send** as you type. Clear the box to get **Stop** back. You can also use `/` commands, `$` skills and `@` mentions for media, clips or enabled MCP servers. The approved tools and guides you add become available for this edit. While the assistant is working, `/checkpoint` and `/export` prepare messages for you to send. Completed changes remain in place. To roll them back, stop the edit and use **Undo** or restore a checkpoint.

You can ask Assistant to select sources, seek to a moment, open the Inspector, switch renderers, rename the project, save a template or export an OTIO edit list. For a rough cut, review the preview first. An explicit request to apply that reviewed cut lets the assistant replace the timeline. With **Full access**, the API assistant applies it without another confirmation. A changed draft needs a new review and approval.

### Model and usage

Open **Assistant** and select the gear in the message box. The model controls open above the gear on desktop and in a panel on the right on mobile. Select **+** for commands, skills and mentions. You can change the model, reasoning level and speed tier there or in **Settings**. Choose **Save** to apply all three choices together. The dialog closes after the host confirms the update. Both devices share these preferences across projects. When Widixo cannot verify a default, it shows that the CLI controls the choice. A failed validation leaves your draft in the composer. The available options come from the linked CLI. Switching models clears incompatible overrides. Select **CLI default** to inherit a setting, or **Standard** to request normal speed even if the CLI uses a faster tier. Faster tiers may consume more of your allowance. These choices leave the CLI configuration unchanged.

**Settings → Project usage** shows the CLI's input and output totals. Input includes cached and uncached tokens. One turn can contain many model requests as the assistant invokes tools and reads results. The same context can count on successive requests. Widixo starts a fresh editing thread per request and records each thread’s last cumulative usage snapshot once. The turn total includes any tool discovery, creative brief, conversation summaries, background subagents and specialist reviews used during the request. Usage stays with the project when chat is cleared. The last-turn breakdown and tool count begin with the first request reporting usage in 0.2.1. Older project files retain only totals.

Consecutive calls to the same editing tool appear in a single activity row with a count. Expand the row to see the individual actions, failed attempts, and review links. The chat displays readable summaries while the agent still receives structured results.

## Timeline controls

The original **Titles**, **Video** and **Audio** rows stay visible even when empty. Choose **+** in the timeline to add a track with its first clip at the playhead. To move an existing clip, choose **Move to track** in the Inspector. Extra rows disappear when their last clip leaves.

Clips can overlap across tracks. The top visible video plays beneath all visible titles. Sound mixes from every unmuted video and audio track, even when another shot covers the picture. **Hide track** affects only the picture. **Mute track** affects only the sound.

Select **⋯** on a track to rename, reorder or lock it, shift its clips, close gaps or clear it. Setting a uniform volume replaces individual clip levels. Clearing a track keeps the media in your library. Each action takes one Undo.

Each video track with zoom points has a **Keyframes** lane beneath it. Select a diamond to open the clip’s Motion controls at that point. A number groups nearby points. Keyframes stay attached to their clip when you move or trim it.

Widixo 0.11 opens older projects. Once a project uses track settings or additional tracks, open it with 0.11 or later on every device. This also applies when only a draft, undo history or checkpoint still uses those features.

![A zoom keyframe selected on the Nightfall clip with Motion controls open in the Inspector](docs/screenshots/zoom-keyframes.png)

## Compose music

Choose **Media → Compose music** on desktop or **Library → Media → Compose music** on Android or the web. Leave the prompt blank or try “Soft lo-fi in D minor at 84 BPM.” The local composer interprets descriptions of mood and pace alongside musical notation to suggest style, tempo, beats per bar, key, mode and intensity. **Key** and **Mode** start on **Auto**. Check the suggested settings before generating. Manual changes take priority over the prompt. **Reset choices** restores automatic interpretation.

<p align="center">
  <img src="docs/screenshots/compose-music.png" width="445" alt="Compose music interprets the prompt as lo-fi in D minor at 84 BPM and matches the length of the cut">
</p>

Duration matches the cut when it lasts at least 2 seconds. Set **Beats per bar** or describe the meter in the prompt. Choose **Generate music**. Open the new source to listen, choose an existing or new audio track, then select **Add to timeline**. In the beat sync dialog, use **Beat track** to choose which track guides snapping or leave it on **Automatic**. The story notes include the seed and settings for recreating a take. A blank seed gives you a new variation.

The assistant can do this too. Try “Compose an upbeat electronic instrumental at 120 BPM for this cut. Add it under the footage, keep the dialogue clear and check the beat sync.” To audition alternatives, ask for tracks in Media without changing the edit.

The host synthesizes electronic, lo-fi, cinematic and funk instrumentals locally. It writes a 48 kHz stereo WAV under `projects/generated` and saves the exact beat grid for snapping. A track can run from 60 to 180 BPM. There are no vocals. Manual composition needs no account, Python installation, model download or music service. Assistant requests use the selected provider. Keep the generated WAV files with your project backups.

## Try an edit

1. Open **Afterglow**, the included 12-second project. Press Space to play. Click a clip to open the inspector. Drag an edge to trim, drag into empty space to move, or drag the center over another shot to reorder.
2. Click **24 beats** to inspect sync. Save a checkpoint from the history button before trying a different sequence.
3. In Assistant, try “Find the shot with the sailboat. Add a short lower title just for that shot, then inspect a rendered frame.” Expand the activity entries to see the individual actions and their results. Stop cancels pending work. Edits that already succeeded remain undoable.
4. Choose **Templates → Save** to keep the approach behind an approved edit. Read through the proposed principles and give them a reusable name.
5. Click the project name to create a blank project. Drop in new media, click each source to add story notes, and select the template you saved. The assistant chooses shots to fit the new material.
6. **Export** writes H.264/AAC MP4 at canvas size or OpenTimelineIO JSON referencing the source files. OTIO preserves tracks, gaps, source ranges and speed segments. Other editors may ignore title generators and Widixo-specific style metadata.

The question-mark button opens shortcuts and replays the skippable tour. Space toggles playback, arrows step by frame, S splits, Delete leaves a gap, and Shift+Delete closes it. Ctrl+Z and Ctrl+Shift+Z undo and redo.

## Data and processing

- The project name menu switches local projects. By default, guest projects live in `%APPDATA%/Widixo/projects` for Standard and `%APPDATA%/Widixo Local/projects` for Local. Set `WIDIXO_HOME` or the legacy `CUTLINE_HOME` to an absolute directory to isolate another profile. Use a different directory for each edition. Back up the projects folder **and** your original media.
- Files imported from the desktop stay in place. Android and web uploads, imported URLs, YouTube downloads and generated music have their own copies in the host profile. Use **Relink** after moving or replacing media to rebuild its poster and clear old analysis. The replacement must cover the original duration and streams. Removing a source from the library drops undo entries that depended on it. Current cuts and checkpoints must release the source first.
- Project JSON stores the media index, notes, analysis, current timeline, pending storyboard, up to 100 undo entries, checkpoints, project usage and conversation history. A sibling temporary file is flushed before each replacement. Moment annotations are separate files in the project folder. Templates and preferences live in the library index.
- Scroll up and choose **Load older conversation** to read earlier entries. As context fills, Widixo summarizes earlier exchanges for the model. **Context Compacting** and **Context Compacted** mark this in chat. Original messages remain readable. Clearing chat removes the conversation, its summary and previous selection hints. Observations stay in a separate project file and can be recalled for later edits. Replacing a file or changing its media notes invalidates the associated observations. Creative templates carry only general direction.
- A normal assistant turn includes editing instructions and tool definitions, your request, recent dialogue and any summary of earlier exchanges that fits the model’s context window, the project name, filenames, source properties and notes, analysis summaries, timeline, selected media, selected clip and playhead. Starting a creative template sends its rules, selected source pool, project background and canvas dimensions. For models with vision, up to five visual sources, prioritizing selections and mentions, each contribute an image or sampled storyboard when available. A full survey can send sampled images from every selected visual source to Codex. Tools can return additional frames, preview sheets, analysis, transcripts, observations, storyboards, this project’s checkpoint names and dates, and creative rules saved across projects. New Desktop profiles allow Codex to receive audio samples and entire original videos with sound. Turn off both together in Data sharing. Existing profiles allow sharing only if both permissions were enabled. App source code stays local by default. Account status, model discovery and limit checks use the CLI independently.
- For Codex CLI, Desktop Settings has separate opt-ins for audio samples and original videos. When you allow audio samples, compatible models can hear selected intervals. When you allow original videos, Codex Video Understanding can receive an entire MP4 or WebM, including its soundtrack, to inspect a requested interval. These choices also apply to paired requests. Only the desktop can change them. If the connector is unavailable, Widixo continues with local analysis and sampled frames where supported.
- The first playable change opens **Agent** on the timeline. You can switch tabs afterward. The monitor reuses a complete review when available. Otherwise it prepares upcoming footage during playback at a maximum 960-pixel long edge. Slow renders or transfers may still cause buffering. Preview MP4s are cached and trimmed to about 1 GiB at launch. Final renders use temporary space beside the destination, check geometry, frame count and audio duration, then replace the destination. Assistant exports have unique names under `projects/exports`.
- A video clip can hold separately timed picture, graphic and text layers. The base clip supplies camera audio. Additional visual layers inside that clip are silent. Use an audio track for separate sound. Zoom and volume interpolate linearly. Speed ramps use discrete rate changes. Review beat, musical section and tracking estimates against the actual output.

## Develop

To build all four downloads, use Windows x64 with Node.js 22.16+, npm, Windows `tar.exe` and 7-Zip (`7z.exe` on PATH). Check out matching versions of `widixo-core` and `widixo-desktop` side by side. These are the only repositories needed. The build downloads dependencies, the Remotion browser and a checksum-verified NSIS compiler. Run these commands in `widixo-desktop` on a clean checkout.

```powershell
npm ci
npm run downloads
```

`npm run downloads` builds both editions and writes the [four versioned files](#run) to `release/` in one pass. No edition flags, account configuration or Web deployment are required. Run `npm ci` again after Core changes.

For the GitHub Release tagged `v<version>`, attach all four versioned files and the generated `Widixo-Standard-Setup.exe`. This copy of the Standard installer keeps the README download link stable. Append the exact comment from `release/Widixo-GitHub-Update-<version>.md` to the release notes once. Keep it in the notes when editing the release. The updater reads the signed manifest there, so checks do not count as downloads. Publish as the latest stable release after verifying the uploaded files.

For Standard development, `npm start` launches the editor, `npm run build` checks types and produces the editor and native render worker, and `npm run package` creates the unpacked Windows app at `release/Widixo/Widixo.exe`.

To build the optional kit, check out the matching [widixo-companion](https://github.com/weedeej/widixo-companion) release beside Desktop and Core. Set up [Android release signing](https://github.com/weedeej/widixo-companion#updates) there and run `npm ci` in Companion. From Desktop, run `npm run companion`. This builds both apps separately, then adds the compiled Companion editor, PWA and APK to the signed host. Both builds must use the same update signing key. Follow the [kit release steps](AGENTS.md#build-and-release) to package and sign the ZIP and publish the matching Companion release.

Standard opens existing Cutline profiles in place, keeping their projects, pairings and credentials. Local starts with its own profile. Upgrading from an older launcher may require choosing the new host release folder once. The older internal executable name and update identifiers remain valid for signed updates.

[Shared core](https://github.com/weedeej/widixo-core) owns the editing model, creative templates, project history, editor UI and common scene layout. [Host tools](src/main/tools.ts) add local analysis and rendering. [Assistant instructions](src/main/codex/instructions.ts) and [the turn loop](src/main/codex/agent.ts) run on the host.

## License

The [MIT license](LICENSE) covers Widixo Desktop’s original code. Third-party dependencies and assets retain their own licenses.
