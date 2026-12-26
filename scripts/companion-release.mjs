import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { describeFile, releaseKey } from './release-key.mjs'

// Run after the kit is complete. Include the signed index once in the
// Companion GitHub release notes so the host can verify the ZIP before use.
const { version } = pkg
const name = `Widixo-Companion-Kit-${version}.zip`
const files = [{ name, ...(await describeFile(join('release', name))) }]
const { signManifest } = await releaseKey()
const signed = signManifest({ schema: 1, version, files })
const notes = join('release', `Widixo-Companion-Update-${version}.md`)
await writeFile(notes, `<!-- widixo-update:${signed} -->\n`)
console.log('Prepared ' + notes)
