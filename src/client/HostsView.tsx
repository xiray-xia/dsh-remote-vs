/**
 * Hosts view: list + add/edit form + test + key bootstrap + push + import.
 *
 * The form also owns the host's 「网络出口」 (egress: proxy / jump host) block.
 * It is COLLAPSED by default, because most hosts go out directly and a wall of
 * empty proxy fields reads as "you must fill this in"; the collapsed row still
 * carries a read-only chip with the resulting route, so the answer to "how does
 * this host get out" never needs a click. The profile-wide default that
 * `跟随默认` resolves to lives in Settings (`SettingsHosts.tsx`).
 */
import { useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  RemoteDeployState,
  RemoteHostKeyIssue,
  RemoteHostProxySetting,
  RemoteHostProxyView,
  RemoteHostSummary,
  RemoteProxyMode,
  RemoteProxySetting,
  RemoteProxySettingsView,
} from '../protocol.ts'
import { RemoteApiError, api, type HostForm } from './api.ts'
import { DoctorPanel } from './DoctorPanel.tsx'
import { Btn, Field, Notice, Row, hairline, inputStyle, selectStyle } from './ui.tsx'
import { confirmDialog } from './vsc/kit.tsx'

/** The translator shape this plugin's views pass around. */
type TFn = (key: string) => string

function err(e: unknown): string {
  return e instanceof RemoteApiError ? e.message : String(e)
}

type HostRowStatusTone = 'ok' | 'error'

interface HostRowStatus {
  tone: HostRowStatusTone
  text: string
}

/**
 * Latest outcome of a host-scoped action, rendered INSIDE that host's card.
 *
 * The host list scrolls inside the Settings dialog; with many hosts, earlier
 * feedback lived only in a banner above the list, so testing a row near the
 * bottom meant scrolling back up to read the answer. Each host keeps its own
 * last result now, placed just above its action buttons (in the ring of the
 * button just pressed) so a single click shows the result in view and every
 * row reports its own state after a batch run.
 *
 * Tones carry both a color and a glyph (and the wording itself says what
 * happened), so the result never relies on color alone; errors keep role
 * "alert" and successful results are polite "status" announcements.
 */
function HostRowFeedback(props: { status: HostRowStatus | undefined }): ReactNode {
  const status = props.status
  if (status === undefined) return null
  return (
    <div
      className={`rvs-host-status ${status.tone}`}
      data-tone={status.tone}
      role={status.tone === 'error' ? 'alert' : 'status'}
    >
      <span className="rvs-host-status-icon" aria-hidden="true">{status.tone === 'ok' ? '✓' : '!'}</span>
      <span className="rvs-host-status-text">{status.text}</span>
    </div>
  )
}

/** Short word for a proxy flavour, as the chips print it. */
function shortKind(t: TFn, kind: 'http' | 'socks5'): string {
  return kind === 'http' ? t('proxy.shortHttp') : t('proxy.shortSocks5')
}

/** alias → last successful test time (ms), persisted across sessions. */
const HOST_LAST_TEST_KEY = 'dsh-remote-vs.hostLastTest'

type HostSortMode = 'default' | 'name' | 'recent'

function readHostLastTest(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(HOST_LAST_TEST_KEY) ?? 'null')
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const table: Record<string, number> = {}
    for (const [alias, at] of Object.entries(parsed)) {
      if (typeof at === 'number' && Number.isFinite(at)) table[alias] = at
    }
    return table
  } catch {
    return {}
  }
}

function writeHostLastTest(table: Record<string, number>): void {
  try {
    localStorage.setItem(HOST_LAST_TEST_KEY, JSON.stringify(table))
  } catch {
    // Private mode: recent-use ordering lasts this session only.
  }
}

/** Everything the egress controls edit, as form strings. */
export interface ProxyFormState {
  mode: RemoteProxyMode
  kind: 'http' | 'socks5'
  host: string
  port: string
  username: string
  password: string
  viaAlias: string
}

/** A blank draft: `跟随默认`, HTTP, no address (i.e. a fresh host). */
export function emptyProxyState(): ProxyFormState {
  return { mode: 'inherit', kind: 'http', host: '', port: '', username: '', password: '', viaAlias: '' }
}

/**
 * Seed the controls from a stored (secret-free) host view.
 *
 * The password box stays EMPTY on purpose: the Host never echoes it back, and
 * `proxySettingOf` expresses "keep the stored one" by omitting the field, so an
 * untouched box cannot overwrite a working credential with an empty string.
 */
export function proxyStateOf(view: RemoteHostProxyView | undefined): ProxyFormState {
  const state = emptyProxyState()
  if (view === undefined) return state
  state.mode = view.mode
  state.viaAlias = view.jumpVia ?? ''
  if (view.target !== undefined) {
    state.kind = view.target.kind
    state.host = view.target.host
    state.port = String(view.target.port)
    state.username = view.target.username ?? ''
  }
  return state
}

/** The profile default as a draft (it only knows `direct` / `proxy`). */
export function defaultProxyStateOf(view: RemoteProxySettingsView | undefined): ProxyFormState {
  const state = emptyProxyState()
  state.mode = view === undefined ? 'direct' : view.defaultMode
  if (view?.target !== undefined) {
    state.kind = view.target.kind
    state.host = view.target.host
    state.port = String(view.target.port)
    state.username = view.target.username ?? ''
  }
  return state
}

/**
 * The endpoint half of a proxy decision.
 *
 * An empty password is OMITTED (not sent as `''`): that is the contract for
 * "keep the stored secret", and it is the only reason the browser never has to
 * see the password at all.
 */
export function proxyTargetOf(state: ProxyFormState): RemoteProxySetting {
  const parsed = Number.parseInt(state.port, 10)
  const username = state.username.trim()
  return {
    kind: state.kind,
    host: state.host.trim(),
    port: Number.isInteger(parsed) ? parsed : 0,
    ...(username === '' ? {} : { username }),
    ...(state.password === '' ? {} : { password: state.password }),
  }
}

