import { cp, mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'

// Upgrades may leave a previously bundled downloader in either build tree.
export async function copyAssets(from, to) {
  await cp(from, to, {
    recursive: true,
    filter: (path) => !/^yt-dlp(?:_[^.]+)?\.exe$/i.test(basename(path)),
  })
  await rm(join(to, 'yt-dlp.exe'), { force: true })
}

export async function copyDesktop(dist, to) {
  await mkdir(to, { recursive: true })
  // Only these outputs belong to desktop. Keep the web service and other
  // private development artifacts out of both portable and signed builds.
  for (const entry of ['main.cjs', 'preload.cjs', 'ui', 'web', 'web-key.der', 'production'])
    await cp(join(dist, entry), join(to, entry), { recursive: true })
  await copyAssets(join(dist, 'assets'), join(to, 'assets'))
  await rm(join(to, 'cloud'), { recursive: true, force: true })
}
