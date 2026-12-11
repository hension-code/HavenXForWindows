import { randomBytes, randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import type { Duplex } from 'stream'
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { SESSION_MANAGER_COMMANDS } from '@shared/themes'
import type {
  ActiveForwardInfo,
  ConnectionProfile,
  HostKeyPrompt,
  PasswordPrompt,
  TerminalSessionInfo,
  TerminalTransportType
} from '@shared/types'
import type { HavenStore } from '../storage/store'
import { parseEtBootstrapOutput } from '../terminal/etProtocol'
import { EtTransport } from '../terminal/etSession'
import { parseMoshBootstrapOutput } from '../terminal/moshProtocol'
import { MoshTransport } from '../terminal/moshSession'
import { computeSha256Fingerprint, extractKeyTypeFromBlob } from './keyService'
import { PortForwardManager } from './portForward'

interface PendingHostKeyResolver {
  resolve: (accepted: boolean) => void
}

interface PendingPasswordResolver {
  resolve: (password: string | null) => void
}

interface ManagedTerminalSession {
  info: TerminalSessionInfo
  client?: Client
  jumpClients: Client[]
  stream?: ClientChannel
  mosh?: MoshTransport
  et?: EtTransport
  cols: number
  rows: number
  manualClosed: boolean
  reconnectTimer?: NodeJS.Timeout
  reconnectCountdownTimer?: NodeJS.Timeout
}

export interface ConnectedSshBundle {
  client: Client
  jumpClients: Client[]
  dispose: () => void
}

const RECONNECT_BACKOFF_SEC = [1, 2, 4, 8, 16]

function randomAlphaNum(len: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) {
    out += chars[bytes[i] % chars.length]
  }
  return out
}

export class SshManager extends EventEmitter {
  private readonly store: HavenStore
  readonly portForwards = new PortForwardManager()
  private readonly sessions = new Map<string, ManagedTerminalSession>()
  private readonly pendingHostKeys = new Map<string, PendingHostKeyResolver>()
  private readonly pendingPasswords = new Map<string, PendingPasswordResolver>()

  constructor(store: HavenStore) {
    super()
    this.store = store
  }

  resolveHostKey(requestId: string, accepted: boolean): void {
    const pending = this.pendingHostKeys.get(requestId)
    if (pending) {
      this.pendingHostKeys.delete(requestId)
      pending.resolve(accepted)
    }
  }

  resolvePassword(requestId: string, password: string | null): void {
    const pending = this.pendingPasswords.get(requestId)
    if (pending) {
      this.pendingPasswords.delete(requestId)
      pending.resolve(password)
    }
  }

  private requestPasswordFromUser(
    profile: ConnectionProfile,
    reason?: string
  ): Promise<string | null> {
    const requestId = randomUUID()
    return new Promise((resolve) => {
      this.pendingPasswords.set(requestId, { resolve })
      const prompt: PasswordPrompt = {
        requestId,
        profileId: profile.id,
        label: profile.label,
        host: profile.host,
        username: profile.username,
        reason
      }
      this.emit('password-prompt', prompt)
    })
  }

  private verifyHostKeyTofu(hostname: string, port: number, rawKey: Buffer): Promise<boolean> {
    const fingerprint = computeSha256Fingerprint(rawKey)
    const keyType = extractKeyTypeFromBlob(rawKey)
    const publicKeyBase64 = rawKey.toString('base64')
    const existing = this.store.findKnownHost(hostname, port)

    if (existing && existing.fingerprint === fingerprint) {
      return Promise.resolve(true)
    }

    const requestId = randomUUID()
    return new Promise((resolve) => {
      this.pendingHostKeys.set(requestId, {
        resolve: (accepted) => {
          if (accepted) {
            this.store.upsertKnownHost({
              hostname,
              port,
              keyType,
              publicKeyBase64,
              fingerprint,
              firstSeen: Date.now()
            })
            this.emit('store-updated')
          }
          resolve(accepted)
        }
      })
      const prompt: HostKeyPrompt = {
        requestId,
        hostname,
        port,
        keyType,
        fingerprint,
        isChanged: Boolean(existing),
        previousFingerprint: existing?.fingerprint
      }
      this.emit('host-key-prompt', prompt)
    })
  }