/**
 * The `proxy` field for one save, or `undefined` when it must be left out.
 *
 * `undefined` is the BACKWARD-COMPATIBLE answer: an old Host ignores the field,
 * and on create an absent value simply inherits the profile default. An UPDATE
 * that switches back to `跟随默认` is the one case an explicit
 * `{ mode: 'inherit' }` has to be sent, or the stored proxy would never clear.
 */
export function proxySettingOf(state: ProxyFormState): RemoteHostProxySetting | undefined {
  if (state.mode === 'inherit') return undefined
  if (state.mode === 'direct') return { mode: 'direct' }
  if (state.mode === 'jump') return { mode: 'jump', jump: { viaAlias: state.viaAlias.trim() } }
  return { mode: 'proxy', proxy: proxyTargetOf(state) }
}

/**
 * What stops a save: an unusable proxy endpoint, or no jump host picked.
 *
 * `jumpChoices` is the list of aliases the save can legally name (every stored
 * host except the one being edited). A stored jump host that has since been
 * deleted is NOT saveable — the Host refuses a `viaAlias` it does not know — so
 * the form has to say that in the user's language instead of forwarding a raw
 * `unknown host alias` rejection for a field nobody touched.
 */
export function proxyFormProblem(
  state: ProxyFormState,
  jumpChoices?: string[],
): 'target' | 'jump' | 'jumpGone' | undefined {
  if (state.mode === 'proxy') {
    const parsed = Number.parseInt(state.port, 10)
    if (state.host.trim() === '' || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return 'target'
  }
  if (state.mode === 'jump') {
    const alias = state.viaAlias.trim()
    if (alias === '') return 'jump'
    if (jumpChoices !== undefined && !jumpChoices.includes(alias)) return 'jumpGone'
  }
  return undefined
}

/**
 * One line saying where traffic goes — the collapsed chip's text.
 *
 * `跟随默认` is resolved against the profile default when it is known: the whole
 * point of showing the chip while collapsed is that "follow the default" alone
 * does not tell the user whether that means direct or a proxy. An unknown
 * default (a Host without the route, or a failed read) degrades to the bare
 * phrase rather than guessing "direct".
 */
export function proxySummary(t: TFn, state: ProxyFormState, fallback: RemoteProxySettingsView | undefined): string {
  if (state.mode === 'direct') return t('proxy.summaryDirect')
  if (state.mode === 'proxy') {
    const host = state.host.trim()
    const port = state.port.trim()
    if (host === '' || port === '') return t('proxy.chipProxy')
    return t('proxy.summaryProxy')
      .replace('{kind}', shortKind(t, state.kind))
      .replace('{host}', host)
      .replace('{port}', port)
  }
  if (state.mode === 'jump') {
    const alias = state.viaAlias.trim()
    return alias === '' ? t('proxy.mode.jump') : t('proxy.summaryJump').replace('{alias}', alias)
  }
  const target = fallback?.target
  if (fallback === undefined || (fallback.defaultMode === 'proxy' && target === undefined)) {
    return t('proxy.chipInherit')
  }
  if (fallback.defaultMode === 'direct') return t('proxy.summaryInheritDirect')
  return t('proxy.summaryInheritProxy')
    .replace('{kind}', shortKind(t, target?.kind ?? 'http'))
    .replace('{host}', target?.host ?? '')
    .replace('{port}', String(target?.port ?? ''))
}

/** One rendered chip: its word, its hover text, and whether it is a problem. */
export interface ProxyChipModel {
  mode: RemoteProxyMode
  label: string
  title: string
  problem: boolean
}

/**
 * The host ROW's chip: which way this host leaves the machine.
 *
 * Deliberately shorter than the form's summary (`代理`, not `经 HTTP 代理 h:p`) —
 * a list row has one line of room and the full route is the `title`. A refused
 * setting keeps its chip text and switches to the error colour, because the row
 * still has to say what was configured; `problem` explains why it cannot work.
 *
 * `fallback` is the profile-wide default, so a `跟随默认` row resolves to what it
 * actually does (the form's chip already does) — without it the row would say
 * "follow default" while the same host's form says "follow default (via …)". An
 * unknown default degrades to the bare phrase rather than guessing "direct".
 */
export function proxyChipOf(t: TFn, view: RemoteHostProxyView, fallback?: RemoteProxySettingsView): ProxyChipModel {
  const state = proxyStateOf(view)
  const summary = proxySummary(t, state, fallback)
  const label = view.mode === 'jump'
    ? (view.jumpVia === undefined ? t('proxy.mode.jump') : t('proxy.chipJump').replace('{alias}', view.jumpVia))
    : summary
  return {
    mode: view.mode,
    label,
    title: view.problem ?? t('proxy.chipTitle').replace('{summary}', summary),
    problem: view.problem !== undefined,
  }
}

/** Read-only route chip (secondary outline, never a status colour). */
export function ProxyChip(props: { chip: ProxyChipModel }): ReactNode {
  const chip = props.chip
  return (
    <span
      className={chip.problem ? 'rvs-proxy-chip is-error' : 'rvs-proxy-chip'}
      data-proxy-mode={chip.mode}
      {...(chip.problem ? { 'data-proxy-problem': '1' } : {})}
      title={chip.title}
    >
      {chip.label}
    </span>
  )
}

/**
 * Collapsible section header: a real `<button>` with `aria-expanded`.
 *
 * A `<details>` element was refused on purpose: its summary marker cannot be
 * restyled without vendor pseudo-elements and it gives no place for the chip.
 * A native button keeps Enter/Space, focus and the announced state for free.
 */
export function ProxySectionHeader(props: {
  open: boolean
  label: string
  expandLabel: string
  collapseLabel: string
  chip: ProxyChipModel
  controls: string
  onToggle: () => void
}): ReactNode {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: props.open ? 8 : 4 }}>
      <button
        type="button"
        className="rvs-proxy-toggle"
        aria-expanded={props.open}
        aria-controls={props.controls}
        title={props.open ? props.collapseLabel : props.expandLabel}
        onClick={props.onToggle}
      >
        <span className="rvs-proxy-caret" aria-hidden="true">▸</span>
        <span style={{ fontSize: 12, opacity: 0.75 }}>{props.label}</span>
      </button>
      <span style={{ flex: 1 }} />
      <ProxyChip chip={props.chip} />
    </div>
  )
}

