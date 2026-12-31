import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { codexExecutable, installCodex } from './install'

async function profile(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'Widixo Codex install '))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))
  for (const key of ['LOCALAPPDATA', 'APPDATA', 'PATH', 'CUTLINE_CODEX', 'CODEX_INSTALL_DIR']) {
    const saved = process.env[key]
    t.after(() => {
      if (saved === undefined) delete process.env[key]
      else process.env[key] = saved
    })
    delete process.env[key]
  }
  process.env.LOCALAPPDATA = home
  process.env.APPDATA = join(home, 'Roaming')
  process.env.PATH = join(home, 'CLI on PATH')
  return home
}

test(
  'existing Windows CLI installs stay available offline without being replaced',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const home = await profile(t)
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('offline')
    })
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    const vendor = ['codex-win32-' + process.arch, 'vendor', arch + '-pc-windows-msvc']
    const npm = join(home, 'Roaming', 'npm', 'node_modules', '@openai')
    const nested = join(npm, 'codex', 'node_modules', '@openai')
    const managed = join(home, 'Widixo', 'tools', 'codex', 'bin', 'codex.exe')
    const native = join(home, 'CLI on PATH', 'codex.exe')
    const custom = join(home, 'custom.exe')
    process.env.CUTLINE_CODEX = custom
    process.env.CODEX_INSTALL_DIR = join(home, 'installer')
    assert.equal(codexExecutable(), undefined)
    for (const path of [
      managed,
      join(npm, ...vendor, 'bin', 'codex.exe'),
      join(nested, ...vendor, 'codex', 'codex.exe'),
      join(nested, ...vendor, 'bin', 'codex.exe'),
      join(home, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      join(home, 'installer', 'codex.exe'),
      native,
      custom,
    ]) {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, 'existing CLI')
      await installCodex()
      assert.equal(codexExecutable(), path)
      assert.equal(await readFile(path, 'utf8'), 'existing CLI')
    }
  },
)

test(
  'a rejected Windows download leaves no CLI and can be retried',
  { skip: process.platform !== 'win32' || process.arch !== 'x64' },
  async (t) => {
    const home = await profile(t)
    t.mock.method(globalThis, 'fetch', async () => new Response('truncated archive'))
    await assert.rejects(installCodex(), /Checksum mismatch/)
    await assert.rejects(installCodex(), /Checksum mismatch/)
    assert.equal(codexExecutable(), undefined)
    const entries = await readdir(home, { withFileTypes: true, recursive: true })
    assert.equal(
      entries.some((entry) => entry.isFile()),
      false,
    )
  },
)