  async connectClient(
    profile: ConnectionProfile,
    visitedIds = new Set<string>()
  ): Promise<ConnectedSshBundle> {
    if (visitedIds.has(profile.id)) {
      throw new Error(`Circular ProxyJump detected involving "${profile.label}"`)
    }
    visitedIds.add(profile.id)

    let jumpStream: Duplex | undefined
    const jumpClients: Client[] = []

    if (profile.jumpProfileId) {
      const jumpProfile = this.store.getProfile(profile.jumpProfileId)
      if (!jumpProfile) {
        throw new Error('Configured jump host profile no longer exists')
      }
      const jumpBundle = await this.connectClient(jumpProfile, visitedIds)
      jumpClients.push(...jumpBundle.jumpClients, jumpBundle.client)

      jumpStream = await new Promise<Duplex>((resolve, reject) => {
        jumpBundle.client.forwardOut(
          '127.0.0.1',
          0,
          profile.host,
          profile.port || 22,
          (err, stream) => {
            if (err) {
              jumpBundle.dispose()
              reject(err)
              return
            }
            resolve(stream)
          }
        )
      })
    }

    let password = profile.sshPassword ?? undefined
    let privateKey: Buffer | undefined

    if (profile.authType === 'KEY' && profile.keyId) {
      const keyRec = this.store.getKeyWithPrivate(profile.keyId)
      if (!keyRec || !keyRec.privateKeyBase64) {
        for (const jc of jumpClients) jc.end()
        throw new Error('Selected SSH key not found')
      }
      privateKey = Buffer.from(keyRec.privateKeyBase64, 'base64')
    } else if (!password) {
      const entered = await this.requestPasswordFromUser(profile)
      if (entered === null) {
        for (const jc of jumpClients) jc.end()
        throw new Error('Authentication cancelled by user')
      }
      password = entered
    }

    const client = new Client()
    const connectConfig: ConnectConfig = {
      host: profile.host,
      port: profile.port || 22,
      username: profile.username,
      readyTimeout: 20_000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 4,
      tryKeyboard: true,
      sock: jumpStream,
      hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
        this.verifyHostKeyTofu(profile.host, profile.port || 22, key)
          .then((ok) => verify(ok))
          .catch(() => verify(false))
      }
    }

    if (privateKey) connectConfig.privateKey = privateKey
    if (password !== undefined) connectConfig.password = password

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const done = (err?: Error): void => {
        if (settled) return
        settled = true
        if (err) {
          client.end()
          for (const jc of jumpClients) jc.end()
          reject(err)
        } else {
          resolve()
        }
      }