/**
 * The endpoint controls, shared by the per-host form and the profile default.
 *
 * Password semantics are identical in both places: `storedPassword` only
 * switches the placeholder, and an empty box is omitted from the payload.
 */
export function ProxyFields(props: {
  t: TFn
  state: ProxyFormState
  onChange: (next: ProxyFormState) => void
  storedPassword: boolean
  disabled?: boolean
}): ReactNode {
  const t = props.t
  const state = props.state
  const set = (patch: Partial<ProxyFormState>): void => props.onChange({ ...state, ...patch })
  const disabled = props.disabled === true
  return (
    <>
      <div style={{ display: 'flex', gap: 8 }}>
        <div style={{ flex: 1.1 }}>
          <Field label={t('proxy.kind')}>
            <select
              className="rvs-dropdown"
              value={state.kind}
              disabled={disabled}
              onChange={(e) => set({ kind: e.target.value === 'socks5' ? 'socks5' : 'http' })}
              style={selectStyle}
            >
              <option value="http">{t('proxy.typeHttp')}</option>
              <option value="socks5">{t('proxy.typeSocks5')}</option>
            </select>
          </Field>
        </div>
        <div style={{ flex: 1.9 }}>
          <Field label={t('proxy.host')}>
            <input
              value={state.host}
              disabled={disabled}
              onChange={(e) => set({ host: e.target.value })}
              placeholder="192.0.2.10"
              style={inputStyle}
            />
          </Field>
        </div>
        <div style={{ flex: 0.8 }}>
          <Field label={t('proxy.port')}>
            <input
              value={state.port}
              disabled={disabled}
              inputMode="numeric"
              onChange={(e) => set({ port: e.target.value })}
              placeholder="3128"
              style={inputStyle}
            />
          </Field>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <div style={{ flex: 1 }}>
          <Field label={t('proxy.username')}>
            <input
              value={state.username}
              disabled={disabled}
              autoComplete="off"
              onChange={(e) => set({ username: e.target.value })}
              style={inputStyle}
            />
          </Field>
        </div>
        <div style={{ flex: 1 }}>
          <Field label={t('proxy.password')}>
            <input
              type="password"
              value={state.password}
              disabled={disabled}
              autoComplete="new-password"
              onChange={(e) => set({ password: e.target.value })}
              placeholder={props.storedPassword ? t('proxy.passwordKeep') : ''}
              style={inputStyle}
            />
          </Field>
        </div>
      </div>
    </>
  )
}

/** The egress block of the host form (collapsed by default). */
function HostProxySection(props: {
  t: TFn
  state: ProxyFormState
  onChange: (next: ProxyFormState) => void
  open: boolean
  onToggle: () => void
  proxyDefault: RemoteProxySettingsView | undefined
  hosts: RemoteHostSummary[]
  self: string | undefined
  storedPassword: boolean
  busy: boolean
  error: string | undefined
}): ReactNode {
  const t = props.t
  const state = props.state
  const set = (patch: Partial<ProxyFormState>): void => props.onChange({ ...state, ...patch })
  const panelId = useId()
  const groupName = useId()
  const summary = proxySummary(t, state, props.proxyDefault)
  const chip: ProxyChipModel = {
    mode: state.mode,
    label: summary,
    title: t('proxy.chipTitle').replace('{summary}', summary),
    problem: false,
  }
  // A jump host must be another STORED host: the tunnel rides its pooled SSH
  // connection, and the alias being edited is not a candidate for itself.
  const candidates = props.hosts.filter(host => host.alias !== props.self)
  const missing = state.viaAlias !== '' && !candidates.some(host => host.alias === state.viaAlias)
  return (
    <div style={{ ...hairline, marginTop: 2, paddingTop: 8, marginBottom: 8 }}>
      <ProxySectionHeader
        open={props.open}
        label={t('proxy.title')}
        expandLabel={t('proxy.expand')}
        collapseLabel={t('proxy.collapse')}
        chip={chip}
        controls={panelId}
        onToggle={props.onToggle}
      />
      <div id={panelId} hidden={!props.open} className="rvs-proxy-panel">
        <Row>
          <span style={{ opacity: 0.75, marginRight: 4 }}>{t('proxy.mode')}</span>
          <label style={{ marginRight: 10 }}>
            <input
              type="radio"
              name={groupName}
              checked={state.mode === 'inherit'}
              disabled={props.busy}
              onChange={() => set({ mode: 'inherit' })}
            />{' '}{t('proxy.mode.inherit')}
          </label>
          <label style={{ marginRight: 10 }}>
            <input
              type="radio"
              name={groupName}
              checked={state.mode === 'direct'}
              disabled={props.busy}
              onChange={() => set({ mode: 'direct' })}
            />{' '}{t('proxy.mode.direct')}
          </label>
          <label style={{ marginRight: 10 }}>
            <input
              type="radio"
              name={groupName}
              checked={state.mode === 'proxy'}
              disabled={props.busy}
              onChange={() => set({ mode: 'proxy' })}
            />{' '}{t('proxy.mode.proxy')}
          </label>
          <label>
            <input
              type="radio"
              name={groupName}
              checked={state.mode === 'jump'}
              disabled={props.busy}
              onChange={() => set({ mode: 'jump' })}
            />{' '}{t('proxy.mode.jump')}
          </label>
        </Row>
        {state.mode === 'proxy' && (
          <ProxyFields
            t={t}
            state={state}
            onChange={props.onChange}
            storedPassword={props.storedPassword}
            disabled={props.busy}
          />
        )}
        {state.mode === 'jump' && (
          <>
            <Field label={t('proxy.jumpVia')}>
              <select
                className="rvs-dropdown"
                value={state.viaAlias}
                disabled={props.busy}
                onChange={(e) => set({ viaAlias: e.target.value })}
                style={selectStyle}
              >
                {candidates.length === 0 && <option value="">{t('proxy.jumpNone')}</option>}
                {missing && (
                  <option value={state.viaAlias}>
                    {t('proxy.jumpMissing').replace('{alias}', state.viaAlias)}
                  </option>
                )}
                {candidates.map(host => (
                  <option key={host.alias} value={host.alias}>
                    {host.alias === host.host ? host.alias : `${host.alias} (${host.host})`}
                  </option>
                ))}
              </select>
            </Field>
            <div style={{ fontSize: 11, opacity: 0.6, marginBottom: 8 }}>{t('proxy.jumpHint')}</div>
          </>
        )}
        {props.error !== undefined && <Notice kind="error">{props.error}</Notice>}
      </div>
    </div>
  )
}

