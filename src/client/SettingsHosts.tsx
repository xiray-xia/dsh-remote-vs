/**
 * Settings section occupants (`settings.section`, ids `remote-hosts` and
 * `remote-workspaces`): the full host manager plus the binding list/wizard,
 * living in the DSH Settings dialog instead of the Remote tab.
 * The `remote-hosts` page also carries the plugin's two view preferences at the
 * bottom (auto-open the remote workspace, and its share of the frame width) —
 * see `auto-open-remote.ts` for the behaviour they drive.
 * Self-contained: each section fetches its own data so they work without any
 * injected face or sidebar.
 *
 * They also feed the sidebar's shared store after a mutation (see `reload`):
 * the two surfaces list the same hosts/bindings, and a workspace created here
 * used to stay invisible in the Remote tab until the whole page reloaded.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { SettingsSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  REMOTE_VIEW_SETTINGS_DEFAULTS,
  REMOTE_VIEW_WIDTH_MAX,
  REMOTE_VIEW_WIDTH_MIN,
  type RemoteHostSummary,
  type RemoteProxySettingsPatch,
  type RemoteProxySettingsView,
  type RemoteRoutingStatus,
  type RemoteViewSettings,
  type RemoteWorkspaceBinding,
} from '../protocol.ts'
import { RemoteApiError, api } from './api.ts'
import {
  HostsView,
  ProxyFields,
  ProxySectionHeader,
  defaultProxyStateOf,
  proxyFormProblem,
  proxySummary,
  proxyTargetOf,
  type ProxyChipModel,
  type ProxyFormState,
} from './HostsView.tsx'
import { refreshAll as refreshSidebarStore } from './store.tsx'
import { loadViewSettings, saveViewSettings } from './view-settings.ts'
import { WorkspacesView } from './WorkspacesView.tsx'
import { detectLang, makeT } from './i18n.ts'
import { Btn, Notice, Row, hairline, optionStyle, selectStyle } from './ui.tsx'

export function SettingsHostsSection(_props: SettingsSectionOwnerProps): ReactNode {
  const [t] = useState(() => makeT(detectLang()))
  const [hosts, setHosts] = useState<RemoteHostSummary[]>([])
  /** Pre-load placeholder; matches the plugin's default (nforce) until the host answers. */
  const [mode, setMode] = useState<'off' | 'shadow' | 'enforce'>('enforce')
  const [version, setVersion] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  /** View preferences (the page's third block); defaults until the host answers. */
  const [view, setView] = useState<RemoteViewSettings>(() => ({ ...REMOTE_VIEW_SETTINGS_DEFAULTS }))
  /** The width slider's live value while dragging; persisted on release. */
  const [ratio, setRatio] = useState(REMOTE_VIEW_SETTINGS_DEFAULTS.remoteWorkspaceWidthRatio)
  const [viewSaving, setViewSaving] = useState(false)
  /** Profile-wide egress default (the card above the view preferences). */
  const [proxySettings, setProxySettings] = useState<RemoteProxySettingsView | undefined>(undefined)
  const [proxyDraft, setProxyDraft] = useState<ProxyFormState>(() => defaultProxyStateOf(undefined))
  const [proxyOpen, setProxyOpen] = useState(false)
  const [proxySaving, setProxySaving] = useState(false)
  const [proxyError, setProxyError] = useState<string | undefined>(undefined)
  /**
   * First refresh settled (answer or failure). Until then the controls below
   * would edit placeholder defaults while the real first-load answer is still
   * in flight — and that answer used to land afterwards and flip the user's
   * just-saved checkbox/width/mode/egress draft back (S-35).
   */
  const [loaded, setLoaded] = useState(false)
  /** Only the newest refresh may apply; an older overlapping one is dropped whole. */
  const refreshSeqRef = useRef(0)
  /** Bumped when the user saves through a control, so a refresh started earlier cannot re-apply the pre-save answer over it. */
  const viewEditRef = useRef(0)
  const modeEditRef = useRef(0)
  const proxyEditRef = useRef(0)
  const proxyPanelId = useId()
  const proxyGroupName = useId()

  const refresh = useCallback(() => {
    setError(undefined)
    const seq = ++refreshSeqRef.current
    const viewEditsAtStart = viewEditRef.current
    const modeEditsAtStart = modeEditRef.current
    const proxyEditsAtStart = proxyEditRef.current
    // The proxy route is asked SEPARATELY and may fail on its own: an older Host
    // answers 404 there, and that must not blank out the host list or the view
    // preferences of an otherwise working page.
    const loadProxy = api.getProxySettings().then(settings => settings, () => undefined)
    Promise.all([api.getHosts(), api.getWorkspaces(), loadViewSettings(), loadProxy]).then(
      ([rows, w, settings, proxy]) => {
        if (seq !== refreshSeqRef.current) return
        setLoaded(true)
        setHosts(rows)
        if (modeEditRef.current === modeEditsAtStart) setMode(w.mode)
        setVersion(w.version)
        if (viewEditRef.current === viewEditsAtStart && settings !== undefined) {
          setView(settings)
          setRatio(settings.remoteWorkspaceWidthRatio)
        }
        if (proxyEditRef.current === proxyEditsAtStart && proxy !== undefined) {
          setProxySettings(proxy)
          setProxyDraft(defaultProxyStateOf(proxy))
        }
      },
      (e: unknown) => {
        if (seq !== refreshSeqRef.current) return
        setLoaded(true)
        setError(e instanceof RemoteApiError ? e.message : String(e))
      },
    )
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  /**
   * Reload this section AND the sidebar's shared store.
   *
   * Both surfaces list the same data, but this section keeps PRIVATE state (it
   * must work when the Remote tab was never mounted). A host changed here used
   * to stay invisible in the sidebar until the page reloaded — the reverse of
   * why the sidebar is a module singleton. `refreshSidebarStore` is a no-op
   * before the sidebar bootstraps (its ctx is unset), so the standalone path
   * is unchanged.
   */
  const reload = useCallback(() => {
    refresh()
    refreshSidebarStore()
  }, [refresh])

  const changeMode = (next: 'off' | 'shadow' | 'enforce'): void => {
    if (next === mode || saving) return
    modeEditRef.current += 1
    setSaving(true)
    setError(undefined)
    api.setRoutingMode(next).then(
      (live) => {
        // N3: a refresh started while this save was in flight must not apply
        // its pre-save mode after this answer (same guard as view/proxy below).
        modeEditRef.current += 1
        setMode(live)
        refreshSidebarStore()
      },
      (e: unknown) => setError(e instanceof RemoteApiError ? e.message : String(e)),
    ).finally(() => setSaving(false))
  }

  /**
   * Persist one view preference. The module cache behind `saveViewSettings`
   * publishes the answer, so the frame-wide auto-open behaviour sees the new
   * value in this same page (a width save then applies to an open panel).
   */
  const saveView = useCallback((patch: Partial<RemoteViewSettings>): void => {
    viewEditRef.current += 1
    setViewSaving(true)
    setError(undefined)
    saveViewSettings(patch).then(
      (next) => {
        // N3: bump on COMPLETION too, not only at save start: a refresh that
        // started during the PATCH captured the start count, read the old
        // cache, and would otherwise overwrite the just-saved value when its
        // Promise resolved after this answer.
        viewEditRef.current += 1
        setView(next)
        setRatio(next.remoteWorkspaceWidthRatio)
      },
      (e: unknown) => setError(e instanceof RemoteApiError ? e.message : String(e)),
    ).finally(() => setViewSaving(false))
  }, [])

  /** Commit the slider on release/keyboard blur, not on every drag tick. */
  const commitRatio = (): void => {
    if (viewSaving || ratio === view.remoteWorkspaceWidthRatio) return
    saveView({ remoteWorkspaceWidthRatio: ratio })
  }

  /**
   * Persist the profile-wide egress default.
   *
   * Only `target` is sent while the mode is `proxy` — switching to `direct`
   * omits it so the stored endpoint (and its password) survives a flip back, and
   * an empty password box omits the secret rather than clearing it.
   */
  const saveProxyDefault = (): void => {
    const problem = proxyFormProblem(proxyDraft)
    if (problem !== undefined) {
      setProxyError(problem === 'target' ? t('proxy.invalidTarget') : t('proxy.invalidJump'))
      return
    }
    proxyEditRef.current += 1
    setProxySaving(true)
    setProxyError(undefined)
    const patch: RemoteProxySettingsPatch = proxyDraft.mode === 'proxy'
      ? { defaultMode: 'proxy', target: proxyTargetOf(proxyDraft) }
      : { defaultMode: 'direct' }
    api.patchProxySettings(patch).then(
      (next) => {
        proxyEditRef.current += 1
        setProxySettings(next)
        setProxyDraft(defaultProxyStateOf(next))
      },
      (e: unknown) => setProxyError(
        t('proxy.saveFailed').replace('{message}', e instanceof RemoteApiError ? e.message : String(e)),
      ),
    ).finally(() => setProxySaving(false))
  }

  // The collapsed chip reuses the form's own sentence, so the two surfaces can
  // never disagree about how the route is WORDED — but it reads the STORED answer,
  // not the draft: a chip that followed unsaved radio clicks would claim a route
  // that is not in effect (the panel is where the pending edit belongs).
  const proxyDefaultSummary = proxySummary(t, defaultProxyStateOf(proxySettings), undefined)
  const proxyChip: ProxyChipModel = {
    mode: proxyDraft.mode,
    label: proxyDefaultSummary,
    title: t('proxy.chipTitle').replace('{summary}', proxyDefaultSummary),
    problem: false,
  }

  return (
    <div style={{ padding: '4px 2px', fontSize: 13, lineHeight: 1.5 }}>
      <div style={{ ...hairline, borderTop: 'none', borderBottom: '1px solid rgba(127,127,127,.25)', marginBottom: 10, paddingBottom: 8 }}>
        <Row>
          <span style={{ fontSize: 12, opacity: 0.75 }}>{t('route.mode')}</span>
          <select
            className="rvs-dropdown"
            value={mode}
            disabled={saving || !loaded}
            onChange={(e) => changeMode(e.target.value as 'off' | 'shadow' | 'enforce')}
            style={{ ...selectStyle, opacity: saving ? 0.5 : 1 }}
          >
            <option value="off" style={optionStyle}>{t('route.off')}</option>
            <option value="shadow" style={optionStyle}>{t('route.shadow')}</option>
            <option value="enforce" style={optionStyle}>{t('route.enforce')}</option>
          </select>
          {saving && <span style={{ fontSize: 12, opacity: 0.6 }}>{t('route.saving')}</span>}
          {version !== '' && (
            <span style={{ marginLeft: 'auto', fontSize: 11, opacity: 0.6 }}>
              {t('plugin.version')}: <code>v{version}</code>
            </span>
          )}
          <a
            href="https://github.com/xiray-xia/dsh-remote-vs"
            target="_blank"
            rel="noreferrer"
            title={t('plugin.githubStar')}
            aria-label={t('plugin.githubStar')}
            style={{ marginLeft: version !== '' ? 8 : 'auto', display: 'inline-flex', opacity: 0.8, lineHeight: 0 }}
          >
            <svg width="16" height="16" viewBox="0 0 128 128" aria-hidden="true"><path d="M56.7937 84.9688C44.4187 83.4688 35.7 74.5625 35.7 63.0313C35.7 58.3438 37.3875 53.2813 40.2 49.9063C38.9812 46.8125 39.1687 40.25 40.575 37.5313C44.325 37.0625 49.3875 39.0313 52.3875 41.75C55.95 40.625 59.7 40.0625 64.2937 40.0625C68.8875 40.0625 72.6375 40.625 76.0125 41.6563C78.9187 39.0313 84.075 37.0625 87.825 37.5313C89.1375 40.0625 89.325 46.625 88.1062 49.8125C91.1062 53.375 92.7 58.1563 92.7 63.0313C92.7 74.5625 83.9812 83.2813 71.4187 84.875C74.6062 86.9375 76.7625 91.4375 76.7625 96.5938L76.7625 106.344C76.7625 109.156 79.1062 110.75 81.9187 109.625C98.8875 103.156 112.2 86.1875 112.2 65.1875C112.2 38.6563 90.6375 17 64.1062 17C37.575 17 16.2 38.6562 16.2 65.1875C16.2 86 29.4187 103.25 47.2312 109.719C49.7625 110.656 52.2 108.969 52.2 106.438L52.2 98.9375C50.8875 99.5 49.2 99.875 47.7 99.875C41.5125 99.875 37.8562 96.5 35.2312 90.2188C34.2 87.6875 33.075 86.1875 30.9187 85.9063C29.7937 85.8125 29.4187 85.3438 29.4187 84.7813C29.4187 83.6563 31.2937 82.8125 33.1687 82.8125C35.8875 82.8125 38.2312 84.5 40.6687 87.9688C42.5437 90.6875 44.5125 91.9063 46.8562 91.9063C49.2 91.9063 50.7 91.0625 52.8562 88.9063C54.45 87.3125 55.6687 85.9063 56.7937 84.9688Z" fill="currentColor" /></svg>
          </a>
        </Row>
        <div style={{ fontSize: 11, opacity: 0.6, marginTop: 4 }}>{t('route.hint')}</div>
      </div>
      {error !== undefined && <Notice kind="error">{error}</Notice>}
      <HostsView t={t} hosts={hosts} proxyDefault={proxySettings} onChanged={reload} />
      <div style={{ ...hairline, marginTop: 12, paddingTop: 10 }}>
        <ProxySectionHeader
          open={proxyOpen}
          label={t('proxy.default.title')}
          expandLabel={t('proxy.expand')}
          collapseLabel={t('proxy.collapse')}
          chip={proxyChip}
          controls={proxyPanelId}
          onToggle={() => setProxyOpen(!proxyOpen)}
        />
        <div id={proxyPanelId} hidden={!proxyOpen} className="rvs-proxy-panel">
          <Row>
            <label style={{ marginRight: 10, opacity: proxySaving ? 0.5 : 1 }}>
              <input
                type="radio"
                name={proxyGroupName}
                checked={proxyDraft.mode === 'direct'}
                disabled={proxySaving || !loaded}
                onChange={() => { setProxyDraft({ ...proxyDraft, mode: 'direct' }); setProxyError(undefined) }}
              />{' '}{t('proxy.mode.direct')}
            </label>
            <label style={{ opacity: proxySaving ? 0.5 : 1 }}>
              <input
                type="radio"
                name={proxyGroupName}
                checked={proxyDraft.mode === 'proxy'}
                disabled={proxySaving || !loaded}
                onChange={() => { setProxyDraft({ ...proxyDraft, mode: 'proxy' }); setProxyError(undefined) }}
              />{' '}{t('proxy.mode.proxy')}
            </label>
          </Row>
          {proxyDraft.mode === 'proxy' && (
            <ProxyFields
              t={t}
              state={proxyDraft}
              onChange={(next) => { setProxyDraft(next); setProxyError(undefined) }}
              /**
               * Same rule as the host form: "leave it empty to keep it" only
               * holds while the endpoint still matches the stored one.
               */
              storedPassword={proxySettings?.target?.hasPassword === true
                && proxyDraft.kind === proxySettings.target.kind
                && proxyDraft.host.trim() === proxySettings.target.host
                && proxyDraft.port.trim() === String(proxySettings.target.port)
                && proxyDraft.username.trim() === (proxySettings.target.username ?? '')}
              disabled={proxySaving || !loaded}
            />
          )}
          <div style={{ fontSize: 11, opacity: 0.6, marginBottom: 8 }}>{t('proxy.default.hint')}</div>
          <Row>
            <Btn kind="primary" onClick={saveProxyDefault} disabled={proxySaving || !loaded}>
              {proxySaving ? t('proxy.saving') : t('proxy.save')}
            </Btn>
          </Row>
          {proxyError !== undefined && <Notice kind="error">{proxyError}</Notice>}
        </div>
      </div>
      <div style={{ ...hairline, marginTop: 12, paddingTop: 10 }}>
        <div style={{ fontSize: 12, opacity: 0.75, marginBottom: 6 }}>{t('viewSettings.title')}</div>
        <Row>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: viewSaving ? 0.5 : 1 }}>
            <input
              type="checkbox"
              checked={view.autoOpenRemoteWorkspace}
              disabled={viewSaving || !loaded}
              onChange={(e) => saveView({ autoOpenRemoteWorkspace: e.target.checked })}
            />
            {t('viewSettings.autoOpen')}
          </label>
          {viewSaving && <span style={{ fontSize: 12, opacity: 0.6 }}>{t('route.saving')}</span>}
        </Row>
        <div style={{ fontSize: 11, opacity: 0.6, marginTop: 4 }}>{t('viewSettings.autoOpenHint')}</div>
        <Row>
          <span style={{ fontSize: 12, opacity: 0.75 }}>{t('viewSettings.width')}</span>
          <input
            type="range"
            min={REMOTE_VIEW_WIDTH_MIN}
            max={REMOTE_VIEW_WIDTH_MAX}
            step={0.05}
            value={ratio}
            disabled={viewSaving || !loaded}
            onChange={(e) => setRatio(Number(e.target.value))}
            onPointerUp={commitRatio}
            onKeyUp={commitRatio}
            onBlur={commitRatio}
            style={{ width: 180, accentColor: 'inherit', opacity: viewSaving ? 0.5 : 1 }}
          />
          <span style={{ fontSize: 12, opacity: 0.75 }}>{Math.round(ratio * 100)}%</span>
        </Row>
        <div style={{ fontSize: 11, opacity: 0.6, marginTop: 4 }}>{t('viewSettings.widthHint')}</div>
      </div>
    </div>
  )
}

