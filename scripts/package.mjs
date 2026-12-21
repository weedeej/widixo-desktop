import { cp, mkdir, mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import electron from 'electron'
import { Resvg } from '@resvg/resvg-js'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'
import { ensureBrowser } from '@remotion/renderer'
import { copyDesktop } from './desktop-assets.mjs'
import { companyName, legalCopyright } from './windows/publisher.mjs'

// The app bundles include their JS dependencies. Media tools are provisioned on-device.
if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('The Windows packages target x64. Use npm start on this platform.')
const { name, version, productName, main, dependencies } = JSON.parse(
  await readFile('package.json', 'utf8'),
)
const host = process.argv.includes('--host')
const downloads = process.argv.includes('--downloads')
if (host && downloads) throw new Error('Package the standalone downloads separately from the host.')
// Prior desktop launchers verify this precise path inside the signed version.
const signedHostName = 'Cutline.exe' // legacy-identity
const standard = { edition: 'Standard', productName, dist: 'dist' }
await mkdir('release', { recursive: true })
// Never propagate stale files from a developer's existing release/Widixo installation.
const installer = host || downloads ? await mkdtemp(join('release', '.publish-')) : ''
try {
  if (downloads) {
    const { buildDownloads } = await import('./windows/downloads.mjs')
    const editions = [
      standard,
      { edition: 'Local', productName: productName + ' Local', dist: 'dist-local' },
    ]
    for (const app of editions) await packageDesktop(join(installer, app.productName), app)
    await buildDownloads(installer, version, editions)
  } else {
    const output = host ? join(installer, 'versions', version) : join('release', productName)
    await packageDesktop(output, standard)
    if (host) {
      const { publish } = await import('./publish.mjs')
      await publish(installer, version)
    } else console.log('Built ' + join(output, productName + '.exe'))
  }
} finally {
  if (installer) await rm(installer, { recursive: true, force: true, maxRetries: 3 })
}

async function packageDesktop(output, { productName, dist }) {
  const executable = host ? signedHostName : productName + '.exe'
  const app = join(output, 'resources', 'app')
  await mkdir(output, { recursive: true })
  await cp(dirname(electron), output, { recursive: true, filter: (path) => path !== electron })
  await rm(join(output, 'resources', 'default_app.asar'), { force: true })
  const exe = NtExecutable.from(await readFile(electron), { ignoreCert: true })
  const resources = NtExecutableResource.from(exe)
  const svg = await readFile('node_modules/@widixo/core/assets/icon.svg')
  const icons = [16, 32, 48, 64, 128, 256].map((size) => {
    const png = new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng()
    return Data.RawIconItem.from(png, size, size, 32)
  })
  for (const group of Resource.IconGroupEntry.fromEntries(resources.entries)) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons)
  }
  for (const info of Resource.VersionInfo.fromEntries(resources.entries)) {
    info.setStringValues(
      { lang: 1033, codepage: 1200 },
      {
        CompanyName: companyName,
        LegalCopyright: legalCopyright,
        FileDescription: productName,
        ProductName: productName,
        OriginalFilename: executable,
      },
    )
    info.setProductVersion(version)
    info.outputToResourceEntries(resources.entries)
  }
  resources.outputResource(exe)
  await writeFile(join(output, executable), Buffer.from(exe.generate()))
  await copyDesktop(dist, join(app, 'dist'))
  // Drop obsolete, content-hashed UI bundles on repeat builds.
  const assets = join(app, 'dist', 'ui', 'assets')
  const current = new Set(await readdir(join(dist, 'ui/assets')))
  for (const file of await readdir(assets)) {
    if (!current.has(file) && /^[\w-]+\.(js|css)$/.test(file)) await rm(join(assets, file))
  }
  if (!existsSync(join(dist, 'assets/tiny.pt')))
    await rm(join(app, 'dist/assets/tiny.pt'), { force: true })
  await writeFile(join(app, 'package.json'), JSON.stringify({ name, productName, version, main }))
  // Remotion resolves the pinned headless browser relative to the worker's
  // package root. Ship only that revision and its matching native compositor.
  const browser = await ensureBrowser()
  if (browser.type !== 'local-puppeteer-browser') throw new Error('Remotion browser is missing.')
  const chrome = join('node_modules', '.remotion', 'chrome-headless-shell')
  const revision = dirname(dirname(dirname(browser.path)))
  if (dirname(revision) !== resolve(chrome)) throw new Error('Unexpected Remotion browser location')
  await cp(revision, join(app, chrome, basename(revision)), { recursive: true })
  const compositor = join('node_modules', '@remotion', 'compositor-win32-x64-msvc')
  await cp(compositor, join(app, compositor), { recursive: true })
  const notices = [
    '@widixo/core\n' + (await readFile('node_modules/@widixo/core/LICENSE', 'utf8')),
    'Remotion Chrome Headless Shell ' +
      basename(revision) +
      '\n' +
      (await readFile(join(dirname(browser.path), 'LICENSE.headless_shell'), 'utf8')),
    '@remotion/streaming, @remotion/licensing and @remotion/compositor-win32-x64-msvc use the Remotion license below.',
  ]
  for (const dep of [...Object.keys(dependencies), 'scheduler', 'source-map', 'ws', 'execa']) {
    if (dep.startsWith('@widixo/')) continue
    const file = ['driver.js', 'execa'].includes(dep)
      ? 'license'
      : dep.includes('remotion') || dep === 'jose'
        ? 'LICENSE.md'
        : 'LICENSE'
    const license = await readFile(join('node_modules', dep, file), 'utf8')
    notices.push(dep + '\n' + license)
  }
  await writeFile(join(output, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n\n'))
}
