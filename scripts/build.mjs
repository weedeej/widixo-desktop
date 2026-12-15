import { build as bundle } from 'esbuild'
import { buildUI } from './ui.mjs'
import { buildWeb } from '@widixo/companion/web'
import { spawn } from 'node:child_process'
import electron from 'electron'
import { cp, readFile, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { Resvg } from '@resvg/resvg-js'
import { prepareReleaseKey } from './release-key.mjs'
import { copyAssets } from './desktop-assets.mjs'
import './production.mjs'

await prepareReleaseKey()
await buildUI('../../dist/ui')
await buildWeb()
await bundle({
  entryPoints: { main: 'src/main/index.ts', preload: 'src/main/preload.ts' },
  external: ['electron'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
})
await copyAssets('assets', 'dist/assets')
const icon = new Resvg(await readFile('node_modules/@widixo/core/assets/icon.svg')).render().asPng()
await writeFile('dist/assets/icon.png', icon)
// Include the optional multilingual OpenAI Whisper checkpoint only after verification.
if (existsSync('.models/tiny.pt')) {
  const sha = createHash('sha256')
    .update(await readFile('.models/tiny.pt'))
    .digest('hex')
  if (sha !== '65147644a518d12f04e32d6f3b26facc3f8dd46e5390956a9424a650c0ce22b9')
    throw new Error('Unexpected Whisper checkpoint checksum')
  await cp('.models/tiny.pt', 'dist/assets/tiny.pt')
} else await rm('dist/assets/tiny.pt', { force: true })
if (process.argv.includes('--start')) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electron, ['.'], { stdio: 'inherit', env })
  child.on('close', (code) => {
    process.exitCode = code ?? 1
  })
}
