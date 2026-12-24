/**
 * Client half of dsh-remote-vs (Turn C): the explorer (four sub-views:
 * workspaces / files / terminal / git over /api/dsh-remote) on exactly one
 * surface — the better-sidebar tab when that plugin is installed, else a
 * native right-Sidebar page (same root, guide entry). Host management lives
 * in the DSH Settings dialog (`settings.section` entry). Phase 4 also
 * shadows the native directory-flow holes (Local/Remote dialog).
 */
import type { Context } from '@deepseek-ai/cordis'
import { softGet } from './ctx-soft-get.ts'
import type { ReactNode } from 'react'
// No `dsh-better-sidebar` type import on purpose: that package is an OPTIONAL
// runtime integration, and depending on its types pulled its own aging
// @deepseek-ai/dsh-* chain into this repo — which dragged a second copy of
// schemastery/cordis in and broke the declaration build (TS2742 on `Config`).
// The service is soft-read through an untyped getter instead, exactly like
// `conversation` and `sidebarRightTabs` above.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import './vsc/vsc.css'
import { installAutoOpenRemote } from './auto-open-remote.ts'
import { EditDirectoryFlow, RemoteDirectoryFlow } from './DirectoryFlow.tsx'
import { noteEditorSeatAvailable, noteEditorSeatGone } from './editor-capability.ts'
import { FloatingEditorWindow } from './FloatingEditorWindow.tsx'
import { installFloatTabTrigger } from './float-tab-trigger.ts'
import { registerNativeExplorer } from './NativeExplorer.tsx'
import { installRemoteFileOpen } from './remote-file-open.ts'
import { RemoteEditorView } from './RemoteEditorView.tsx'
import { RemoteRoot } from './RemoteRoot.tsx'
import { ChangesDock, type ChangesDockProps } from './changes/ChangesDock.tsx'
import { SettingsHostsSection } from './SettingsHosts.tsx'
import { openFloatingEditor, setEditorSurface } from './store.tsx'
import { detectLang, makeT } from './i18n.ts'
import { DialogHost, setIconService, toast, type IconServiceLike } from './vsc/kit.tsx'
import { installPreviewServices } from './vsc/preview-services.ts'
import { setHostNoticeEmitter } from './notices.ts'

/** Services required before mounting (slots/uiWorkspace are core web services). */
export const inject = ['slots', 'uiWorkspace']

function RemoteIcon({ size }: { size?: number }): React.ReactNode {
  const s = size ?? 16
  return (
    <svg width={s} height={s} viewBox="0 0 16 16" aria-hidden="true" style={{ display: 'block' }}>
      <rect x="1" y="1" width="14" height="14" rx="3" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <text x="3.2" y="11.6" fontFamily="monospace" fontSize="7.5" fontWeight="bold" fill="currentColor">&gt;_</text>
    </svg>
  )
}

