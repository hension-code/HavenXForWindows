import React, { useState } from 'react'
import { Copy, KeyRound, Plus, Send, Trash2, Upload, X } from 'lucide-react'
import { useApp } from '../context/AppContext'

export const KeysPage: React.FC = () => {
  const { snapshot, setSnapshot, t, pushToast, confirmDialog } = useApp()
  const [genOpen, setGenOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [deployKeyId, setDeployKeyId] = useState<string | null>(null)

  const [label, setLabel] = useState('')
  const [algorithm, setAlgorithm] = useState('ED25519')
  const [passphrase, setPassphrase] = useState('')
  const [rawPrivateKey, setRawPrivateKey] = useState('')
  const [targetProfileId, setTargetProfileId] = useState('')
  const [busy, setBusy] = useState(false)

  const sshProfiles = snapshot.profiles.filter((p) => p.connectionType === 'SSH')

  const handleGenerate = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setBusy(true)
    try {
      await window.havenApi.generateSshKey(label || 'havenx-key', algorithm)
      setGenOpen(false)
      setLabel('')
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleImportFile = async (): Promise<void> => {
    setBusy(true)
    try {
      const res = await window.havenApi.importSshKeyFromFile(label, passphrase || undefined)
      if (res) {
        setImportOpen(false)
        setLabel('')
        setPassphrase('')
        setRawPrivateKey('')
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleImportText = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!rawPrivateKey.trim()) return
    setBusy(true)
    try {
      await window.havenApi.importSshKeyText(
        label || 'imported-key',
        rawPrivateKey,
        passphrase || undefined
      )
      setImportOpen(false)
      setLabel('')
      setPassphrase('')
      setRawPrivateKey('')
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleDeploy = async (): Promise<void> => {
    if (!deployKeyId || !targetProfileId) return
    setBusy(true)
    try {
      await window.havenApi.deployPublicKey(targetProfileId, deployKeyId)
      pushToast(t.deploySuccess)
      setDeployKeyId(null)
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page-container">
      <div className="page-header">
        <h1 className="page-title">{t.keysTitle}</h1>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            className="btn btn-secondary"
            onClick={() => {
              setLabel('')
              setPassphrase('')
              setRawPrivateKey('')
              setImportOpen(true)
            }}
          >
            <Upload size={15} />
            {t.importKey}
          </button>
          <button
            className="btn btn-primary"
            onClick={() => {
              setLabel('')
              setAlgorithm('ED25519')
              setGenOpen(true)
            }}
          >
            <Plus size={15} />
            {t.generateKey}
          </button>
        </div>
      </div>

      {snapshot.keys.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon">
            <KeyRound size={28} />
          </div>
          <div className="empty-title">{t.noKeys}</div>
          <div className="empty-desc">{t.noKeysHint}</div>
        </div>
      ) : (
        <div className="page-scroll">
          <div className="card-grid">
            {snapshot.keys.map((k) => (
              <div key={k.id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <strong style={{ fontSize: 14.5 }}>{k.label}</strong>
                      <span className="badge badge-ssh">{k.keyType}</span>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-faint)', marginTop: 2 }}>
                      {new Date(k.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <button
                    className="btn btn-ghost btn-icon"
                    title={t.delete}
                    onClick={async () => {
                      if (!(await confirmDialog(t.deleteKeyConfirm, { title: t.delete, danger: true }))) return
                      const snap = await window.havenApi.deleteSshKey(k.id)
                      setSnapshot(snap)
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>

                <div
                  className="mono selectable"
                  style={{
                    fontSize: 11.5,
                    color: 'var(--text-muted)',
                    background: 'var(--bg)',
                    padding: '6px 8px',
                    borderRadius: 6,
                    wordBreak: 'break-all'
                  }}
                >
                  {k.fingerprintSha256}
                </div>

                <div style={{ display: 'flex', gap: 6, paddingTop: 4, borderTop: '1px solid var(--outline-subtle)' }}>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      void navigator.clipboard.writeText(k.publicKeyOpenSsh)
                      pushToast(t.copied)
                    }}
                  >
                    <Copy size={13} />
                    {t.copyPublicKey}
                  </button>
                  <button
                    className="btn btn-tonal btn-sm"
                    disabled={sshProfiles.length === 0}
                    onClick={() => {
                      setDeployKeyId(k.id)
                      setTargetProfileId(sshProfiles[0]?.id ?? '')
                    }}
                  >
                    <Send size={13} />
                    {t.deployPublicKey}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Generate Key Modal */}
      {genOpen && (
        <div className="modal-backdrop">
          <form className="modal" style={{ maxWidth: 440 }} onSubmit={(e) => void handleGenerate(e)}>
            <div className="modal-header">
              <span className="modal-title">{t.generateKey}</span>
              <button type="button" className="btn btn-ghost btn-icon" onClick={() => setGenOpen(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="form-group">
                <label className="form-label">{t.keyLabel}</label>
                <input
                  className="input"
                  required
                  placeholder="My Windows Laptop"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t.keyType}</label>
                <select
                  className="select"
                  value={algorithm}
                  onChange={(e) => setAlgorithm(e.target.value)}
                >
                  <option value="ED25519">Ed25519 (Recommended)</option>
                  <option value="RSA_4096">RSA 4096</option>
                  <option value="RSA_2048">RSA 2048</option>
                  <option value="ECDSA_256">ECDSA P-256</option>
                  <option value="ECDSA_384">ECDSA P-384</option>
                </select>
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-secondary" onClick={() => setGenOpen(false)}>
                {t.cancel}
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? t.loading : t.generateKey}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Import Key Modal */}
      {importOpen && (
        <div className="modal-backdrop">
          <form className="modal" onSubmit={(e) => void handleImportText(e)}>
            <div className="modal-header">
              <span className="modal-title">{t.importKey}</span>
              <button type="button" className="btn btn-ghost btn-icon" onClick={() => setImportOpen(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label">{t.keyLabel}</label>
                  <input
                    className="input"
                    placeholder="id_ed25519"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">{t.keyPassphrase}</label>
                  <input
                    className="input"
                    type="password"
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                  />
                </div>
              </div>
              <button
                type="button"
                className="btn btn-tonal"
                disabled={busy}
                onClick={() => void handleImportFile()}
              >
                <Upload size={15} />
                {t.selectKeyFile}
              </button>
              <div className="form-group">
                <label className="form-label">{t.pastePrivateKeyLabel}</label>
                <textarea
                  className="textarea"
                  rows={6}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  value={rawPrivateKey}
                  onChange={(e) => setRawPrivateKey(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-secondary" onClick={() => setImportOpen(false)}>
                {t.cancel}
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy || !rawPrivateKey.trim()}>
                {t.importKey}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Deploy Key Modal */}
      {deployKeyId && (
        <div className="modal-backdrop">
          <div className="modal" style={{ maxWidth: 440 }}>
            <div className="modal-header">
              <span className="modal-title">{t.deployPublicKey}</span>
              <button className="btn btn-ghost btn-icon" onClick={() => setDeployKeyId(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="form-group">
                <label className="form-label">{t.navConnections}</label>
                <select
                  className="select"
                  value={targetProfileId}
                  onChange={(e) => setTargetProfileId(e.target.value)}
                >
                  {sshProfiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label} ({p.username}@{p.host})
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setDeployKeyId(null)}>
                {t.cancel}
              </button>
              <button className="btn btn-primary" disabled={busy} onClick={() => void handleDeploy()}>
                {busy ? t.loading : t.deployPublicKey}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
