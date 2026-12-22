import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { Resvg } from '@resvg/resvg-js'
import { Data } from 'resedit'
import { describeFile, releaseKey } from '../release-key.mjs'
import { companyName, legalCopyright } from './publisher.mjs'

// The compiler is a build tool only. The digest is from the upstream release.
const compilerUrl =
  'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis%402.0.4/nsis-bundle-3.13.tar.gz'
const compilerSha256 = 'c18e9ad9684cf4c5bbd7b768cbf1b056d40771d7bd9ae1b513346452decf89d2'

async function prepareCompiler(stage) {
  const response = await fetch(compilerUrl)
  if (!response.ok) throw new Error('NSIS compiler download failed: ' + response.status)
  const archive = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(archive).digest('hex') !== compilerSha256)
    throw new Error('NSIS compiler download did not match its pinned checksum.')
  await writeFile(join(stage, 'compiler.tar.gz'), archive)
  execFileSync(
    join(process.env.SystemRoot, 'System32/tar.exe'),
    ['-xzf', 'compiler.tar.gz', 'nsis-bundle/windows'],
    {
      cwd: stage,
      windowsHide: true,
    },
  )
  return resolve(stage, 'nsis-bundle/windows')
}

async function prepareRemoval(stage, version, productName) {
  const root = join(stage, productName)
  const pkg = JSON.parse(await readFile(join(root, 'resources/app/package.json'), 'utf8'))
  if (pkg.version !== version || pkg.name !== '@widixo/desktop' || pkg.productName !== productName)
    throw new Error('Unexpected standalone build metadata.')

  // Remotion requires its private compositor binaries even when the user has FFmpeg.
  const compositor = 'resources/app/node_modules/@remotion/compositor-win32-x64-msvc'
  const internalTools = new Set([join(compositor, 'ffmpeg.exe'), join(compositor, 'ffprobe.exe')])

  // Delete only the files we shipped. A recursive uninstall could remove user files.
  const files = []
  const directories = new Set()
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = relative(root, join(entry.parentPath, entry.name))
    if (
      (!entry.isFile() && !entry.isDirectory()) ||
      /[!$`"]/.test(file) ||
      /^yt-dlp.*\.exe$|^\.env(?:\.|$)|\.(?:pem|jks|pfx|key|apk)$/i.test(entry.name) ||
      (/^(?:ffmpeg|ffprobe)\.exe$/i.test(entry.name) && !internalTools.has(file))
    )
      throw new Error('Unexpected file in desktop payload: ' + file)
    if (entry.isDirectory()) directories.add(file)
    else {
      files.push(file)
      // Chromium can create this empty directory on the first render.
      if (entry.name === 'chrome-headless-shell.exe') directories.add(join(dirname(file), 'locales'))
    }
  }
  if (!files.includes(productName + '.exe')) throw new Error('Missing launcher for ' + productName)
  const removal = [
    ...files.map((file) => 'Delete "$INSTDIR\\' + file + '"'),
    ...Array.from(directories)
      .sort()
      .reverse()
      .map((dir) => 'RMDir "$INSTDIR\\' + dir + '"'),
  ]
  await writeFile(join(stage, 'remove.nsh'), removal.join('\n'))
}

// The badge needs a stable filename. The updater verifies the versioned assets
// using the signed comment in the release body, so checks don't count as downloads.
export async function prepareGitHubRelease(stage, version, downloads) {
  const { signManifest } = await releaseKey()
  const files = []
  for (const name of downloads) files.push({ name, ...(await describeFile(join(stage, name))) })
  const signed = signManifest({ schema: 1, version, files })
  const notes = `Widixo-GitHub-Update-${version}.md`
  const alias = 'Widixo-Standard-Setup.exe'
  await copyFile(join(stage, `Widixo-Standard-Setup-${version}.exe`), join(stage, alias))
  await writeFile(join(stage, notes), `<!-- widixo-update:${signed} -->\n`)
  return [alias, notes]
}

export async function buildDownloads(stage, version, editions) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a numeric Widixo release.')
  const run = { cwd: stage, windowsHide: true, stdio: 'inherit' }
  const compiler = await prepareCompiler(stage)
  await copyFile(new URL('./setup.nsi', import.meta.url), join(stage, 'setup.nsi'))
  const svg = await readFile('node_modules/@widixo/core/assets/icon.svg')
  const icon = new Data.IconFile()
  for (const size of [16, 32, 48, 64, 128, 256]) {
    const png = new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng()
    icon.icons.push({ data: Data.RawIconItem.from(png, size, size, 32) })
  }
  await writeFile(join(stage, 'widixo.ico'), Buffer.from(icon.generate()))

  const downloads = []
  for (const { edition, productName } of editions) {
    const setup = `Widixo-${edition}-Setup-${version}.exe`
    const portable = `Widixo-${edition}-Portable-${version}.zip`
    await prepareRemoval(stage, version, productName)
    const flags = [
      '/V2',
      '/DVERSION=' + version,
      '/DPRODUCT=' + productName,
      '/DSETUP=' + setup,
      '/DCOMPANY=' + companyName,
      '/DCOPYRIGHT=' + legalCopyright,
    ]
    execFileSync(join(compiler, 'makensis.exe'), [...flags, 'setup.nsi'], {
      ...run,
      env: { ...process.env, NSISDIR: compiler },
    })
    execFileSync('7z.exe', ['a', '-tzip', '-bso0', '-bsp0', portable, productName], run)
    execFileSync('7z.exe', ['t', '-bso0', '-bsp0', portable], run)
    downloads.push(setup, portable)
  }
  const extra = await prepareGitHubRelease(stage, version, downloads)
  for (const name of [...downloads, ...extra]) {
    const target = join(dirname(stage), name)
    await rename(join(stage, name), target)
    console.log('Built ' + target)
  }
}
