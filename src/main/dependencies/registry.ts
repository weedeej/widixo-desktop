export interface Release {
  version: string
  filename: string
  url: string
  size: number
  sha256: string
}

// Pin all three values from the official release assets together. Never
// accept a checksum returned by the same download request as the executable.
const version = '2026.12.12'
const downloads: Record<string, [string, number, string]> = {
  'win32-x64': [
    'yt-dlp.exe',
    23676803,
    '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6',
  ],
  'win32-arm64': [
    'yt-dlp_arm64.exe',
    22899179,
    '3d672ebda85418e572033f6239c9f93f1c93b0db4f85460a84e62333e3e2a229',
  ],
  'linux-x64': [
    'yt-dlp_linux',
    41443808,
    '57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a',
  ],
  'linux-arm64': [
    'yt-dlp_linux_aarch64',
    40853744,
    '13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a',
  ],
  darwin: ['yt-dlp_macos', 37929376, '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'],
}

export type Dependency = 'yt-dlp'
export function release(name: Dependency): Release {
  const platform = process.platform === 'darwin' ? 'darwin' : process.platform + '-' + process.arch
  const asset = downloads[platform]
  if (!asset)
    throw new Error(
      'Choose your own ' + name + ' executable in Settings → Local processing on this system.',
    )
  const [file, size, sha256] = asset
  return {
    version,
    filename: name + (process.platform === 'win32' ? '.exe' : ''),
    url: 'https://github.com/yt-dlp/yt-dlp/releases/download/' + version + '/' + file,
    size,
    sha256,
  }
}
