import net, { type Server, type Socket } from 'net'
import type { Client } from 'ssh2'
import type { ActiveForwardInfo, PortForwardRule } from '@shared/types'

interface ManagedLocalForward {
  info: ActiveForwardInfo
  server: Server
  sockets: Set<Socket>
}

interface ManagedRemoteForward {
  info: ActiveForwardInfo
  bindAddress: string
  bindPort: number
}

export interface EphemeralTunnelHandle {
  localHost: string
  localPort: number
  close: () => void
}

export class PortForwardManager {
  private localForwards = new Map<string, ManagedLocalForward[]>()
  private remoteForwards = new Map<string, ManagedRemoteForward[]>()
  private remoteHandlers = new Map<
    string,
    (
      info: { destIP: string; destPort: number; srcIP: string; srcPort: number },
      accept: () => NodeJS.ReadWriteStream,
      reject: () => void
    ) => void
  >()

  async applyRules(
    sessionId: string,
    client: Client,
    rules: PortForwardRule[]
  ): Promise<ActiveForwardInfo[]> {
    this.stopSessionForwards(sessionId, client)
    const activeRules = rules.filter((r) => r.enabled)
    const results: ActiveForwardInfo[] = []
    const locals: ManagedLocalForward[] = []
    const remotes: ManagedRemoteForward[] = []

    const remoteList = activeRules.filter((r) => r.type === 'REMOTE')
    if (remoteList.length > 0) {
      const tcpHandler = (
        info: { destIP: string; destPort: number; srcIP: string; srcPort: number },
        accept: () => NodeJS.ReadWriteStream,
        reject: () => void
      ): void => {
        const matched = remoteList.find((r) => r.bindPort === info.destPort)
        if (!matched) {
          reject()
          return
        }
        const upstream = accept()
        const target = net.connect(matched.targetPort, matched.targetHost, () => {
          upstream.pipe(target)
          target.pipe(upstream)
        })
        target.on('error', () => {
          upstream.end()
        })
        upstream.on('error', () => {
          target.destroy()
        })
      }
      client.on('tcp connection', tcpHandler)
      this.remoteHandlers.set(sessionId, tcpHandler)
    }

    for (const rule of activeRules) {
      if (rule.type === 'LOCAL') {
        const res = await this.startLocalRule(client, rule)
        results.push(res.info)
        if (res.managed) locals.push(res.managed)
      } else {
        const res = await this.startRemoteRule(client, rule)
        results.push(res.info)
        if (res.managed) remotes.push(res.managed)
      }
    }

    if (locals.length > 0) this.localForwards.set(sessionId, locals)
    if (remotes.length > 0) this.remoteForwards.set(sessionId, remotes)
    return results
  }

  private startLocalRule(
    client: Client,
    rule: PortForwardRule
  ): Promise<{ info: ActiveForwardInfo; managed?: ManagedLocalForward }> {
    return new Promise((resolve) => {
      const sockets = new Set<Socket>()
      const server = net.createServer((socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        client.forwardOut(
          socket.remoteAddress || '127.0.0.1',
          socket.remotePort || 0,
          rule.targetHost,
          rule.targetPort,
          (err, stream) => {
            if (err) {
              socket.destroy()
              return
            }
            socket.pipe(stream)
            stream.pipe(socket)
            socket.on('error', () => stream.close())
            stream.on('error', () => socket.destroy())
          }
        )
      })

      server.once('error', (err) => {
        resolve({
          info: {
            ruleId: rule.id,
            type: 'LOCAL',
            bindAddress: rule.bindAddress,
            bindPort: rule.bindPort,
            targetHost: rule.targetHost,
            targetPort: rule.targetPort,
            active: false,
            error: err.message
          }
        })
      })

      server.listen(rule.bindPort, rule.bindAddress || '127.0.0.1', () => {
        const info: ActiveForwardInfo = {
          ruleId: rule.id,
          type: 'LOCAL',
          bindAddress: rule.bindAddress || '127.0.0.1',
          bindPort: rule.bindPort,
          targetHost: rule.targetHost,
          targetPort: rule.targetPort,
          active: true
        }
        resolve({ info, managed: { info, server, sockets } })
      })
    })
  }

  private startRemoteRule(
    client: Client,
    rule: PortForwardRule
  ): Promise<{ info: ActiveForwardInfo; managed?: ManagedRemoteForward }> {
    return new Promise((resolve) => {
      const bindAddr = rule.bindAddress || '127.0.0.1'
      client.forwardIn(bindAddr, rule.bindPort, (err) => {
        if (err) {
          resolve({
            info: {
              ruleId: rule.id,
              type: 'REMOTE',
              bindAddress: bindAddr,
              bindPort: rule.bindPort,
              targetHost: rule.targetHost,
              targetPort: rule.targetPort,
              active: false,
              error: err.message
            }
          })
          return
        }
        const info: ActiveForwardInfo = {
          ruleId: rule.id,
          type: 'REMOTE',
          bindAddress: bindAddr,
          bindPort: rule.bindPort,
          targetHost: rule.targetHost,
          targetPort: rule.targetPort,
          active: true
        }
        resolve({ info, managed: { info, bindAddress: bindAddr, bindPort: rule.bindPort } })
      })
    })
  }

  /** 创建一个绑定在 127.0.0.1 随机空闲端口的临时 SSH 本地转发隧道（用于 VNC / RDP） */
  createEphemeralTunnel(
    client: Client,
    targetHost: string,
    targetPort: number
  ): Promise<EphemeralTunnelHandle> {
    return new Promise((resolve, reject) => {
      const sockets = new Set<Socket>()
      const server = net.createServer((socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        client.forwardOut(
          '127.0.0.1',
          socket.remotePort || 0,
          targetHost,
          targetPort,
          (err, stream) => {
            if (err) {
              socket.destroy()
              return
            }
            socket.pipe(stream)
            stream.pipe(socket)
            socket.on('error', () => stream.close())
            stream.on('error', () => socket.destroy())
          }
        )
      })

      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          reject(new Error('Failed to bind ephemeral local tunnel port'))
          return
        }
        resolve({
          localHost: '127.0.0.1',
          localPort: addr.port,
          close: () => {
            for (const s of sockets) s.destroy()
            sockets.clear()
            server.close()
          }
        })
      })
    })
  }

  stopSessionForwards(sessionId: string, client?: Client): void {
    const locals = this.localForwards.get(sessionId)
    if (locals) {
      for (const item of locals) {
        for (const s of item.sockets) s.destroy()
        item.sockets.clear()
        item.server.close()
      }
      this.localForwards.delete(sessionId)
    }

    const remotes = this.remoteForwards.get(sessionId)
    if (remotes && client) {
      for (const item of remotes) {
        try {
          client.unforwardIn(item.bindAddress, item.bindPort)
        } catch {
          // ignore if connection already closed
        }
      }
    }
    this.remoteForwards.delete(sessionId)

    const handler = this.remoteHandlers.get(sessionId)
    if (handler && client) {
      client.off('tcp connection', handler)
    }
    this.remoteHandlers.delete(sessionId)
  }
}
