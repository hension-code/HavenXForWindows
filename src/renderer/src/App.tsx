import React from 'react'
import { AppProvider, useApp } from './context/AppContext'
import { GlobalModalsAndToasts, NavRail, TitleBar } from './components/GlobalOverlays'
import { StandalonePreviewApp } from './components/StandalonePreviewApp'
import { ConnectionsPage } from './pages/ConnectionsPage'
import { DesktopPage } from './pages/DesktopPage'
import { KeysPage } from './pages/KeysPage'
import { SettingsPage } from './pages/SettingsPage'
import { SftpPage } from './pages/SftpPage'
import { TerminalPage } from './pages/TerminalPage'

const AppWorkspace: React.FC = () => {
  const { activeScreen } = useApp()

  return (
    <div className="app-shell">
      <TitleBar />
      <div className="app-body">
        <NavRail />
        <main className="workspace">
          {/* Terminal & Desktop 保持挂载以维持活跃终端缓冲和 VNC 画布状态 */}
          <div style={{ display: activeScreen === 'connections' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
            <ConnectionsPage />
          </div>
          <div style={{ display: activeScreen === 'terminal' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
            <TerminalPage />
          </div>
          <div style={{ display: activeScreen === 'desktop' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
            <DesktopPage />
          </div>
          <div style={{ display: activeScreen === 'sftp' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
            <SftpPage />
          </div>
          <div style={{ display: activeScreen === 'keys' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
            <KeysPage />
          </div>
          <div style={{ display: activeScreen === 'settings' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
            <SettingsPage />
          </div>
        </main>
      </div>
      <GlobalModalsAndToasts />
    </div>
  )
}

export const App: React.FC = () => {
  if (window.location.hash === '#preview') {
    return <StandalonePreviewApp />
  }
  return (
    <AppProvider>
      <AppWorkspace />
    </AppProvider>
  )
}

export default App