function DeployBadge(props: { deploy: RemoteDeployState | undefined; t: TFn }): ReactNode {
  const d = props.deploy
  if (d === undefined || d.status === 'not-deployed') return <span style={{ opacity: 0.6 }}>{props.t('deploy.notDeployed')}</span>
  // Theme tokens, not raw hex: the light scheme needs darker steps of the
  // same hues to stay readable (audit NIT-9). Fallbacks keep the original
  // colours where no `.rvs-root` token scope surrounds this badge.
  const color = d.status === 'failed' ? 'var(--rvs-danger, #e06060)' : d.status === 'ok' ? 'var(--rvs-ok, #7ee2a8)' : 'var(--rvs-git-m, #e8b84b)'
  const label = d.status === 'ok'
    ? props.t('deploy.ok')
    : d.status === 'skipped-same'
      ? props.t('deploy.skipped')
      : props.t('deploy.failed')
  return (
    <span title={d.detail ?? d.artifact} style={{ color }}>
      {label} · {d.artifact}{d.manifestHash !== undefined ? ` ${d.manifestHash.slice(0, 8)}` : ''}
    </span>
  )
}

/**
 * Red row hint for a host-key refusal (audit S-01).
 *
 * `changed` shows BOTH fingerprints (monospace, selectable) and offers the
 * explicit trust action; `corrupt` / `unreadable` are fail-closed store states
 * (S-03) that only explain how to repair the pin — they never offer an accept.
 */
function HostKeyIssueNotice(props: {
  t: TFn
  issue: RemoteHostKeyIssue
  busy: boolean
  trusting: boolean
  onTrust: (issue: Extract<RemoteHostKeyIssue, { kind: 'changed' }>) => void
}): ReactNode {
  const t = props.t
  const issue = props.issue
  if (issue.kind !== 'changed') {
    const corrupt = issue.kind === 'corrupt'
    // Literal t() calls per branch: the i18n gate scans call sites, so a
    // ternary INSIDE t() would make these copied keys look unreferenced.
    const title = corrupt ? t('hostkey.corruptTitle') : t('hostkey.unreadableTitle')
    const hint = corrupt ? t('hostkey.corruptHint') : t('hostkey.unreadableHint')
    return (
      <div className="rvs-hostkey-issue" data-kind={issue.kind} style={{ marginTop: 6 }}>
        <Notice kind="error">
          <strong style={{ color: 'var(--rvs-danger, #e06060)' }}>{title}</strong>
          <div>{hint}</div>
        </Notice>
      </div>
    )
  }
  return (
    <div className="rvs-hostkey-issue" data-kind="changed" style={{ marginTop: 6 }}>
      <Notice kind="error">
        <strong style={{ color: 'var(--rvs-danger, #e06060)' }}>{t('hostkey.changedTitle')}</strong>
        <div>{t('hostkey.changedHint')}</div>
        <div style={{
          margin: '4px 0',
          fontFamily: 'var(--rvs-mono, ui-monospace, SFMono-Regular, Consolas, monospace)',
          fontSize: 12,
          userSelect: 'text',
          wordBreak: 'break-all',
        }}>
          <div data-fingerprint="was">{t('hostkey.was')}: <code>{issue.was}</code></div>
          <div data-fingerprint="now">{t('hostkey.now')}: <code>{issue.now}</code></div>
        </div>
        <Btn kind="danger" onClick={() => props.onTrust(issue)} disabled={props.busy}>
          {props.trusting ? t('hostkey.trusting') : t('hostkey.trust')}
        </Btn>
      </Notice>
    </div>
  )
}

