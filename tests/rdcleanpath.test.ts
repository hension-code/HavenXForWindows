import { mkdtempSync, rmSync } from 'fs'
import net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  buildRDCleanPathError,
  buildRDCleanPathResponse,
  decodeRDCleanPathPdu,
  encodeRDCleanPathPdu,
  parseX224ConfirmNegotiation,
  RDCLEANPATH_ERR,
  RDCLEANPATH_VERSION_1
} from '../src/main/desktop/rdcleanpath'
import {
  RdpLauncherManager,
  splitUsernameDomain,
  TLS_HANDSHAKE_PROFILES
} from '../src/main/desktop/rdpLauncher'
import { winVkToDomKey } from '../src/shared/rdpKeyboard'
import { SshManager } from '../src/main/ssh/sshManager'
import { HavenStore, type SecretCipher } from '../src/main/storage/store'

const tempDirs: string[] = []
const managers: RdpLauncherManager[] = []
const servers: net.Server[] = []

const noopCipher: SecretCipher = {
  encrypt: (plain) => plain,
  decrypt: (enc) => enc
}

afterEach(async () => {
  while (managers.length > 0) {
    managers.pop()!.disposeAll()
  }
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function buildX224NegResponse(selectedProtocol: number): Buffer {
  // TPKT(4) + X.224 CC(7) + RDP_NEG_RSP(8) = 19 bytes
  const buf = Buffer.alloc(19)
  buf[0] = 0x03 // TPKT v3
  buf[1] = 0x00
  buf.writeUInt16BE(19, 2)
  buf[4] = 14 // LI
  buf[5] = 0xd0 // X.224 CC
  buf.writeUInt16BE(0, 6)
  buf.writeUInt16BE(0x1234, 8)
  buf[10] = 0
  buf[11] = 0x02 // TYPE_RDP_NEG_RSP
  buf[12] = 0x00 // flags
  buf.writeUInt16LE(8, 13)
  buf.writeUInt32LE(selectedProtocol, 15)
  return buf
}

function buildX224NegFailure(failureCode: number): Buffer {
  const buf = Buffer.alloc(19)
  buf[0] = 0x03
  buf[1] = 0x00
  buf.writeUInt16BE(19, 2)
  buf[4] = 14
  buf[5] = 0xd0
  buf[11] = 0x03 // TYPE_RDP_NEG_FAILURE
  buf[12] = 0x00
  buf.writeUInt16LE(8, 13)
  buf.writeUInt32LE(failureCode, 15)
  return buf
}

describe('RDCleanPath ASN.1 DER Codec & X.224 Parser', () => {
  it('round-trips RDCleanPath request PDU with long lengths', () => {
    const fakeX224 = Buffer.alloc(300, 0xab)
    const encoded = encodeRDCleanPathPdu({
      version: RDCLEANPATH_VERSION_1,
      destination: '192.168.1.50:3389',
      proxyAuth: 'secret-token-12345',
      preconnectionBlob: 'pcb-payload',
      x224ConnectionPdu: fakeX224
    })

    const decoded = decodeRDCleanPathPdu(encoded)
    expect(decoded.version).toBe(3390)
    expect(decoded.destination).toBe('192.168.1.50:3389')
    expect(decoded.proxyAuth).toBe('secret-token-12345')
    expect(decoded.preconnectionBlob).toBe('pcb-payload')
    expect(decoded.x224ConnectionPdu?.equals(fakeX224)).toBe(true)
  })

  it('round-trips RDCleanPath response PDU with multi-cert chain and serverAddr (tag 9)', () => {
    const x224 = buildX224NegResponse(2)
    const cert1 = Buffer.alloc(512, 0x30)
    const cert2 = Buffer.alloc(256, 0x31)
    const encoded = buildRDCleanPathResponse({
      serverAddr: '10.0.0.8:3389',
      x224ConnectionPdu: x224,
      serverCertChain: [cert1, cert2]
    })

    const decoded = decodeRDCleanPathPdu(encoded)
    expect(decoded.version).toBe(RDCLEANPATH_VERSION_1)
    expect(decoded.error).toBeUndefined()
    expect(decoded.serverAddr).toBe('10.0.0.8:3389')
    expect(decoded.x224ConnectionPdu?.equals(x224)).toBe(true)
    expect(decoded.serverCertChain?.length).toBe(2)
    expect(decoded.serverCertChain?.[0].equals(cert1)).toBe(true)
    expect(decoded.serverCertChain?.[1].equals(cert2)).toBe(true)
  })

  it('round-trips RDCleanPath error PDU with WSA/HTTP/TLS/X.224 details', () => {
    const failX224 = buildX224NegFailure(0x00000005)
    const encoded = buildRDCleanPathError(RDCLEANPATH_ERR.NEGOTIATION, {
      httpStatusCode: 502,
      wsaLastError: 10061,
      tlsAlertCode: 40,
      x224ConnectionPdu: failX224
    })

    const decoded = decodeRDCleanPathPdu(encoded)
    expect(decoded.version).toBe(RDCLEANPATH_VERSION_1)
    expect(decoded.error?.errorCode).toBe(RDCLEANPATH_ERR.NEGOTIATION)
    expect(decoded.error?.httpStatusCode).toBe(502)
    expect(decoded.error?.wsaLastError).toBe(10061)
    expect(decoded.error?.tlsAlertCode).toBe(40)
    expect(decoded.x224ConnectionPdu?.equals(failX224)).toBe(true)
  })

  it('parses X.224 Connection Confirm negotiation response and failure', () => {
    const hybrid = parseX224ConfirmNegotiation(buildX224NegResponse(2))
    expect(hybrid).toEqual({ kind: 'response', selectedProtocol: 2 })

    const rdpStd = parseX224ConfirmNegotiation(buildX224NegResponse(0))
    expect(rdpStd).toEqual({ kind: 'response', selectedProtocol: 0 })

    const failure = parseX224ConfirmNegotiation(buildX224NegFailure(5))
    expect(failure).toEqual({ kind: 'failure', failureCode: 5 })
  })
})

describe('RdpLauncherManager local RDCleanPath WebSocket bridge', () => {
  it('completes RDCleanPath handshake and tunnels bidirectional bytes for Standard RDP', async () => {
    const x224Confirm = buildX224NegResponse(0) // PROTOCOL_RDP (no TLS upgrade)

    // Mock upstream RDP TCP server
    const mockServer = net.createServer((sock) => {
      let stage: 'x224' | 'stream' = 'x224'
      sock.on('data', (chunk) => {
        if (stage === 'x224') {
          stage = 'stream'
          sock.write(x224Confirm)
        } else {
          // Echo back with prefix to verify full-duplex tunneling
          sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk]))
        }
      })
    })
    servers.push(mockServer)

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockServer.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock RDP server')

    const dir = mkdtempSync(join(tmpdir(), 'havenx-rdp-test-'))
    tempDirs.push(dir)
    const store = new HavenStore(join(dir, 'store.json'), noopCipher)
    store.saveProfile({
      id: 'rdp-1',
      label: 'Win11 Test',
      host: '127.0.0.1',
      port: 22,
      username: '',
      authType: 'PASSWORD',
      colorTag: 0,
      sortOrder: 0,
      connectionType: 'RDP',
      vncSshForward: false,
      rdpPort: addr.port,
      rdpUsername: 'CORP\\alice',
      rdpPassword: 'secret-password',
      rdpSshForward: false
    })

    const sshManager = new SshManager(store)
    const rdpManager = new RdpLauncherManager(store, sshManager)
    managers.push(rdpManager)

    const session = await rdpManager.launchRdpSession('rdp-1')
    expect(session.wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/\?token=/)
    expect(session.username).toBe('alice')
    expect(session.domain).toBe('CORP')
    expect(session.hasPassword).toBe(true)

    const creds = rdpManager.getSessionCredentials(session.sessionId)
    expect(creds).toEqual({ username: 'alice', domain: 'CORP', password: 'secret-password' })

    // Connect as IronRDP client over WebSocket
    const ws = new WebSocket(session.wsUrl)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    const fakeX224Req = Buffer.from([0x03, 0x00, 0x00, 0x0b, 0x06, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00])
    const reqPdu = encodeRDCleanPathPdu({
      version: RDCLEANPATH_VERSION_1,
      destination: session.destination,
      proxyAuth: session.authToken,
      x224ConnectionPdu: fakeX224Req
    })

    const respBuf = await new Promise<Buffer>((resolve, reject) => {
      ws.once('message', (data) => resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)))
      ws.once('error', reject)
      ws.send(reqPdu)
    })

    const respPdu = decodeRDCleanPathPdu(respBuf)
    expect(respPdu.version).toBe(RDCLEANPATH_VERSION_1)
    expect(respPdu.error).toBeUndefined()
    expect(respPdu.x224ConnectionPdu?.equals(x224Confirm)).toBe(true)
    expect(respPdu.serverCertChain).toEqual([])
    expect(respPdu.serverAddr).toContain(`:${addr.port}`)

    // Verify bidirectional tunnel after handshake
    const echoed = await new Promise<Buffer>((resolve, reject) => {
      ws.once('message', (data) => resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)))
      ws.once('error', reject)
      ws.send(Buffer.from('PING-RDP'))
    })
    expect(echoed.toString('utf8')).toBe('ECHO:PING-RDP')

    ws.close()

    // Re-launching the same profile must reuse the active session instead of opening a duplicate
    const [dup1, dup2] = await Promise.all([
      rdpManager.launchRdpSession('rdp-1'),
      rdpManager.launchRdpSession('rdp-1')
    ])
    expect(dup1.sessionId).toBe(session.sessionId)
    expect(dup2.sessionId).toBe(session.sessionId)
    expect(rdpManager.getSessions()).toHaveLength(1)

    rdpManager.closeRdpSession(session.sessionId)
    expect(rdpManager.getSessions()).toHaveLength(0)
  })

  it('does not leak default SSH username "root" into RDP session and clears domain on credential update', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'havenx-rdp-creds-'))
    tempDirs.push(dir)
    const store = new HavenStore(join(dir, 'store.json'), noopCipher)
    store.saveProfile({
      id: 'rdp-root-check',
      label: 'Server',
      host: '127.0.0.1',
      port: 22,
      username: 'root',
      authType: 'PASSWORD',
      colorTag: 0,
      sortOrder: 0,
      connectionType: 'RDP',
      vncSshForward: false,
      rdpPort: 3389,
      rdpUsername: '',
      rdpDomain: '',
      rdpPassword: '',
      rdpSshForward: false
    })

    const sshManager = new SshManager(store)
    const rdpManager = new RdpLauncherManager(store, sshManager)
    managers.push(rdpManager)

    const session = await rdpManager.launchRdpSession('rdp-root-check')
    expect(session.username).toBeUndefined()
    expect(session.domain).toBeUndefined()

    // 先保存域账号，再切换回本地账号时必须清除旧域
    rdpManager.updateSessionCredentials(session.sessionId, {
      username: 'IT-CHENJIANGUI/kf',
      password: 'pwd'
    })
    expect(rdpManager.getSessionCredentials(session.sessionId)).toEqual({
      username: 'kf',
      domain: 'IT-CHENJIANGUI',
      password: 'pwd'
    })

    rdpManager.updateSessionCredentials(session.sessionId, {
      username: '.\\kf',
      password: 'pwd'
    })
    expect(rdpManager.getSessionCredentials(session.sessionId)).toEqual({
      username: 'kf',
      domain: undefined,
      password: 'pwd'
    })
    expect(store.getProfile('rdp-root-check')?.rdpDomain).toBe('')
  })

  it('never re-emits rdp-state after session is closed mid-handshake and emits rdp-closed even for unknown ids', async () => {
    // Mock upstream server that accepts TCP but stalls X.224 response until client aborts
    const acceptedSockets: net.Socket[] = []
    const mockServer = net.createServer((sock) => {
      acceptedSockets.push(sock)
      sock.resume()
    })
    servers.push(mockServer)

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    const serverPort = (mockServer.address() as net.AddressInfo).port

    const dir = mkdtempSync(join(tmpdir(), 'havenx-rdp-close-'))
    tempDirs.push(dir)
    const store = new HavenStore(join(dir, 'store.json'), noopCipher)
    store.saveProfile({
      id: 'rdp-close-race',
      label: 'Stalled VM',
      host: '127.0.0.1',
      port: 22,
      username: '',
      authType: 'PASSWORD',
      colorTag: 0,
      sortOrder: 0,
      connectionType: 'RDP',
      vncSshForward: false,
      rdpPort: serverPort,
      rdpUsername: 'admin',
      rdpDomain: '',
      rdpPassword: 'secret',
      rdpSshForward: false
    })

    const sshManager = new SshManager(store)
    const rdpManager = new RdpLauncherManager(store, sshManager)
    managers.push(rdpManager)

    const session = await rdpManager.launchRdpSession('rdp-close-race')
    const ws = new WebSocket(session.wsUrl)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    // 发送 RDCleanPath 首帧进入 X.224 等待
    ws.send(
      encodeRDCleanPathPdu({
        version: RDCLEANPATH_VERSION_1,
        destination: session.destination,
        proxyAuth: session.authToken,
        x224ConnectionPdu: Buffer.from([0x03, 0x00, 0x00, 0x0b, 0x06, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00])
      })
    )

    // 等待服务端完成 TCP 连接并进入 readTpktFrame
    await new Promise((r) => setTimeout(r, 80))

    const statesAfterClose: unknown[] = []
    const closedIds: string[] = []
    rdpManager.on('rdp-state', (info) => statesAfterClose.push(info))
    rdpManager.on('rdp-closed', ({ sessionId }) => closedIds.push(sessionId))

    // 在握手中途关闭页签
    rdpManager.closeRdpSession(session.sessionId)
    await new Promise((r) => setTimeout(r, 120))

    expect(closedIds).toContain(session.sessionId)
    expect(statesAfterClose).toHaveLength(0)

    // 对已经不存在的 sessionId 再次调用关闭，仍应发出 rdp-closed 兜底清理前端残留页签
    rdpManager.closeRdpSession('stale-session-id')
    expect(closedIds).toContain('stale-session-id')

    ws.terminate()
    for (const s of acceptedSockets) s.destroy()
  })
})

