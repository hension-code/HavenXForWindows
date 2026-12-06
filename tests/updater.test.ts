import { describe, expect, it } from 'vitest'
import {
  compareSemver,
  pickWindowsInstallerAsset
} from '../src/main/updater/updateChecker'

describe('In-app Updater Helpers', () => {
  it('compares semantic versions accurately', () => {
    expect(compareSemver('1.3.0', '1.2.8')).toBe(1)
    expect(compareSemver('v1.10.0', 'v1.2.9')).toBe(1)
    expect(compareSemver('2.0.0', '1.99.99')).toBe(1)
    expect(compareSemver('v1.3.0', '1.3.0')).toBe(0)
    expect(compareSemver('1.2.8', '1.3.0')).toBe(-1)
    expect(compareSemver('1.3.0-beta.1', '1.2.9')).toBe(1)
  })

  it('picks setup.exe over blockmap and other assets', () => {
    const picked = pickWindowsInstallerAsset([
      {
        name: 'HavenX-1.3.0-setup.exe.blockmap',
        browser_download_url: 'https://example.com/a.blockmap',
        size: 100
      },
      {
        name: 'HavenX-1.3.0-setup.exe',
        browser_download_url: 'https://example.com/HavenX-1.3.0-setup.exe',
        size: 85000000
      }
    ])
    expect(picked?.name).toBe('HavenX-1.3.0-setup.exe')
    expect(pickWindowsInstallerAsset([])).toBeUndefined()
  })
})