export function HostFormView(props: {
  t: TFn
  initial?: RemoteHostSummary
  busy: boolean
  /** Server-side save refusal, shown beside the save button instead of at the list top. */
  error?: string
  /** Every stored host: the jump-host list (minus the one being edited). */
  hosts: RemoteHostSummary[]
  /** The profile-wide default, so `跟随默认` can be spelled out while collapsed. */
  proxyDefault?: RemoteProxySettingsView
  onSave: (form: HostForm) => void
  onCancel: () => void
}): ReactNode {
  const t = props.t
  const [alias, setAlias] = useState(props.initial?.alias ?? '')
  const [host, setHost] = useState(props.initial?.host ?? '')
  const [port, setPort] = useState(String(props.initial?.port ?? 22))
  const [user, setUser] = useState(props.initial?.user ?? '')
  const [kind, setKind] = useState<'key' | 'password'>(props.initial?.auth ?? 'key')
  const [keyPath, setKeyPath] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [password, setPassword] = useState('')
  const [description, setDescription] = useState(props.initial?.description ?? '')
  const [proxy, setProxy] = useState<ProxyFormState>(() => proxyStateOf(props.initial?.proxy))
  /** Collapsed by default: most hosts go out directly, and the chip says so. */
  const [proxyOpen, setProxyOpen] = useState(false)
  const [proxyError, setProxyError] = useState<string | undefined>(undefined)
  const [portError, setPortError] = useState<string | undefined>(undefined)
  const authGroupName = useId()
  /**
   * "Leave it empty to keep it" is only true while the endpoint is UNCHANGED.
   *
   * The Host keeps a stored proxy password only when kind/host/port/username all
   * still match (a new endpoint must not inherit the old secret), so a bare
   * `hasPassword` would promise something an edited port silently breaks. The
   * placeholder is therefore decided against the draft, not the stored view.
   */
  const storedTarget = props.initial?.proxy?.target
  const storedPassword = storedTarget?.hasPassword === true
    && proxy.mode === 'proxy'
    && proxy.kind === storedTarget.kind
    && proxy.host.trim() === storedTarget.host
    && proxy.port.trim() === String(storedTarget.port)
    && proxy.username.trim() === (storedTarget.username ?? '')
  /** Aliases a jump setting may legally name (the Host refuses anything else). */
  const jumpChoices = props.hosts.filter(entry => entry.alias !== props.initial?.alias).map(entry => entry.alias)

  const save = (): void => {
    // D9-N4: an unparsable/out-of-range port must not silently become 22
    // (parseInt also swallowed trailing junk like `2222abc`). Reject here.
    const portText = port.trim()
    const portNum = /^\d+$/.test(portText) ? Number(portText) : NaN
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setPortError(t('form.invalidPort'))
      return
    }
    setPortError(undefined)
    const problem = proxyFormProblem(proxy, jumpChoices)
    if (problem !== undefined) {
      // Show the message next to the fields it is about, and open the section so
      // it cannot be hidden behind a collapsed header.
      setProxyError(
        problem === 'target'
          ? t('proxy.invalidTarget')
          : problem === 'jump'
            ? t('proxy.invalidJump')
            : t('proxy.jumpGone').replace('{alias}', proxy.viaAlias.trim()),
      )
      setProxyOpen(true)
      return
    }
    setProxyError(undefined)
    const setting = proxySettingOf(proxy)
    const form: HostForm = {
      alias: alias.trim(),
      host: host.trim(),
      port: portNum,
      user: user.trim(),
      auth: kind === 'key'
        ? {
            kind: 'key',
            keyPath: keyPath.trim(),
            ...(passphrase !== '' ? { passphrase } : {}),
          }
        : { kind: 'password', password },
      // D9-N1: always send (possibly '') so a cleared description actually clears;
      // omitting it made the server keep the old value (`?? current`).
      description: description.trim(),
      ...(setting === undefined ? {} : { proxy: setting }),
    }
    props.onSave(form)
  }

  return (
    <div style={{ ...hairline, marginTop: 10, paddingTop: 10 }}>
      <Field label={t('form.alias')}>
        <input
          value={alias}
          disabled={props.initial !== undefined || props.busy}
          onChange={(e) => setAlias(e.target.value)}
          placeholder="prod-web-1"
          style={inputStyle}
        />
      </Field>
      <div style={{ display: 'flex', gap: 8 }}>
        <div style={{ flex: 2 }}>
          <Field label={t('form.host')}>
            <input value={host} disabled={props.busy} onChange={(e) => setHost(e.target.value)} placeholder="192.0.2.10" style={inputStyle} />
          </Field>
        </div>
        <div style={{ flex: 1 }}>
          <Field label={t('form.port')}>
            <input value={port} disabled={props.busy} onChange={(e) => { setPort(e.target.value); setPortError(undefined) }} style={inputStyle} />
          </Field>
        </div>
        <div style={{ flex: 1 }}>
          <Field label={t('form.user')}>
            <input value={user} disabled={props.busy} onChange={(e) => setUser(e.target.value)} placeholder="root" style={inputStyle} />
          </Field>
        </div>
      </div>
      <div style={{ marginBottom: 8, fontSize: 12 }}>
        <span style={{ opacity: 0.75, marginRight: 8 }}>{t('form.auth')}</span>
        <label style={{ marginRight: 10 }}>
          <input type="radio" name={authGroupName} checked={kind === 'key'} disabled={props.busy} onChange={() => setKind('key')} /> {t('form.authKey')}
        </label>
        <label>
          <input type="radio" name={authGroupName} checked={kind === 'password'} disabled={props.busy} onChange={() => setKind('password')} /> {t('form.authPassword')}
        </label>
      </div>
      {kind === 'key' ? (
        <>
          <Field label={t('form.keyPath')}>
            <input
              value={keyPath}
              disabled={props.busy}
              onChange={(e) => setKeyPath(e.target.value)}
              placeholder={props.initial?.auth === 'key' ? t('form.unchanged') : 'C:\\Users\\me\\.ssh\\id_ed25519'}
              style={inputStyle}
            />
          </Field>
          <Field label={t('form.passphrase')}>
            <input
              type="password"
              value={passphrase}
              disabled={props.busy}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder={props.initial !== undefined ? t('form.unchangedWhenEmpty') : ''}
              style={inputStyle}
            />
          </Field>
        </>
      ) : (
        <Field label={t('form.password')}>
          <input
            type="password"
            value={password}
            disabled={props.busy}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={props.initial?.auth === 'password' ? t('form.unchangedWhenEmpty') : ''}
            style={inputStyle}
          />
        </Field>
      )}
      <HostProxySection
        t={t}
        state={proxy}
        onChange={(next) => { setProxy(next); setProxyError(undefined) }}
        open={proxyOpen}
        onToggle={() => setProxyOpen(!proxyOpen)}
        proxyDefault={props.proxyDefault}
        hosts={props.hosts}
        self={props.initial?.alias}
        storedPassword={storedPassword}
        busy={props.busy}
        error={proxyError}
      />
      <Field label={t('form.description')}>
        <input value={description} disabled={props.busy} onChange={(e) => setDescription(e.target.value)} style={inputStyle} />
      </Field>
      {portError !== undefined && <Notice kind="error">{portError}</Notice>}
      {props.error !== undefined && <Notice kind="error">{props.error}</Notice>}
      <Row>
        <Btn kind="primary" onClick={save} disabled={props.busy}>{t('hosts.save')}</Btn>
        <Btn onClick={props.onCancel} disabled={props.busy}>{t('hosts.cancel')}</Btn>
      </Row>
    </div>
  )
}