export function SettingsWorkspacesSection(_props: SettingsSectionOwnerProps): ReactNode {
  const [t] = useState(() => makeT(detectLang()))
  const [hosts, setHosts] = useState<RemoteHostSummary[]>([])
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceBinding[]>([])
  const [routing, setRouting] = useState<RemoteRoutingStatus>({ mode: 'off', aliasPaths: {}, tombstones: [] })
  const [error, setError] = useState<string | undefined>(undefined)

  // D9-N7: skip while a read is in flight, and drop a reply that a newer
  // refresh has already superseded (seq guard) instead of writing stale rows.
  const seqRef = useRef(0)
  const refreshInFlightRef = useRef(false)
  const refresh = useCallback((): Promise<void> => {
    if (refreshInFlightRef.current) return Promise.resolve()
    refreshInFlightRef.current = true
    const issued = ++seqRef.current
    setError(undefined)
    return Promise.all([api.getHosts(), api.getWorkspaces()]).then(
      ([h, w]) => {
        if (issued !== seqRef.current) return
        setHosts(h)
        setWorkspaces(w.workspaces)
        setRouting({ mode: w.mode, aliasPaths: w.aliasPaths, tombstones: w.tombstones })
      },
      (e: unknown) => {
        if (issued !== seqRef.current) return
        setError(e instanceof RemoteApiError ? e.message : String(e))
      },
    ).finally(() => {
      if (issued === seqRef.current) refreshInFlightRef.current = false
    })
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  /** Same cross-surface sync as the hosts section: see the note there. */
  const reload = useCallback((): Promise<void> => {
    void refreshSidebarStore()
    return refresh()
  }, [refresh])

  return (
    <div style={{ padding: '4px 2px', fontSize: 13, lineHeight: 1.5 }}>
      {error !== undefined && <Notice kind="error">{error}</Notice>}
      <WorkspacesView t={t} hosts={hosts} workspaces={workspaces} routing={routing} onChanged={reload} />
    </div>
  )
}