      client.once('ready', () => {
        client.setNoDelay(true)
        done()
      })
      client.once('error', (err) => done(err))
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        if (prompts.length === 0) {
          finish([])
          return
        }
        if (password !== undefined) {
          finish(prompts.map(() => password!))
        } else {
          this.requestPasswordFromUser(profile, prompts[0]?.prompt)
            .then((ans) => finish(prompts.map(() => ans ?? '')))
            .catch(() => finish([]))
        }
      })

      client.connect(connectConfig)
      client.setNoDelay(true)
    })

    this.store.touchProfileLastConnected(profile.id)

    return {
      client,
      jumpClients,
      dispose: () => {
        try {
          client.end()
        } catch {
          // ignore
        }
        for (const jc of [...jumpClients].reverse()) {
          try {
            jc.end()
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private execCommand(
    client: Client,
    command: string
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      client.exec(command, (err, stream) => {
        if (err) {
          reject(err)
          return
        }
        let stdout = ''
        let stderr = ''
        stream.on('data', (d: Buffer) => {
          stdout += d.toString('utf-8')
        })
        stream.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf-8')
        })
        stream.on('close', (code: number) => {
          resolve({ code: code ?? 0, stdout, stderr })
        })
      })
    })
  }

  getTerminalSessions(): TerminalSessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.info }))
  }

  private emitSessionState(info: TerminalSessionInfo): void {
    this.emit('terminal-state', { ...info })
  }

  private resolveTransportType(profile: ConnectionProfile): TerminalTransportType {
    if (profile.useMosh) return 'MOSH'
    if (profile.useEternalTerminal) return 'ET'
    return 'SSH'
  }

  private clearReconnectTimers(managed: ManagedTerminalSession): void {
    if (managed.reconnectTimer) {
      clearTimeout(managed.reconnectTimer)
      managed.reconnectTimer = undefined
    }
    if (managed.reconnectCountdownTimer) {
      clearInterval(managed.reconnectCountdownTimer)
      managed.reconnectCountdownTimer = undefined
    }
    managed.info.reconnectCountdownSec = undefined
  }

  private disposeSessionTransportOnly(managed: ManagedTerminalSession): void {
    if (managed.client) {
      this.portForwards.stopSessionForwards(managed.info.sessionId, managed.client)
    }
    try {
      managed.mosh?.close()
    } catch {
      // ignore
    }
    managed.mosh = undefined
    try {
      managed.et?.close()
    } catch {
      // ignore
    }
    managed.et = undefined
    try {
      managed.stream?.close()
    } catch {
      // ignore
    }
    managed.stream = undefined
    try {
      managed.client?.end()
    } catch {
      // ignore
    }
    managed.client = undefined
    for (const jc of [...managed.jumpClients].reverse()) {
      try {
        jc.end()
      } catch {
        // ignore
      }
    }
    managed.jumpClients = []
  }

  async openTerminalSession(
    profileId: string,
    cols = 100,
    rows = 30
  ): Promise<TerminalSessionInfo> {
    const profile = this.store.getProfile(profileId)
    if (!profile) {
      throw new Error('Connection profile not found')
    }

    const sessionId = randomUUID()
    const transport = this.resolveTransportType(profile)
    const info: TerminalSessionInfo = {
      sessionId,
      profileId: profile.id,
      label: profile.label,
      host: profile.host,
      port: transport === 'ET' ? profile.etPort || 2022 : profile.port || 22,
      username: profile.username,
      transport,
      status: 'connecting',
      activeForwards: []
    }

    const managed: ManagedTerminalSession = {
      info,
      jumpClients: [],
      cols,
      rows,
      manualClosed: false
    }
    this.sessions.set(sessionId, managed)
    this.emitSessionState(info)

    await this.establishManagedSession(managed, profile, 0)
    return { ...managed.info }
  }

  private async establishManagedSession(
    managed: ManagedTerminalSession,
    profile: ConnectionProfile,
    attempt: number
  ): Promise<void> {
    const sessionId = managed.info.sessionId
    this.clearReconnectTimers(managed)
    this.disposeSessionTransportOnly(managed)

    managed.info.status = attempt > 0 ? 'reconnecting' : 'connecting'
    managed.info.errorMessage = undefined
    managed.info.reconnectAttempt = attempt > 0 ? attempt : undefined
    this.emitSessionState(managed.info)

    try {
      const bundle = await this.connectClient(profile)
      if (managed.manualClosed || !this.sessions.has(sessionId)) {
        bundle.dispose()
        return
      }
      managed.client = bundle.client
      managed.jumpClients = bundle.jumpClients

      const rules = this.store.getPortForwards(profile.id)
      const activeForwards: ActiveForwardInfo[] =
        rules.length > 0
          ? await this.portForwards.applyRules(sessionId, bundle.client, rules)
          : []
      managed.info.activeForwards = activeForwards

      const globalSettings = this.store.getSettings()
      const sm = profile.sessionManager ?? globalSettings.sessionManager
      const safeName = profile.label.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'haven'
      const initialCmd =
        sm && sm !== 'NONE' && SESSION_MANAGER_COMMANDS[sm]
          ? `${SESSION_MANAGER_COMMANDS[sm](safeName)}\n`
          : null

      if (managed.info.transport === 'MOSH') {
        const res = await this.execCommand(
          bundle.client,
          'mosh-server new -s -c 256 -l LANG=en_US.UTF-8'
        )
        const { port: moshPort, key: moshKey } = parseMoshBootstrapOutput(
          `${res.stdout}\n${res.stderr}`
        )
        const mosh = new MoshTransport({
          serverHost: profile.host,
          serverPort: moshPort,
          key: moshKey,
          onOutput: (chunk) => {
            this.emit('terminal-data', { sessionId, data: chunk.toString('utf-8') })
          },
          onDisconnect: (clean, errMsg) => {
            this.handleTransportDrop(managed, profile, clean ? undefined : errMsg)
          }
        })
        managed.mosh = mosh
        mosh.start()
        mosh.resize(managed.cols, managed.rows)
        managed.info.status = 'connected'
        managed.info.reconnectAttempt = undefined
        this.store.addConnectionLog({
          profileId: profile.id,
          label: profile.label,
          host: `${profile.host}:${moshPort}`,
          protocol: 'MOSH',
          status: 'connected'
        })
        this.emit('store-updated')
        this.emitSessionState(managed.info)
        if (initialCmd) {
          setTimeout(() => mosh.sendInput(Buffer.from(initialCmd, 'utf-8')), 300)
        }
        return
      }

      if (managed.info.transport === 'ET') {
        const proposedId = `XXX${randomAlphaNum(13)}`
        const proposedKey = randomAlphaNum(32)
        const res = await this.execCommand(
          bundle.client,
          `echo '${proposedId}/${proposedKey}_xterm-256color' | etterminal`
        )
        const { clientId, passkey } = parseEtBootstrapOutput(`${res.stdout}\n${res.stderr}`)
        const etPort = profile.etPort || 2022
        const et = new EtTransport({
          serverHost: profile.host,
          serverPort: etPort,
          clientId,
          passkey,
          onOutput: (chunk) => {
            this.emit('terminal-data', { sessionId, data: chunk.toString('utf-8') })
          },
          onDisconnect: (clean, errMsg) => {
            this.handleTransportDrop(managed, profile, clean ? undefined : errMsg)
          }
        })
        managed.et = et
        await et.start()
        et.resize(managed.cols, managed.rows)
        managed.info.status = 'connected'
        managed.info.reconnectAttempt = undefined
        this.store.addConnectionLog({
          profileId: profile.id,
          label: profile.label,
          host: `${profile.host}:${etPort}`,
          protocol: 'ET',
          status: 'connected'
        })
        this.emit('store-updated')
        this.emitSessionState(managed.info)
        if (initialCmd) {
          et.sendInput(Buffer.from(initialCmd, 'utf-8'))
        }
        return
      }

      // Standard SSH shell
      const stream = await new Promise<ClientChannel>((resolve, reject) => {
        bundle.client.shell(
          { term: 'xterm-256color', cols: managed.cols, rows: managed.rows },
          (err, ch) => {
            if (err) reject(err)
            else resolve(ch)
          }
        )
      })

      managed.stream = stream
      managed.info.status = 'connected'
      managed.info.errorMessage = undefined
      managed.info.reconnectAttempt = undefined
      this.store.addConnectionLog({
        profileId: profile.id,
        label: profile.label,
        host: `${profile.host}:${profile.port || 22}`,
        protocol: 'SSH',
        status: 'connected'
      })
      this.emit('store-updated')
      this.emitSessionState(managed.info)

      if (initialCmd) stream.write(initialCmd)

      stream.on('data', (chunk: Buffer) => {
        this.emit('terminal-data', { sessionId, data: chunk.toString('utf-8') })
      })
      stream.stderr?.on('data', (chunk: Buffer) => {
        this.emit('terminal-data', { sessionId, data: chunk.toString('utf-8') })
      })

      stream.once('close', () => this.handleTransportDrop(managed, profile))
      bundle.client.once('error', (err) => this.handleTransportDrop(managed, profile, err.message))
      bundle.client.once('close', () => this.handleTransportDrop(managed, profile))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (attempt === 0) {
        this.store.addConnectionLog({
          profileId: profile.id,
          label: profile.label,
          host: `${profile.host}:${managed.info.port}`,
          protocol: managed.info.transport,
          status: 'failed',
          message: msg
        })
        this.emit('store-updated')
      }
      this.handleTransportDrop(managed, profile, msg, attempt)
    }
  }

  private handleTransportDrop(
    managed: ManagedTerminalSession,
    profile: ConnectionProfile,
    reason?: string,
    failedAttempt = 0
  ): void {
    const sessionId = managed.info.sessionId
    if (managed.manualClosed || !this.sessions.has(sessionId)) return
    // 防止 close + error 重复触发重连调度
    if (managed.info.status === 'reconnecting' && managed.reconnectTimer) return

    if (managed.client) {
      this.portForwards.stopSessionForwards(sessionId, managed.client)
    }
    managed.info.activeForwards = []

    const autoReconnect = this.store.getSettings().autoReconnect
    const nextAttempt = failedAttempt + 1
    const canRetry =
      autoReconnect &&
      managed.info.transport === 'SSH' &&
      Boolean(reason) &&
      !reason!.includes('cancelled by user') &&
      nextAttempt <= RECONNECT_BACKOFF_SEC.length

    if (canRetry) {
      const delaySec = RECONNECT_BACKOFF_SEC[nextAttempt - 1]
      managed.info.status = 'reconnecting'
      managed.info.errorMessage = reason
      managed.info.reconnectAttempt = nextAttempt
      managed.info.reconnectCountdownSec = delaySec
      this.emitSessionState(managed.info)

      this.emit('terminal-data', {
        sessionId,
        data: `\r\n\x1b[33m[HavenX] Disconnected (${reason}). Reconnecting in ${delaySec}s (attempt ${nextAttempt}/${RECONNECT_BACKOFF_SEC.length})...\x1b[0m\r\n`
      })

      managed.reconnectCountdownTimer = setInterval(() => {
        if (!managed.info.reconnectCountdownSec || managed.info.reconnectCountdownSec <= 1) return
        managed.info.reconnectCountdownSec -= 1
        this.emitSessionState(managed.info)
      }, 1000)

      managed.reconnectTimer = setTimeout(() => {
        this.clearReconnectTimers(managed)
        if (!managed.manualClosed && this.sessions.has(sessionId)) {
          void this.establishManagedSession(managed, profile, nextAttempt)
        }
      }, delaySec * 1000)
      return
    }

    managed.info.status = reason ? 'error' : 'disconnected'
    managed.info.errorMessage = reason
    managed.info.reconnectAttempt = undefined
    managed.info.reconnectCountdownSec = undefined
    this.emitSessionState(managed.info)
  }

  cancelReconnect(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    this.clearReconnectTimers(managed)
    managed.info.status = 'disconnected'
    managed.info.reconnectAttempt = undefined
    this.emitSessionState(managed.info)
  }

  writeTerminal(sessionId: string, data: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed || managed.info.status !== 'connected') return
    if (managed.mosh) {
      managed.mosh.sendInput(Buffer.from(data, 'utf-8'))
    } else if (managed.et) {
      managed.et.sendInput(Buffer.from(data, 'utf-8'))
    } else if (managed.stream) {
      managed.stream.write(data)
    }
  }

  resizeTerminal(sessionId: string, cols: number, rows: number): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    managed.cols = cols
    managed.rows = rows
    if (managed.info.status !== 'connected') return
    if (managed.mosh) {
      managed.mosh.resize(cols, rows)
    } else if (managed.et) {
      managed.et.resize(cols, rows)
    } else if (managed.stream) {
      try {
        managed.stream.setWindow(rows, cols, 0, 0)
      } catch {
        // ignore
      }
    }
  }

  closeTerminalSession(sessionId: string): void {
    const managed = this.sessions.get(sessionId)
    if (!managed) return
    managed.manualClosed = true
    this.clearReconnectTimers(managed)
    this.sessions.delete(sessionId)
    this.disposeSessionTransportOnly(managed)
    this.emit('terminal-closed', { sessionId })
  }

  async reconnectTerminalSession(sessionId: string): Promise<TerminalSessionInfo> {
    const prev = this.sessions.get(sessionId)
    if (!prev) {
      throw new Error('Session not found')
    }
    const profile = this.store.getProfile(prev.info.profileId)
    if (!profile) {
      throw new Error('Connection profile not found')
    }
    this.clearReconnectTimers(prev)
    await this.establishManagedSession(prev, profile, 0)
    return { ...prev.info }
  }

  async deployPublicKey(profileId: string, keyId: string): Promise<void> {
    const profile = this.store.getProfile(profileId)
    const key = this.store.getKeyWithPrivate(keyId)
    if (!profile) throw new Error('Connection profile not found')
    if (!key) throw new Error('SSH key not found')

    const bundle = await this.connectClient(profile)
    try {
      const pubLine = key.publicKeyOpenSsh.trim().replace(/'/g, "'\\''")
      const cmd = [
        'mkdir -p ~/.ssh && chmod 700 ~/.ssh',
        'touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys',
        `grep -qxF '${pubLine}' ~/.ssh/authorized_keys || printf '%s\\n' '${pubLine}' >> ~/.ssh/authorized_keys`
      ].join(' && ')

      const res = await this.execCommand(bundle.client, cmd)
      if (res.code !== 0) {
        throw new Error(res.stderr.trim() || `Remote command exited with code ${res.code}`)
      }
    } finally {
      bundle.dispose()
    }
  }

  disposeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeTerminalSession(id)
    }
  }
}
