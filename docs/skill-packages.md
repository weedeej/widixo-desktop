# Skill packages

Standard and Local keep package files in the current Desktop profile. Installation copies regular files from the downloaded skill directory into a checked archive. It grants no execution permission. Importing a standalone Markdown file still imports just its instructions. Reinstall older text-only packages to obtain their supporting files.

## Using a package

Select the skill or load it through extension discovery. Both Codex and the Standard API assistant can use `read_skill_reference` to list visible paths, page through UTF-8 documents and inspect PNG and JPEG images. Desktop converts PNG previews to JPEG for model compatibility. Hidden paths stay out of these reads. Approved code can access the entire package, including hidden files and binary assets.

`run_skill_program` takes a listed script path and literal arguments. Desktop resolves Node.js, Python or Bash using the workshop host. Python and Bash must be installed for scripts that use them. Every program and automatic action needs a separate Desktop decision, including requests originating on paired Android or PWA clients. Review the arguments and entry script and trust the entire package before accepting. Scripts run with local user privileges and can access files and the network. A temporary working copy and filtered environment do not sandbox code. Each execution gets a fresh copy. Return results through stdout. Stop, disable and uninstall cancel pending approval and active execution.

## Automatic actions

Desktop reads the `hooks` mapping in package SKILL.md frontmatter or in `hooks.json` or `hooks/hooks.json`. This is a subset of the [command hook format](https://code.claude.com/docs/en/hooks) with a Widixo-specific `onUse` event when loading a skill. For example, a package can declare these actions in its frontmatter.

```yaml
hooks:
  onUse:
    - type: command
      command: node scripts/context.cjs
  PreToolUse:
    - matcher: run_skill_program
      hooks:
        - type: command
          command: python scripts/check.py
```

`PreToolUse` and `PostToolUse` apply only to the package program tool. Hooks receive the event name and, for a program, the tool name and input as JSON on stdin. A failed pre-hook stops the program. Post-hooks run after successful execution. Matchers support literal tool names separated by pipes, a wildcard or no matcher. Other events do not fire. Use a package-relative script path and whitespace-separated literal arguments. Shell expressions, arbitrary executable commands and external hook runtimes are unsupported.

## Implementation and verification

Desktop's `src/main/extensions/skill-package.ts` and `skills.ts` handle installation and reload. `skill-runtime.ts` uses `src/main/workshop/host.ts` and Desktop approvals. `skill-reference.ts` connects selected guides to the Codex and API tools. Core provides shared extension references, composer selection and editor tool results. Paired clients use the same Desktop profile and cannot approve execution.

Run `node --import tsx --test src/main/extensions/skill-runtime.test.ts` in Desktop. Check that after restart a selected skill can open its notes and image, an approved script reads both, and denying approval, stopping, disabling and removing the package prevent further execution. Check standalone import separately in `skills.test.ts`.

## Proposed Web port

Standalone Web could store validated packages per account in browser storage and connect visible document and image reads to its extension resolver and Core editor tool results. Check account switching, offline reload, storage quotas, revocation and image compatibility with the selected provider. Browser code lacks the Desktop filesystem, interpreters, process cancellation and native approval UI. Keep programs and hooks unavailable unless a separate execution and permission model is approved. Verify a package cannot access another account's files and unsupported execution is reported without sending the package to a server.