/** Client plugin body. */
export function apply(ctx: Context): void {
  // Document previews soft-read the host's workspaceFiles/officeKit remotes;
  // missing services degrade to the plugin's own /download path.
  ctx.effect(() => installPreviewServices(ctx), 'dsh-remote-vs: preview host services')
  // Explorer surface, exactly one of two: the better-sidebar tab when that
  // plugin is installed, else a native right-Sidebar page (same root, guide
  // entry). No load-order edge exists (client inject metadata is
  // prefetch-only), so poll for a late better-sidebar arrival, accelerated
  // by the loader-settle signal when the client exposes it. The decision
  // commits once per page load — a later arrival never flips the surface
  // (flipping would drop connected terminals and open editors).
  const nativeT = makeT(detectLang())
  ctx.effect(() => {
    let disposeBetter: (() => void) | undefined
    let disposeNative: (() => void) | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let tries = 0
    let done = false
    const stopTimer = (): void => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }
    const goBetter = (): boolean => {
      if (done) return true
      let sidebar: { registerTab: (def: {
        id: string
        title: () => string
        description: () => string
        icon: (size: number) => React.ReactNode
        order: number
        single: boolean
        component: () => React.ReactNode
      }) => () => void } | undefined
      try {
        sidebar = (softGet(ctx, 'betterSidebar') ?? undefined) as typeof sidebar
      } catch {
        return false
      }
      if (sidebar === undefined) return false
      // Optional host icon classifier: a better-sidebar release may publish
      // `fileIcon` / `folderIcon` alongside `registerTab`, and then the remote
      // tree follows the user's registered icon theme. The sibling plugin this
      // one usually runs beside publishes none, so in practice the built-in
      // colour set in `vsc/file-icons.tsx` is what paints the tree.
      try {
        const candidate = sidebar as unknown as Partial<IconServiceLike>
        if (typeof candidate.fileIcon === 'function' && typeof candidate.folderIcon === 'function') {
          setIconService(candidate as IconServiceLike)
        }
      } catch {
        // Ignore: icons fall back to the built-in set.
      }
      try {
        disposeBetter = sidebar.registerTab({
          id: 'remote-vs:explorer',
          // Through the dictionary: this tab is user-visible chrome, and the
          // literal made it Chinese-only for an English UI (the native fallback
          // page and every other label already go through `nativeT`).
          title: () => nativeT('tab.remote'),
          description: () => nativeT('tab.remoteDesc'),
          icon: (size: number) => <RemoteIcon size={size} />,
          order: 30,
          single: true,
          component: () => <RemoteRoot ctx={ctx} />,
        })
      } catch {
        return false
      }
      // A tab exists: this page now has a seat that can render our editor, so
      // file clicks may be intercepted (see `editor-capability.ts`).
      noteEditorSeatAvailable()
      done = true
      stopTimer()
      return true
    }
    const goNative = (): void => {
      if (done) return
      done = true
      stopTimer()
      // Undefined when the registry is unavailable (older host): stay quiet,
      // directoryFlow + settings work standalone.
      disposeNative = registerNativeExplorer(ctx, nativeT) ?? undefined
      // A registered native page is a seat too; `undefined` (no registry) is not.
      if (disposeNative !== undefined) noteEditorSeatAvailable()
    }
    if (!goBetter()) {
      // Early-settle signal: once every profile entry has mounted, a still
      // missing betterSidebar is absent (not slow) — decide immediately
      // instead of burning the full 30s. Soft probe: hosts without a client
      // loader skip this, and the poll below is the whole story.
      try {
        const loader = softGet(ctx, 'loader') as
          | { await?: () => Promise<unknown> }
          | undefined
        if (typeof loader?.await === 'function') {
          void loader.await().then(
            () => { if (!goBetter()) goNative() },
            () => { /* loader trouble is not absence: keep polling */ },
          )
        }
      } catch {
        // Ignore: the poll below covers it.
      }
      timer = setInterval(() => {
        tries += 1
        if (!goBetter() && tries >= 60) goNative()
      }, 500)
      timer.unref?.()
    }
    return () => {
      stopTimer()
      try {
        disposeBetter?.()
      } catch {
        // Teardown is best-effort: the resource is going away either way.
      }
      try {
        disposeNative?.()
      } catch {
        // Teardown is best-effort: the resource is going away either way.
      }
      if (disposeBetter !== undefined || disposeNative !== undefined) noteEditorSeatGone()
    }
  }, 'dsh-remote-vs: explorer surface (better tab preferred, native fallback)')
  // Phase 4: shadow the stock directory picker in the directory-flow holes
  // (single-kind shadowing: lowest priority renders; stock sits at 0).
  // Nested slots.inject because the ui-workspace entries may activate later
  // or replace their declarations (same pattern as the stock flow packages).
  // 0.4.0-alpha.1 adds a fourth hole, `workspace.dialogs.directoryFlow`,
  // behind the Edit-workspace dialog's Add-folder button — shadow it too so
  // remote alias dirs stay reachable there. (`workspace.picker.directoryFlow`
  // stays stock, as before.)
  ctx.effect(() => ctx.slots.inject(
    'conversation.hero.workspace.directoryFlow',
    () => ctx.slots.inject('sidebar.workspaces.directoryFlow', () =>
      ctx.slots.inject('workspace.dialogs.directoryFlow', function* () {
        const injected = {
          listDirectory: (path?: string, signal?: AbortSignal) => ctx.uiWorkspace.listDirectory(path, signal),
          createDirectory: (path: string, name: string) => ctx.uiWorkspace.createDirectory(path, name),
          pickDirectory: () => ctx.uiWorkspace.pickDirectory(),
        }
        yield ctx.slots.register({
          name: 'conversation.hero.workspace.directoryFlow',
          priority: -1,
          inject: () => injected,
        }, RemoteDirectoryFlow)
        yield ctx.slots.register({
          name: 'sidebar.workspaces.directoryFlow',
          priority: -1,
          inject: () => injected,
        }, RemoteDirectoryFlow)
        yield ctx.slots.register({
          name: 'workspace.dialogs.directoryFlow',
          priority: -1,
          inject: () => injected,
        }, EditDirectoryFlow)
      })),
  ), 'dsh-remote-vs: directory flow')
  // Session change panel: the full-width seat above the composer card (the one
  // the todo / goal / queue panels already use), so the files this session
  // touched stay visible while the next instruction is typed. Soft-typed like
  // `conversation.view` below — the slot contract lives in
  // dsh-client-ui-conversation, which is not a dependency of this repo.
  ctx.effect(() => {
    let dispose: (() => void) | undefined
    try {
      const slots = ctx.slots as unknown as {
        inject(slot: string, register: () => () => void): () => void
        register(
          options: { name: string; id: string; order: number },
          component: (props: ChangesDockProps) => ReactNode,
        ): () => void
      }
      dispose = slots.inject('conversation.input.dock', () => slots.register({
        name: 'conversation.input.dock',
        id: 'remote-changes',
        // After todo (0), goal (10) and queue (20); before the git-graph entry.
        order: 30,
      }, ChangesDock))
    } catch (error) {
      console.warn('[dsh-remote-vs] conversation.input.dock registration failed:', error)
      return () => {}
    }
    return () => {
      try {
        dispose?.()
      } catch {
        // Teardown is best-effort: the resource is going away either way.
      }
    }
  }, 'dsh-remote-vs: session changes dock')
  // Click routing for file references inside remote sessions: the chat's file
  // chips / deliverables / files-tree clicks all pass through
  // `ctx.sidebarRight.openResource`, and DSH's own preview resolves them
  // against the session workspace root — an empty alias dir for us. Install
  // the wrapper early (it polls for the service) so every surface is covered;
  // local sessions and unknown addresses keep the native behaviour.
  ctx.effect(() => installRemoteFileOpen(ctx), 'dsh-remote-vs: remote file click routing')
  // Host management lives in the Settings dialog (list slot: additive, order
  // 20 lands after the stock sections). Self-fetching section, no inject face.
  const settingsT = makeT(detectLang())
  ctx.effect(() => ctx.slots.inject(
    'settings.section',
    () => ctx.slots.register({
      name: 'settings.section',
      id: 'remote-hosts',
      order: 20,
      label: () => settingsT('settings.hosts'),
    }, SettingsHostsSection),
  ), 'dsh-remote-vs: settings hosts')
  // The behaviour behind the view-preferences block in Settings → Remote hosts:
  // open this plugin's page when a REMOTE session first appears, and size the
  // right column. Frame-wide on purpose — the page it opens is usually closed,
  // so no seat of ours is mounted when the trigger happens. All service reads
  // are soft (a host without `sidebarRight` degrades to a no-op); see
  // `auto-open-remote.ts` for how "remote" is proven and why the width goes
  // through the drag handle.
  ctx.effect(() => installAutoOpenRemote(ctx), 'dsh-remote-vs: auto-open remote workspace')
  // The editor tab in the conversation view (right next to 对话 / 轨迹) is the
  // OPTIONAL full-width seat: the DOCKED sidebar pane is the default one (the
  // surface stays 'sidebar' here), and the editor's own "open in the
  // conversation view" button moves the same buffer over when the user wants the
  // extra width. Registering this slot must NOT flip the default — doing that is
  // what made every file click jump away from the sidebar. A host without the
  // slot simply keeps the single docked seat (nothing disappears, and the
  // corresponding button is simply never the way to go anywhere).
  //
  // `conversation.view` is a runtime slot whose TYPE comes from
  // dsh-better-sidebar's declarations — and depending on that package for types
  // dragged its aging @deepseek-ai/dsh-* chain (and a second copy of zod, which
  // made TypeScript run out of heap) into this repo. It is soft-registered
  // through a narrow local signature instead: the try/catch below is both the
  // runtime check and the documented fallback for a host without the slot.
  const viewT = makeT(detectLang())
  ctx.effect(() => {
    let dispose: (() => void) | undefined
    try {
      const slots = ctx.slots as unknown as {
        inject(slot: string, register: () => () => void): () => void
        register(
          options: { name: string; id: string; order: number; label: () => string },
          component: () => ReactNode,
        ): () => void
      }
      dispose = slots.inject('conversation.view', () => slots.register({
        name: 'conversation.view',
        id: 'remote-editor',
        order: 30,
        label: () => viewT('view.editor'),
      }, () => <RemoteEditorView ctx={ctx} />))
      // The full-width seat exists (even while another conversation tab is
      // selected): together with the docked pane it makes this page able to show
      // a remote file, which is what the click interceptor asks.
      noteEditorSeatAvailable()
    } catch (error) {
      console.warn('[dsh-remote-vs] conversation.view registration failed:', error)
      return () => {}
    }
    return () => {
      // The slot went away: if the editor was living in it, dock it back rather
      // than leaving the store pointing at a surface that no longer exists.
      noteEditorSeatGone()
      setEditorSurface('sidebar')
      try {
        dispose?.()
      } catch {
        // Teardown is best-effort: the resource is going away either way.
      }
    }
  }, 'dsh-remote-vs: conversation view (editor + diff)')
  // Double-click on the shell's 「远程编辑器」 tab floats the editor. The tab row
  // belongs to the host's header (we only contribute a view), so the gesture is
  // recognised by label — the same lookup `reveal.ts` already uses for clicks —
  // and a miss is a silent no-op.
  ctx.effect(
    () => installFloatTabTrigger(viewT('view.editor'), () => { openFloatingEditor() }),
    'dsh-remote-vs: float on tab double-click',
  )
  // The floating editor window: hosted by the host's FRAME-WIDE overlay slot,
  // which is the only seat that survives every sidebar tab and conversation
  // view being unmounted. Registering from a narrower surface (the explorer
  // tab, the editor view) would take the window away with that surface — and
  // the editor's live buffer with it.
  //
  // The slot is looked up behind a try/catch: an older host without
  // `shell.overlay` simply keeps the floating feature off. Availability is NOT
  // assumed here — `FloatingEditorWindow` reports it once it really mounts, so
  // the menu entry can never point at a window that cannot paint.
  ctx.effect(() => {
    let dispose: (() => void) | undefined
    let disposeNotices: (() => void) | undefined
    try {
      const slots = ctx.slots as unknown as {
        inject(slot: string, register: () => () => void): () => void
        register(
          options: { name: string; id: string; order: number },
          component: () => ReactNode,
        ): () => void
      }
      dispose = slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'remote-vs:floating-editor',
        order: 40,
      }, () => <FloatingEditorWindow ctx={ctx} />))
      // A frame-wide toast/confirm host. DialogHost arbitrates a single portal
      // (the first mounted host renders), so this seat only guarantees one exists
      // while the Web app runs: an automatic helper push is announced even when
      // no remote-workspace surface — RemoteRoot, the editor view — is mounted.
      disposeNotices = slots.inject('shell.overlay', () => slots.register({
        name: 'shell.overlay',
        id: 'remote-vs:toast-host',
        order: 41,
      }, () => <DialogHost />))
    } catch (error) {
      console.warn('[dsh-remote-vs] shell.overlay registration failed (floating editor unavailable):', error)
      return () => {}
    }
    return () => {
      for (const teardown of [dispose, disposeNotices]) {
        try {
          teardown?.()
        } catch {
          // Teardown is best-effort: the resource is going away either way.
        }
      }
    }
  }, 'dsh-remote-vs: floating editor window')
  // Host notices (an automatic helper push) become the plugin's toast; the
  // emitter lives here because the API layer must stay JSX-free.
  ctx.effect(() => {
    setHostNoticeEmitter(toast)
    return () => setHostNoticeEmitter(undefined)
  }, 'dsh-remote-vs: host notice toasts')
}
