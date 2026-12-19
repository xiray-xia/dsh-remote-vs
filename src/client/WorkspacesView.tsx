/**
 * Workspaces view: bindings list + the shared new-remote-workspace wizard.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { RemoteHostSummary, RemoteRoutingStatus, RemoteWorkspaceBinding } from '../protocol.ts'
import { RemoteApiError, api } from './api.ts'
import { WorkspaceWizard } from './WorkspaceWizard.tsx'
import { Btn, Notice, Row, hairline } from './ui.tsx'
import { confirmDialog } from './vsc/kit.tsx'

function err(e: unknown): string {
  return e instanceof RemoteApiError ? e.message : String(e)
}

export function WorkspacesView(props: {
  t: (k: string) => string
  hosts: RemoteHostSummary[]
  workspaces: RemoteWorkspaceBinding[]
  routing: RemoteRoutingStatus
  onChanged: () => void | Promise<void>
  /** False while the panel is off screen: the live poll below only runs on screen. */
  visible?: boolean
  /** Open the files view for a binding; omitted where no files view exists (settings section hides the button). */
  onOpenFiles?: (workspaceId: string) => void
}): ReactNode {
  const t = props.t
  const [wizard, setWizard] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState<string | undefined>(undefined)
  /**
   * Keep the list live without asking the user to close and reopen the panel.
   *
   * Two changes happen OUTSIDE this panel and used to stay invisible until a
   * page reload: another window creating a binding, and the user deleting a
   * workspace in DSH's own sidebar (which the Host turns into an unbind). The
   * store is module state bootstrapped once, so a light poll while this panel is
   * actually on screen is the cheap, reliable way to follow both.
   */
  const changedRef = useRef(props.onChanged)
  changedRef.current = props.onChanged
  const visible = props.visible !== false
  // D9-N7: in-flight latch — a slow read (>2.5s) must not stack overlapping
  // refreshes (and let an older reply land after a newer one).
  const inFlightRef = useRef(false)
  useEffect(() => {
    if (!visible) return
    const tick = (): void => {
      if (inFlightRef.current) return
      inFlightRef.current = true
      // Deferred call: a synchronously throwing onChanged becomes a rejected
      // promise (handled below) instead of escaping with the latch stuck on.
      void Promise.resolve().then(() => changedRef.current()).then(
        () => { inFlightRef.current = false },
        () => { inFlightRef.current = false },
      )
    }
    tick()
    const timer = window.setInterval(tick, 2500)
    return () => { window.clearInterval(timer); inFlightRef.current = false }
  }, [visible])

  /**
   * Unbind one workspace, after a confirmation.
   *
   * This used to fire on a single click while deleting a HOST (the other
   * destructive action on this screen) asks first; the binding removal also
   * writes a fail-closed tombstone, so a stray click is not losslessly undone.
   */
  const remove = async (workspace: RemoteWorkspaceBinding): Promise<void> => {
    const ok = await confirmDialog({
      title: t('ws.unbindTitle'),
      text: t('ws.unbindConfirm').replace('{name}', workspace.name),
      danger: true,
      okText: t('ws.delete'),
      cancelText: t('common.cancel'),
    })
    if (!ok) return
    setBusy(workspace.id)
    api.deleteWorkspace(workspace.id).then(
      () => { setBusy(undefined); setNotice(t('ws.removed')); setError(undefined); props.onChanged() },
      (e: unknown) => { setBusy(undefined); setError(err(e)); setNotice(undefined) },
    )
  }

  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
      <Row>
        <strong style={{ fontSize: 14 }}>{t('ws.title')}</strong>
        <span style={{ flex: 1 }} />
        <Btn
          kind="primary"
          onClick={() => { setWizard(!wizard); setNotice(undefined); setError(undefined) }}
          disabled={props.hosts.length === 0}
          title={props.hosts.length === 0 ? t('ws.empty') : undefined}
        >
          {t('ws.new')}
        </Btn>
      </Row>
      <div style={{ fontSize: 12, opacity: 0.75, marginTop: 6 }}>
        {t('route.mode')}: <code>{props.routing.mode}</code>
        {props.routing.tombstones.length > 0 && (
          <span> · {t('route.tombstones')}: {props.routing.tombstones.length}</span>
        )}
      </div>
      {notice !== undefined && <Notice kind="info">{notice}</Notice>}
      {error !== undefined && <Notice kind="error">{error}</Notice>}
      {props.workspaces.length === 0 && !wizard && (
        <div style={{ opacity: 0.7, marginTop: 10 }}>{t('ws.empty')}</div>
      )}
      {props.workspaces.map((w) => (
        <div key={w.id} style={{ ...hairline, marginTop: 10, paddingTop: 8 }}>
          <Row>
            <strong>{w.name}</strong>
            <code style={{ fontSize: 12, opacity: 0.8 }}>{w.alias}:{w.remotePath}</code>
          </Row>
          {props.routing.aliasPaths[w.id] !== undefined && (
            <div style={{ fontSize: 12, opacity: 0.6, marginTop: 2 }} title={t('route.aliasPath')}>
              → {props.routing.aliasPaths[w.id]}
            </div>
          )}
          <div style={{ marginTop: 6 }}>
            <Row>
              {props.onOpenFiles !== undefined && (
                <Btn kind="primary" onClick={() => props.onOpenFiles?.(w.id)}>{t('ws.open')}</Btn>
              )}
              <Btn kind="danger" onClick={() => { void remove(w) }} disabled={busy !== undefined}>{t('ws.delete')}</Btn>
            </Row>
          </div>
        </div>
      ))}
      {wizard && (
        <WorkspaceWizard
          t={t}
          hosts={props.hosts}
          onDone={() => { setWizard(false); setNotice(t('ws.saved')); setError(undefined); props.onChanged() }}
          onCancel={() => setWizard(false)}
        />
      )}
    </div>
  )
}