describe('RDP username/domain parsing, TLS fallback profiles & keyboard VK mapping', () => {
  it('parses backslash, forward slash, local .\\user and UPN usernames accurately', () => {
    expect(splitUsernameDomain('IT-CHENJIANGUI\\kf', '')).toEqual({
      domain: 'IT-CHENJIANGUI',
      username: 'kf'
    })
    expect(splitUsernameDomain('IT-CHENJIANGUI/kf', '')).toEqual({
      domain: 'IT-CHENJIANGUI',
      username: 'kf'
    })
    expect(splitUsernameDomain('.\\kf', '')).toEqual({
      domain: '',
      username: 'kf'
    })
    expect(splitUsernameDomain('./kf', 'OLD_DOMAIN')).toEqual({
      domain: '',
      username: 'kf'
    })
    expect(splitUsernameDomain('kf', '.')).toEqual({
      domain: '',
      username: 'kf'
    })
    expect(splitUsernameDomain('kf@corp.local', '')).toEqual({
      domain: '',
      username: 'kf@corp.local'
    })
    expect(splitUsernameDomain('CORP\\alice', 'corp')).toEqual({
      domain: 'corp',
      username: 'alice'
    })
  })

  it('defines multi-tier TLS handshake fallback profiles covering modern, RSA, no-SNI and legacy TLSv1', () => {
    expect(TLS_HANDSHAKE_PROFILES.length).toBeGreaterThanOrEqual(4)
    expect(TLS_HANDSHAKE_PROFILES[0].name).toBe('default')
    expect(TLS_HANDSHAKE_PROFILES.some((p) => p.maxVersion === 'TLSv1.2' && p.ciphers?.includes('AES256-GCM-SHA384'))).toBe(true)
    expect(TLS_HANDSHAKE_PROFILES.some((p) => p.minVersion === 'TLSv1' && p.disableSni === true)).toBe(true)
  })

  it('maps Windows virtual keys to DOM KeyboardEvent codes for exclusive keyboard forwarding', () => {
    expect(winVkToDomKey(0x5b, true)).toEqual({ code: 'MetaLeft', key: 'Meta' })
    expect(winVkToDomKey(0x5c, true)).toEqual({ code: 'MetaRight', key: 'Meta' })
    expect(winVkToDomKey(0x45, false)).toEqual({ code: 'KeyE', key: 'e' })
    expect(winVkToDomKey(0x09, false)).toEqual({ code: 'Tab', key: 'Tab' })
    expect(winVkToDomKey(0x1b, false)).toEqual({ code: 'Escape', key: 'Escape' })
    expect(winVkToDomKey(0x73, false)).toEqual({ code: 'F4', key: 'F4' })
    expect(winVkToDomKey(0x2c, true)).toEqual({ code: 'PrintScreen', key: 'PrintScreen' })
    expect(winVkToDomKey(0x0d, true)).toEqual({ code: 'NumpadEnter', key: 'Enter' })
    expect(winVkToDomKey(0x0d, false)).toEqual({ code: 'Enter', key: 'Enter' })
  })
})
