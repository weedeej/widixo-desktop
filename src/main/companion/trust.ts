import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import { z } from 'zod'

const profile = z.object({
  identity: z.object({ cert: z.string(), key: z.string() }).optional(),
  startup: z.object({ ip: z.ipv4(), label: z.string(), web: z.boolean().optional() }).optional(),
  devices: z.array(
    z.object({
      id: z.uuid(),
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      name: z.string().min(1).max(100),
    }),
  ),
})
type Profile = z.infer<typeof profile>
type Secrets = Pick<
  Electron.SafeStorage,
  'encryptStringAsync' | 'decryptStringAsync' | 'isAsyncEncryptionAvailable'
>

function digest(token: string) {
  return createHash('sha256').update(token, 'ascii').digest('hex')
}

// Separate from the project library, media and snapshots. The host never
// persists a phone's bearer token. The certificate and device hashes share
// one OS-encrypted file so they cannot be restored out of step.
export class Trust {
  private profile: Profile = { devices: [] }
  readonly ready: Promise<void>
  available = false
  warning?: string
  private saving = Promise.resolve()
  constructor(
    private file = app && join(app.getPath('userData'), 'companion.dat'),
    private secrets: Secrets = safeStorage,
  ) {
    this.ready = this.open().catch(() => {
      this.warning = 'Saved devices are unavailable. You can still pair for this session.'
    })
  }
  private async open() {
    if (
      !this.file ||
      !(await this.secrets?.isAsyncEncryptionAvailable()) ||
      (process.platform === 'linux' && safeStorage?.getSelectedStorageBackend() === 'basic_text')
    )
      return
    if (existsSync(this.file)) {
      const { result } = await this.secrets.decryptStringAsync(readFileSync(this.file))
      this.profile = profile.parse(JSON.parse(result))
    }
    this.available = true
  }
  get identity() {
    return this.profile.identity
  }
  get startup() {
    return this.profile.startup
  }
  get devices() {
    return this.profile.devices.map(({ id, name }) => ({ id, name }))
  }
  find(token: string) {
    const hash = digest(token)
    return this.profile.devices.find((phone) => phone.digest === hash)
  }
  private change(edit: (prev: Profile) => Profile, valid: () => boolean = () => true) {
    const save = this.saving.then(async () => {
      if (!this.available)
        throw new Error('Secure storage is unavailable. Pair for this session instead.')
      const next = edit(this.profile)
      const bytes = await this.secrets.encryptStringAsync(JSON.stringify(next))
      if (!valid()) throw new Error('The connection changed. Please try again.')
      const temp = this.file + '.tmp'
      writeFileSync(temp, bytes, { mode: 0o600, flush: true })
      renameSync(temp, this.file)
      this.profile = next
    })
    this.saving = save.catch(() => {})
    return save
  }
  remember(
    token: string,
    name: string,
    identity: NonNullable<Profile['identity']>,
    valid: () => boolean,
  ) {
    const phone = { id: randomUUID(), digest: digest(token), name }
    return this.change(
      (prev) => ({
        ...prev,
        identity,
        devices: [...prev.devices.filter((d) => d.digest !== phone.digest), phone],
      }),
      valid,
    )
  }
  forget(id: string) {
    return this.change((prev) => ({ ...prev, devices: prev.devices.filter((d) => d.id !== id) }))
  }
  setStartup(startup: Profile['startup'], valid?: () => boolean) {
    return this.change((prev) => ({ ...prev, startup }), valid)
  }
}
