import { safeStorage, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Controller } from '../controller'
import { Store } from '../store'
import {
  AccountClient,
  accountOrigin,
  authorize,
  Conflict,
  SessionExpired,
  type Snapshot,
} from './client'
import { AccountDocuments } from './documents'

async function canRemember() {
  return (
    (await safeStorage.isAsyncEncryptionAvailable()) &&
    !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
  )
}

export class Accounts {
  private readonly saved: string
  private client?: AccountClient
  private connecting?: AbortController
  private refreshing?: Promise<void>
  private incoming?: { token: string; revision: Snapshot['revision']; remote: Snapshot }
  private welcome = false
  private failure?: Error
  private closed = false
  private active!: Controller
  private changing = false
  constructor(
    private home: string,
    private activate: (store: Store, client?: AccountClient) => Controller,
  ) {
    this.saved = join(home, 'account.dat')
  }
  private guest() {
    return new Store(join(this.home, 'projects'))
  }
  private signed(client: AccountClient, remote: Snapshot) {
    const root = join(this.home, 'accounts', client.key, 'projects')
    return new Store(root, new AccountDocuments(root, client, remote))
  }
  get controller() {
    if (this.changing || this.closed) throw new Error('The active account is changing.')
    return this.active
  }
  get status() {
    const status = this.active.store.documents?.status
    return {
      email: this.client?.account.email,
      welcome: this.welcome,
      ...status,
      error: this.failure?.message ?? status?.error,
      expired: this.failure instanceof SessionExpired || status?.expired,
    }
  }
  private publish = () => {
    if (!this.closed && !this.changing && !this.active.window.isDestroyed())
      this.active.window.webContents.send('change', { type: 'desktop_account', value: this.status })
  }
  private attach(store: Store, client?: AccountClient) {
    this.client = client
    this.active = this.activate(store, client)
    if (store.documents) store.documents.onChange = this.publish
  }
  async start() {
    if (existsSync(this.saved)) {
      try {
        if (!(await canRemember())) throw new Error()
        const { result } = await safeStorage.decryptStringAsync(readFileSync(this.saved))
        const client = await AccountClient.resume(accountOrigin(), JSON.parse(result))
        const remote = await client.read()
        this.attach(this.signed(client, remote), client)
        return
      } catch (e) {
        // Never open a private library on the strength of local metadata.
        this.failure =
          e instanceof SessionExpired
            ? e
            : new Error('Unable to reopen your account. Sign in again or continue as guest.')
      }
    }
    const guest = this.guest()
    this.welcome = guest.isNew || !!this.failure
    this.attach(guest)
  }
  private idle() {
    if (this.controller.busy) throw new Error('Wait for the current task or stop it first.')
  }
  private switchTo(store: Store, client?: AccountClient) {
    const previous = this.active
    this.changing = true
    this.incoming = undefined
    this.welcome = false
    this.failure = undefined
    if (previous.store.documents) previous.store.documents.onChange = () => {}
    previous.dispose()
    this.attach(store, client)
    const { window } = this.active
    // Keep the old renderer out of the new account until its replacement
    // document has committed. Recreate all renderer state on every sign-out.
    window.webContents.once('did-navigate', () => {
      this.changing = false
    })
    window.webContents.reload()
    if (window.isMinimized()) window.restore()
    window.focus()
    void this.active.prune().catch(console.warn)
  }
  private async signIn() {
    this.idle()
    if (this.connecting || (this.client && !this.status.expired))
      throw new Error('Sign out before changing accounts.')
    const task = (this.connecting = new AbortController())
    let client: AccountClient | undefined
    try {
      const origin = accountOrigin()
      await AccountClient.check(origin)
      const grant = await authorize(origin, (url) => shell.openExternal(url), task.signal)
      task.signal.throwIfAborted()
      client = await AccountClient.connect(origin, grant)
      const remote = await client.read()
      const secret = (await canRemember())
        ? await safeStorage.encryptStringAsync(JSON.stringify(client.credential))
        : undefined
      task.signal.throwIfAborted()
      this.idle()
      if (this.active.store.documents?.status.saving) throw new Error('Wait for syncing to finish.')
      const store = this.signed(client, remote)
      if (secret) {
        const temp = this.saved + '.tmp'
        writeFileSync(temp, secret, { mode: 0o600, flush: true })
        renameSync(temp, this.saved)
      } else rmSync(this.saved, { force: true })
      this.switchTo(store, client)
    } catch (error) {
      if (client && client !== this.client) void client.logout().catch(() => {})
      if (!task.signal.aborted) throw error
    } finally {
      this.connecting = undefined
    }
  }
  private async signOut() {
    this.idle()
    if (this.connecting) throw new Error('Cancel sign-in first.')
    const previous = this.client
    if (!previous) return
    if (this.active.store.documents?.status.saving) throw new Error('Wait for syncing to finish.')
    const guest = this.guest()
    rmSync(this.saved, { force: true })
    this.switchTo(guest)
    // Browser consent created a separate session. Revoking this token does
    // not sign out the browser. A failed network call leaves no local token.
    await previous.logout().catch(() => {})
  }
  private async pull(recover: boolean) {
    this.idle()
    const controller = this.active
    const docs = controller.store.documents
    const client = this.client
    if (!docs || !client || this.connecting) return
    if (recover && !docs.status.conflict) throw new Error('The workspace changed. Sync again.')
    try {
      await docs.flush().catch((e) => {
        if (!(e instanceof Conflict)) throw e
      })
      const revision = docs.revision
      const remote = await client.read()
      if (this.closed || this.active !== controller) return
      this.idle()
      if (docs.revision !== revision || docs.status.saving)
        throw new Error('New edits arrived. Sync again.')
      const changed = docs.receive(remote)
      if (changed) controller.store.reload()
      if (docs.status.conflict && recover) {
        docs.recover(remote)
        controller.store.reload()
      }
      await docs.flush()
      this.failure = undefined
    } catch (e) {
      if (this.closed || this.active !== controller) return
      this.failure = e instanceof Error ? e : new Error('Unable to sync this workspace.')
      throw this.failure
    } finally {
      this.publish()
    }
  }
  private sync(recover = false) {
    if (!this.refreshing)
      this.refreshing = this.pull(recover).finally(() => {
        this.refreshing = undefined
      })
    return this.refreshing
  }
  private clean() {
    return (
      !this.changing &&
      !this.closed &&
      !this.active.busy &&
      !this.connecting &&
      !this.refreshing &&
      !this.status.expired &&
      !this.status.pending
    )
  }
  // Ask the editor to confirm it is still idle after the network round trip.
  // A user may have opened a dialog or started typing in the meantime.
  private async check() {
    const client = this.client
    const docs = this.active.store.documents
    if (!client || !docs || !this.clean()) return
    const revision = docs.revision
    try {
      const remote = await client.changed(revision)
      if (!this.clean() || client !== this.client || revision !== docs.revision) return
      if (!remote) {
        this.failure = undefined
        this.publish()
        return
      }
      const token = randomUUID()
      this.incoming = { token, revision, remote }
      return token
    } catch (e) {
      if (client === this.client && e instanceof SessionExpired) {
        this.failure = e
        this.publish()
      }
    }
  }
  private apply(args: Record<string, unknown>) {
    const candidate = this.incoming
    if (!candidate || args.token !== candidate.token) return
    this.incoming = undefined
    const store = this.active.store
    const docs = store.documents
    if (!docs || !this.clean() || args.idle !== true || docs.revision !== candidate.revision) return
    try {
      if (docs.receive(candidate.remote)) store.reload()
      this.failure = undefined
    } catch (e) {
      this.failure = e instanceof Error ? e : new Error('Unable to sync this workspace.')
    }
    this.publish()
  }
  command(tool: string, args: Record<string, unknown>) {
    if (this.closed || this.changing) throw new Error('The active account is changing.')
    switch (tool) {
      case 'desktop_account':
        return this.status
      case 'desktop_check':
        return this.check()
      case 'desktop_apply':
        return this.apply(args)
      case 'desktop_guest':
        if (!this.client && !this.connecting) {
          rmSync(this.saved, { force: true })
          this.welcome = false
          this.failure = undefined
          this.publish()
        }
        return
      case 'desktop_signin':
        return this.signIn()
      case 'desktop_cancel_signin':
        return this.connecting?.abort()
      case 'desktop_logout':
        return this.signOut()
      case 'desktop_sync':
        return this.sync()
      case 'desktop_recover':
        return this.sync(true)
      default:
        return this.controller.command(tool, args)
    }
  }
  close() {
    this.closed = true
    this.connecting?.abort()
    this.active?.dispose()
  }
}
