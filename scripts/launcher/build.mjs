import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import { Data } from 'resedit'
import { companyName, legalCopyright } from '../windows/publisher.mjs'

/** Compile the stable entry point with Windows' built-in .NET Framework tools. */
export async function buildLauncher(output, version, publicKey) {
  if (process.platform !== 'win32') throw new Error('Build the launcher on Windows.')
  if (!/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(version))
    throw new Error('Expected a numeric release version.')
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'rsa')
    throw new Error('Expected an RSA release public key.')

  const { n, e } = publicKey.export({ format: 'jwk' })
  const base64 = (jwk) => Buffer.from(jwk, 'base64url').toString('base64')
  const scratch = await mkdtemp(join(tmpdir(), 'cutline-launcher-'))
  try {
    const svg = await readFile(
      new URL('../../node_modules/@widixo/core/assets/icon.svg', import.meta.url),
    )
    const icon = new Data.IconFile()
    for (const size of [16, 32, 48, 64, 128, 256]) {
      const png = new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng()
      icon.icons.push({ data: Data.RawIconItem.from(png, size, size, 32) })
    }
    await writeFile(join(scratch, 'Widixo.ico'), Buffer.from(icon.generate()))
    await writeFile(
      join(scratch, 'Release.cs'),
      `using System.Reflection;
[assembly: AssemblyTitle("Widixo")]
[assembly: AssemblyProduct("Widixo")]
[assembly: AssemblyCompany("${companyName}")]
[assembly: AssemblyCopyright("${legalCopyright}")]
[assembly: AssemblyVersion("${version}.0")]
[assembly: AssemblyFileVersion("${version}.0")]
static class Release {
    internal const string Initial = "${version}";
    internal const string Modulus = "${base64(n)}";
    internal const string Exponent = "${base64(e)}";
}
`,
    )
    const compiler = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
    execFileSync(
      compiler,
      [
        '/nologo',
        '/codepage:65001',
        '/target:winexe',
        '/optimize+',
        '/win32icon:Widixo.ico',
        '/out:Widixo.exe',
        '/reference:System.Web.Extensions.dll',
        '/reference:System.Windows.Forms.dll',
        'Release.cs',
        fileURLToPath(new URL('Widixo.cs', import.meta.url)),
      ],
      { cwd: scratch, windowsHide: true, stdio: 'inherit' },
    )
    const launcher = resolve(output, 'Widixo.exe')
    await mkdir(output, { recursive: true })
    await copyFile(join(scratch, 'Widixo.exe'), launcher)
    return launcher
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}
