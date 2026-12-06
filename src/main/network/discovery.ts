import dns from 'dns'
import net from 'net'
import os from 'os'
import type { ConnectionType, DiscoveredHost } from '@shared/types'

const PROBE_TARGETS: Array<{ port: number; protocol: ConnectionType }> = [
  { port: 22, protocol: 'SSH' },
  { port: 445, protocol: 'SMB' },
  { port: 5900, protocol: 'VNC' },
  { port: 3389, protocol: 'RDP' }
]

function isPrivateIpv4(ip: string): boolean {
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true
  if (ip.startsWith('172.')) {
    const second = Number(ip.split('.')[1])
    return second >= 16 && second <= 31
  }
  return false
}

function getLocalSubnets(): Array<{ base: string; selfIp: string }> {
  const ifaces = os.networkInterfaces()
  const seen = new Set<string>()
  const result: Array<{ base: string; selfIp: string }> = []

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue
    // 跳过常见虚拟隧道网卡（如 WSL/vEthernet 仅保留常规网段优先，但不完全屏蔽）
    const lower = name.toLowerCase()
    if (lower.includes('loopback')) continue
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue
      if (!isPrivateIpv4(info.address)) continue
      const parts = info.address.split('.')
      if (parts.length !== 4) continue
      const base = `${parts[0]}.${parts[1]}.${parts[2]}`
      if (!seen.has(base)) {
        seen.add(base)
        result.push({ base, selfIp: info.address })
      }
    }
  }
  return result.slice(0, 2) // 最多扫描前 2 个活跃私有子网，保证数秒内完成
}

function probePort(host: string, port: number, timeoutMs = 280): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    let done = false
    const finish = (open: boolean): void => {
      if (done) return
      done = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    socket.connect(port, host)
  })
}

async function reverseLookupSafe(ip: string): Promise<string | undefined> {
  try {
    const hostnames = await Promise.race([
      dns.promises.reverse(ip),
      new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 450))
    ])
    return hostnames[0]
  } catch {
    return undefined
  }
}

export async function discoverLanHosts(): Promise<DiscoveredHost[]> {
  const subnets = getLocalSubnets()
  if (subnets.length === 0) return []

  const candidates: string[] = []
  for (const { base, selfIp } of subnets) {
    for (let last = 1; last <= 254; last++) {
      const ip = `${base}.${last}`
      if (ip !== selfIp) candidates.push(ip)
    }
  }

  const found: DiscoveredHost[] = []
  const concurrency = 48
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (cursor < candidates.length) {
      const ip = candidates[cursor++]
      const checks = await Promise.all(
        PROBE_TARGETS.map(async (t) => ({
          ...t,
          open: await probePort(ip, t.port)
        }))
      )
      const openList = checks.filter((c) => c.open)
      if (openList.length > 0) {
        const hostname = await reverseLookupSafe(ip)
        for (const item of openList) {
          found.push({
            address: ip,
            hostname,
            port: item.port,
            protocol: item.protocol
          })
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  return found.sort((a, b) => {
    const aOct = a.address.split('.').map(Number)
    const bOct = b.address.split('.').map(Number)
    for (let i = 0; i < 4; i++) {
      if (aOct[i] !== bOct[i]) return aOct[i] - bOct[i]
    }
    return a.port - b.port
  })
}
