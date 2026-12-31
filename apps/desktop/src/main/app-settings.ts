import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { accountFile, type DesktopScope } from './server-policy'
import { desktopAppSettings, type DesktopAppSettings } from '@mikka/protocol/bridge'

export class AppSettings {
  private value: DesktopAppSettings = { startAtLogin: false, menuBarIcon: true, preventSleep: false }
  private selected: string | null = null
  private active = false
  private blocker: number | null = null

  constructor(private readonly file: string, private readonly native: {
    loginSupported: boolean
    getLogin(): boolean
    setLogin(enabled: boolean): void
    tray(visible: boolean): void
    block(): number
    unblock(id: number): void
  }) {}

  select(scope: DesktopScope | null) {
    this.selected = scope ? accountFile(this.file, scope) : null
    this.value = { startAtLogin: false, menuBarIcon: true, preventSleep: false }
    if (this.selected && existsSync(this.selected)) {
      try { this.value = desktopAppSettings.parse(JSON.parse(readFileSync(this.selected, 'utf8'))) }
      catch (error) { console.warn('Desktop preferences unavailable', error instanceof Error ? error.name : 'invalid') }
    }
    if (this.native.loginSupported && this.native.getLogin() !== this.value.startAtLogin) this.native.setLogin(this.value.startAtLogin)
    this.apply()
  }

  read() {
    return { ...this.value, startAtLogin: !!this.selected && this.native.loginSupported && this.native.getLogin(), loginSupported: this.native.loginSupported }
  }

  write(raw: unknown) {
    if (!this.selected) throw new Error('desktop_session_expired')
    const patch = desktopAppSettings.partial().strict().parse(raw)
    if (patch.startAtLogin !== undefined && !this.native.loginSupported) throw new Error('unsupportedPlatform')
    const next = { ...this.value, ...patch }
    writeFileSync(this.selected + '.tmp', JSON.stringify(next), { mode: 0o600 })
    renameSync(this.selected + '.tmp', this.selected)
    if (patch.startAtLogin !== undefined) this.native.setLogin(patch.startAtLogin)
    this.value = next
    this.apply()
    return this.read()
  }

  setActive(active: boolean) {
    this.active = active
    this.syncSleep()
  }

  apply() {
    this.native.tray(this.value.menuBarIcon)
    this.syncSleep()
  }

  private syncSleep() {
    if (this.active && this.value.preventSleep) {
      this.blocker ??= this.native.block()
    } else if (this.blocker !== null) {
      this.native.unblock(this.blocker)
      this.blocker = null
    }
  }
}