export function HostsView(props: {
  t: TFn
  hosts: RemoteHostSummary[]
  /** Profile-wide egress default, so `跟随默认` chips can be resolved. */
  proxyDefault?: RemoteProxySettingsView
  onChanged: () => void
}): ReactNode {
  const t = props.t
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState<string | undefined>(undefined)
  const [editing, setEditing] = useState<string | 'new' | null>(null)
  /** Save refusal for the open form, shown next to its buttons (not above the list). */
  const [formError, setFormError] = useState<string | undefined>(undefined)
  /** Latest host-scoped outcome per alias; survives the refresh after an action. */
  const [rowStatus, setRowStatus] = useState<Record<string, HostRowStatus>>({})
  /** Alias whose environment report is open; the panel mounts and probes. */
  const [doctor, setDoctor] = useState<string | null>(null)

  /** Tag filter (`undefined` = 全部). Display only — never writes back to `props.hosts`. */
  const [tagFilter, setTagFilter] = useState<string | undefined>(undefined)
  const [sortMode, setSortMode] = useState<HostSortMode>('default')
  /**
   * Recent-use table (alias → last successful test, ms).
   *
   * Fed ONLY by this view's test actions (single + test-all): a connection
   * succeeding elsewhere never reaches this view, and no polling is invented
   * here just to feed a sort — so "recent" honestly means "recently
   * test-proven", not "recently connected". Hosts with no entry sort last.
   */
  const [lastTest, setLastTest] = useState<Record<string, number>>(readHostLastTest)
  const lastTestRef = useRef(lastTest)
  /** Aliases a test-all worker is testing right now (their row button says 测试中…). */
  const [testing, setTesting] = useState<Record<string, boolean>>({})

  const say = (message: string): void => {
    setNotice(message)
    setError(undefined)
  }
  const fail = (e: unknown): void => {
    setError(err(e))
    setNotice(undefined)
  }
  /** List-level banners belong to list-level actions; row actions use their own card. */
  const clearNotice = (): void => {
    setNotice(undefined)
    setError(undefined)
  }
  /** Replace one row's local result (undefined clears it, e.g. while a new action runs). */
  const setRow = (alias: string, status: HostRowStatus | undefined): void => {
    setRowStatus((prev) => {
      if (status === undefined) {
        if (prev[alias] === undefined) return prev
        const next = { ...prev }
        delete next[alias]
        return next
      }
      return { ...prev, [alias]: status }
    })
  }

  /** Record successful tests in the recent-use table (+ persist). */
  const rememberTested = (aliases: string[]): void => {
    if (aliases.length === 0) return
    const at = Date.now()
    const next = { ...lastTestRef.current }
    for (const alias of aliases) next[alias] = at
    lastTestRef.current = next
    setLastTest(next)
    writeHostLastTest(next)
  }

  /**
   * One connectivity test, result as data (never rejects).
   *
   * The shared core of the row button and test-all: the callers own the
   * busy/notice state, this only turns the answer into `{ok, message}`.
   */
  const testOne = async (alias: string): Promise<{ alias: string; ok: boolean; durationMs: number; message: string }> => {
    try {
      const r = await api.testHost(alias)
      return r.ok
        ? { alias, ok: true, durationMs: r.durationMs, message: '' }
        : { alias, ok: false, durationMs: r.durationMs, message: `${alias}: ${r.error ?? t('hosts.unknownError')}` }
    } catch (e) {
      return { alias, ok: false, durationMs: 0, message: `${alias}: ${err(e)}` }
    }
  }

  const runTest = (alias: string): void => {
    clearNotice()
    setRow(alias, undefined)
    setBusy(`test:${alias}`)
    void testOne(alias).then((result) => {
      setBusy(undefined)
      if (result.ok) {
        rememberTested([alias])
        setRow(alias, {
          tone: 'ok',
          text: t('hosts.testOk').replace('{alias}', alias).replace('{ms}', String(result.durationMs)),
        })
      } else {
        setRow(alias, { tone: 'error', text: result.message })
      }
      // A refusal may have recorded (or a match cleared) a host-key issue in the
      // pool; refresh the rows so the was/now hint follows the test result.
      props.onChanged()
    })
  }

  /**
   * Test every host, at most three at a time.
   *
   * Three workers pull aliases off the queue; one host failing (or erroring)
   * never stops the rest. Each row shows 测试中… while its worker holds it
   * (`testing`), all controls stay disabled through the shared `busy` slot,
   * and every row gets its own result as soon as that host answers. The list
   * banner still carries the roll-up (and the failures keep their per-host
   * `alias: …` messages after it). Tests ALL hosts, not just the tag-filtered
   * rows: the filter is a display concern, this button is not.
   */
  const runTestAll = async (): Promise<void> => {
    if (busy !== undefined || props.hosts.length === 0) return
    const queue = props.hosts.map(h => h.alias)
    const total = queue.length
    clearNotice()
    setRowStatus({})
    setBusy('testAll')
    const succeeded: string[] = []
    const failures: string[] = []
    const worker = async (): Promise<void> => {
      for (;;) {
        const alias = queue.shift()
        if (alias === undefined) return
        setTesting(prev => ({ ...prev, [alias]: true }))
        const result = await testOne(alias)
        setTesting(prev => {
          const next = { ...prev }
          delete next[alias]
          return next
        })
        if (result.ok) {
          succeeded.push(alias)
          setRow(alias, {
            tone: 'ok',
            text: t('hosts.testOk').replace('{alias}', alias).replace('{ms}', String(result.durationMs)),
          })
        } else {
          failures.push(result.message)
          setRow(alias, { tone: 'error', text: result.message })
        }
      }
    }
    await Promise.all([worker(), worker(), worker()])
    rememberTested(succeeded)
    setBusy(undefined)
    const summary = t('hosts.testAllSummary').replace('{ok}', String(succeeded.length)).replace('{total}', String(total))
    if (failures.length === 0) say(summary)
    else fail(`${summary}: ${failures.join('; ')}`)
    // Same reason as runTest: let any host-key issue the attempts recorded land
    // on the rows right away.
    props.onChanged()
  }

  const runBootstrap = (alias: string): void => {
    clearNotice()
    setRow(alias, undefined)
    setBusy(`key:${alias}`)
    api.bootstrap(alias).then(
      (r) => {
        setBusy(undefined)
        setRow(alias, { tone: 'ok', text: `${alias}: ${r.detail} → ${r.keyPath}` })
        props.onChanged()
      },
      (e: unknown) => { setBusy(undefined); setRow(alias, { tone: 'error', text: `${alias}: ${err(e)}` }) },
    )
  }

  const runPush = (alias: string): void => {
    clearNotice()
    setRow(alias, undefined)
    setBusy(`push:${alias}`)
    api.deployPush(alias).then(
      (r) => {
        setBusy(undefined)
        setRow(alias, { tone: 'ok', text: `${alias}: ${r.detail}` })
        props.onChanged()
      },
      (e: unknown) => { setBusy(undefined); setRow(alias, { tone: 'error', text: `${alias}: ${err(e)}` }) },
    )
  }

  const runDelete = async (alias: string): Promise<void> => {
    // Themed confirm instead of `window.confirm`: the native one ignores the
    // plugin theme, is not keyboard-trapped with the rest of the UI and cannot
    // mark the action as destructive.
    const ok = await confirmDialog({
      title: t('hosts.confirmDelete'),
      danger: true,
      okText: t('hosts.delete'),
    })
    if (!ok) return
    clearNotice()
    setRow(alias, undefined)
    setBusy(`del:${alias}`)
    api.deleteHost(alias).then(
      () => {
        setBusy(undefined)
        setRow(alias, undefined)
        say(t('hosts.deleted').replace('{alias}', alias))
        props.onChanged()
      },
      (e: unknown) => { setBusy(undefined); setRow(alias, { tone: 'error', text: `${alias}: ${err(e)}` }) },
    )
  }

  /**
   * Trust a changed host key: always ask first (echoing was/now), then POST the
   * exact fingerprint the Host refused. Cancel is a no-op; a failed POST keeps
   * the issue visible and reports the Host's error.
   */
  const runAccept = async (alias: string, issue: Extract<RemoteHostKeyIssue, { kind: 'changed' }>): Promise<void> => {
    const ok = await confirmDialog({
      title: t('hostkey.confirmTitle').replace('{alias}', alias),
      text: t('hostkey.confirmText')
        .replace('{was}', issue.was)
        .replace('{now}', issue.now),
      danger: true,
      okText: t('hostkey.trust'),
      cancelText: t('hosts.cancel'),
    })
    if (!ok) return
    clearNotice()
    setRow(alias, undefined)
    setBusy(`hostkey:${alias}`)
    api.acceptHostKey(alias, issue.now).then(
      () => {
        setBusy(undefined)
        setRow(alias, { tone: 'ok', text: t('hostkey.accepted').replace('{alias}', alias) })
        props.onChanged()
      },
      (e: unknown) => {
        setBusy(undefined)
        setRow(alias, {
          tone: 'error',
          text: t('hostkey.failed').replace('{alias}', alias).replace('{message}', err(e)),
        })
      },
    )
  }

  const runImport = (kind: 'ssh-config' | 'dsh-ssh'): void => {
    clearNotice()
    setBusy(`import:${kind}`)
    const task = kind === 'ssh-config' ? api.importSshConfig() : api.importDshSsh()
    task.then(
      (report) => {
        setBusy(undefined)
        const skipped = report.skipped.map(s => `${s.alias}(${s.reason})`).join('; ')
        say(`${t('hosts.imported').replace('{count}', String(report.imported.length))}${report.imported.length > 0 ? `: ${report.imported.join(', ')}` : ''}${skipped !== '' ? t('hosts.importedSkipped').replace('{list}', skipped) : ''}`)
        props.onChanged()
      },
      (e: unknown) => { setBusy(undefined); fail(e) },
    )
  }

  const saveForm = (form: HostForm): void => {
    const editingAlias = editing === 'new' ? undefined : editing as string
    clearNotice()
    setFormError(undefined)
    setRow(editingAlias ?? form.alias, undefined)
    setBusy('save')
    const stored = editingAlias === undefined ? undefined : props.hosts.find(h => h.alias === editingAlias)?.proxy
    // An omitted `proxy` means "keep what is stored", so switching back to
    // 跟随默认 has to SAY it — but only when there was something to clear: a host
    // that never had a proxy must not start carrying an explicit `inherit`.
    const proxyPatch = form.proxy
      ?? (stored === undefined || stored.mode === 'inherit' ? undefined : { mode: 'inherit' as const })
    const task = editingAlias === undefined
      ? api.createHost(form)
      : api.updateHost(editingAlias, {
        host: form.host,
        port: form.port,
        user: form.user,
        auth: form.auth,
        description: form.description,
        ...(proxyPatch === undefined ? {} : { proxy: proxyPatch }),
      })
    task.then(
      (h) => {
        setBusy(undefined)
        setEditing(null)
        setRow(h.alias, { tone: 'ok', text: t('hosts.saved').replace('{alias}', h.alias) })
        props.onChanged()
      },
      (e: unknown) => { setBusy(undefined); setFormError(err(e)) },
    )
  }

  /** Every tag in use, with how many hosts carry it (alphabetical). */
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const h of props.hosts) {
      for (const tag of new Set(h.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => a.tag.localeCompare(b.tag))
  }, [props.hosts])

  /** The rows on screen: tag filter first, then the chosen ordering. */
  const visibleHosts = useMemo(() => {
    const filtered = tagFilter === undefined ? props.hosts : props.hosts.filter(h => h.tags.includes(tagFilter))
    if (sortMode === 'name') return [...filtered].sort((a, b) => a.alias.localeCompare(b.alias))
    if (sortMode === 'recent') {
      return [...filtered].sort((a, b) => {
        const ta = lastTest[a.alias]
        const tb = lastTest[b.alias]
        if (ta === undefined && tb === undefined) return a.alias.localeCompare(b.alias)
        if (ta === undefined) return 1
        if (tb === undefined) return -1
        if (ta !== tb) return tb - ta
        return a.alias.localeCompare(b.alias)
      })
    }
    return filtered
  }, [props.hosts, tagFilter, sortMode, lastTest])

  const disabled = busy !== undefined

  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
      <Row>
        <strong style={{ fontSize: 14 }}>{t('hosts.title')}</strong>
        <span style={{ flex: 1 }} />
        <Btn onClick={() => { void runTestAll() }} disabled={disabled || props.hosts.length === 0}>
          {busy === 'testAll' ? t('hosts.testingAll') : t('hosts.testAll')}
        </Btn>
        <Btn kind="primary" onClick={() => { setEditing('new'); setFormError(undefined); setNotice(undefined); setError(undefined) }} disabled={disabled || editing !== null}>
          {t('hosts.add')}
        </Btn>
      </Row>
      {props.hosts.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
          <button
            type="button"
            className={`rvs-chip${tagFilter === undefined ? ' primary' : ''}`}
            aria-pressed={tagFilter === undefined}
            onClick={() => { setTagFilter(undefined) }}
          >
            {t('hosts.tagAll')}
          </button>
          {tagCounts.map(({ tag, count }) => (
            <button
              key={tag}
              type="button"
              className={`rvs-chip${tagFilter === tag ? ' primary' : ''}`}
              aria-pressed={tagFilter === tag}
              onClick={() => { setTagFilter(tagFilter === tag ? undefined : tag) }}
            >
              {`${tag} (${count})`}
            </button>
          ))}
          <span style={{ flex: 1 }} />
          <select
            className="rvs-select"
            style={{ flex: 'none', width: 122 }}
            aria-label={t('hosts.sort')}
            value={sortMode}
            onChange={(e) => { setSortMode(e.target.value as HostSortMode) }}
          >
            <option value="default">{t('hosts.sortDefault')}</option>
            <option value="name">{t('hosts.sortName')}</option>
            <option value="recent">{t('hosts.sortRecent')}</option>
          </select>
        </div>
      )}
      <div style={{ marginTop: 8 }}>
        <Row>
          <Btn onClick={() => runImport('ssh-config')} disabled={disabled}>{t('hosts.importSshConfig')}</Btn>
          <Btn onClick={() => runImport('dsh-ssh')} disabled={disabled}>{t('hosts.importDshSsh')}</Btn>
        </Row>
      </div>
      {notice !== undefined && <Notice kind="info">{notice}</Notice>}
      {error !== undefined && <Notice kind="error">{error}</Notice>}
      {props.hosts.length === 0 && editing === null && (
        <div style={{ opacity: 0.7, marginTop: 10 }}>{t('hosts.empty')}</div>
      )}
      {props.hosts.length > 0 && visibleHosts.length === 0 && (
        <div style={{ opacity: 0.7, marginTop: 10 }}>{t('hosts.noTagMatch')}</div>
      )}
      {visibleHosts.map((h) => (
        <div key={h.alias} data-host-row={h.alias} style={{ ...hairline, marginTop: 10, paddingTop: 8 }}>
          <Row>
            <code style={{ fontWeight: 700 }}>{h.alias}</code>
            <code style={{ opacity: 0.75 }}>{h.user}@{h.host}:{h.port}</code>
            <ProxyChip chip={proxyChipOf(t, h.proxy, props.proxyDefault)} />
            <span style={{ fontSize: 12, opacity: 0.75 }}>
              {h.auth === 'key' ? (h.keyReady ? '🔑✓' : '🔑?') : '🔒'}
              {h.managedKey ? t('hosts.managed') : ''}
            </span>
          </Row>
          <div style={{ fontSize: 12, margin: '4px 0' }}>
            <DeployBadge deploy={h.deploy} t={t} />
            {h.description !== undefined && h.description !== '' && <span style={{ opacity: 0.7 }}> · {h.description}</span>}
          </div>
          {h.hostKeyIssue !== undefined && (
            <HostKeyIssueNotice
              t={t}
              issue={h.hostKeyIssue}
              busy={disabled}
              trusting={busy === `hostkey:${h.alias}`}
              onTrust={(issue) => { void runAccept(h.alias, issue) }}
            />
          )}
          <HostRowFeedback status={rowStatus[h.alias]} />
          <Row>
            <Btn onClick={() => runTest(h.alias)} disabled={disabled}>
              {busy === `test:${h.alias}` || testing[h.alias] === true ? t('hosts.testing') : t('hosts.test')}
            </Btn>
            {h.auth === 'password' && (
              <Btn onClick={() => runBootstrap(h.alias)} disabled={disabled}>
                {busy === `key:${h.alias}` ? t('hosts.bootstrapping') : t('hosts.bootstrap')}
              </Btn>
            )}
            <Btn onClick={() => runPush(h.alias)} disabled={disabled}>
              {busy === `push:${h.alias}` ? t('hosts.pushing') : t('hosts.push')}
            </Btn>
            <Btn onClick={() => { setDoctor(h.alias); setNotice(undefined); setError(undefined); setRow(h.alias, undefined) }} disabled={disabled}>
              {t('doctor.open')}
            </Btn>
            <Btn onClick={() => { setEditing(editing === h.alias ? null : h.alias); setFormError(undefined); setNotice(undefined); setError(undefined); setRow(h.alias, undefined) }} disabled={disabled}>
              {t('hosts.edit')}
            </Btn>
            <Btn kind="danger" onClick={() => { void runDelete(h.alias) }} disabled={disabled}>{t('hosts.delete')}</Btn>
          </Row>
          {editing === h.alias && (
            <HostFormView
              t={t}
              initial={h}
              busy={disabled}
              error={formError}
              hosts={props.hosts}
              proxyDefault={props.proxyDefault}
              onSave={saveForm}
              onCancel={() => { setEditing(null); setFormError(undefined) }}
            />
          )}
        </div>
      ))}
      {doctor !== null && (
        <DoctorPanel key={doctor} t={t} alias={doctor} onClose={() => setDoctor(null)} />
      )}
      {editing === 'new' && (
        <HostFormView
          t={t}
          busy={disabled}
          error={formError}
          hosts={props.hosts}
          proxyDefault={props.proxyDefault}
          onSave={saveForm}
          onCancel={() => { setEditing(null); setFormError(undefined) }}
        />
      )}
    </div>
  )
}
