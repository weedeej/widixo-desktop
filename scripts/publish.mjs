import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { cp, readFile, readdir, writeFile, rename, stat, copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { releaseKey } from './release-key.mjs'
import { buildLauncher } from './launcher/build.mjs'

async function describe(file) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(file)) hash.update(data)
  return { size: (await stat(file)).size, sha256: hash.digest('hex') }
}
async function inventory(dir, prefix = '') {
  const files = []
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix + entry.name
    if (entry.isDirectory()) files.push(...(await inventory(dir, path + '/')))
    else if (entry.isFile()) files.push({ path, ...(await describe(join(dir, path))) })
    else throw new Error('Do not package linked files: ' + path)
  }
  return files
}
async function writeLatest(file, manifest) {
  const stage = file + '.' + randomUUID() + '.tmp'
  await writeFile(stage, manifest, { flag: 'wx' })
  await rename(stage, file)
}
export async function publish(installer, version) {
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version))
    throw new Error('Use major.minor.patch for a release.')
  const [major, minor, patch] = version.split('.').map(Number)
  const revision = major * 100000000 + minor * 10000 + patch
  const { publicKey, signManifest } = await releaseKey()
  const { cutline } = JSON.parse(await readFile('package.json', 'utf8'))
  const destination = join('release', 'Widixo-Host-' + version)
  if (existsSync(destination))
    throw new Error(
      'This version is already packaged. Increment the package version for a new release. Use npm run build to test the current version.',
    )
  const root = join(installer, 'versions', version)
  const dist = join(root, 'resources', 'app', 'dist')
  const meta = JSON.parse(
    await readFile(
      '../widixo-companion/android/app/build/outputs/apk/sideload/output-metadata.json',
      'utf8',
    ),
  )
  const info = meta.elements[0]
  if (
    info.versionName !== version ||
    meta.applicationId !== 'com.cutline.companion' ||
    info.versionCode !== cutline.androidVersionCode
  )
    throw new Error('Rebuild the matching Widixo companion first.')
  const apk = join(dist, 'companion.apk')
  await copyFile('../widixo-companion/release/Widixo-Companion-' + version + '.apk', apk)
  const files = await inventory(join(dist, 'ui'))
  const phone = signManifest({
    schema: 1,
    version,
    revision,
    bridge: cutline.bridge,
    apk: { versionCode: info.versionCode, version, ...(await describe(apk)) },
    files,
  })
  await writeLatest(join(dist, 'companion-update.json'), phone)
  await buildLauncher(installer, version, publicKey)
  const desktop = signManifest({
    schema: 1,
    version,
    files: (await inventory(root)).filter((item) => item.path !== '.cutline-release.json'),
  })
  await writeLatest(join(root, '.cutline-release.json'), desktop)
  await writeLatest(join(installer, 'cutline-update.json'), desktop)
  await rename(installer, destination)
  // The app is launched from a permanent home. Subsequent builds only
  // replace the latest pointer in the feed and never overwrite a live host.
  const home = join('release', 'Widixo-Desktop')
  if (!existsSync(home)) {
    const stage = home + '.' + randomUUID() + '.tmp'
    await cp(destination, stage, { recursive: true, errorOnExist: true, force: false })
    await rename(stage, home)
    console.log('Installed ' + join(home, 'Widixo.exe'))
  }
  await writeLatest('release/cutline-update.json', desktop)
  console.log('Published signed desktop and companion updates for ' + version)
}
