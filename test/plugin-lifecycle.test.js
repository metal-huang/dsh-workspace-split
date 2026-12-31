/**
 * Plugin lifecycle, HMR reactivation, and concurrent-instance isolation tests.
 *
 * Exercises both `src/plugin-runtime.js` directly and the real bundled
 * `packages/dsh-workspace-split/client.js` `apply(ctx)` entrypoint (loaded via
 * its `window.__ModuleLoader__.load` envelope) to verify:
 * 1. plugin deactivate -> reactivate cleanly tears down and restores state;
 * 2. overlapping & sequential HMR reactivation leaves no duplicate
 *    subscriptions and does not clobber the replacement instance's globals or
 *    stylesheet;
 * 3. multiple concurrent instances cannot bleed drafts, layout, or open queues.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import vm from 'node:vm'

import {
  SPLIT_STYLE_ID,
  createPluginRuntime,
  installRefCountedStyles,
} from '../packages/dsh-workspace-split/src/plugin-runtime.js'
import { createSessionStatusStore } from '../packages/dsh-workspace-split/src/session-status.js'

const ROOT = join(import.meta.dirname, '..')
const PLUGIN_DIR = join(ROOT, 'packages', 'dsh-workspace-split')

function createFakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  }
}

function createFakeDocument() {
  const elements = new Map()
  const doc = {
    compatMode: 'CSS1Compat',
    head: {
      append(el) {
        elements.set(el.id, el)
      },
    },
    getElementById(id) {
      return elements.get(id) ?? null
    },
    createElement(tag) {
      const attrs = new Map()
      const el = {
        tagName: tag.toUpperCase(),
        id: '',
        textContent: '',
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        remove() {
          if (elements.get(el.id) === el) elements.delete(el.id)
        },
      }
      return el
    },
    styleCount() {
      return elements.size
    },
  }
  return doc
}

function createStatusSource(snapshot = new Map()) {
  const listeners = new Set()
  return {
    subscribe(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    getSnapshot: () => snapshot,
    emit() {
      for (const cb of [...listeners]) cb()
    },
    get listenerCount() {
      return listeners.size
    },
  }
}

function createMockReact() {
  const createContext = (defaultValue) => ({
    _current: defaultValue,
    Provider: function ContextProvider(props) {
      return props
    },
  })
  return {
    Fragment: Symbol('Fragment'),
    createContext,
    createElement: (type, props, ...children) => ({ type, props, children }),
    useContext: (ctx) => ctx._current,
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  }
}

function loadBuiltPlugin(builtSource, env) {
  let loadedModule = null
  const mockReact = createMockReact()
  const sandbox = {
    window: env.window,
    document: env.document,
    localStorage: env.storage,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    crypto: globalThis.crypto,
  }
  sandbox.window.localStorage = env.storage
  sandbox.window.location = { search: '' }
  sandbox.window.__ModuleLoader__ = {
    load(entry) {
      loadedModule = entry.factory((mod) => {
        if (mod === 'react') return mockReact
        if (mod === 'react-dom') return { createPortal: (x) => x }
        if (mod === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
        throw new Error(`unexpected require: ${mod}`)
      })
    },
  }
  vm.runInNewContext(builtSource, sandbox, { filename: 'client.js' })
  return loadedModule
}

function createMockCtx(statusSource) {
  const cleanups = []
  const selectedPanels = []
  const registeredSlots = []
  const ctx = {
    layout: {
      selectPanel(panel) {
        selectedPanels.push(panel)
      },
    },
    slots: {
      inject(_name, factory) {
        const stop = factory()
        if (typeof stop === 'function') cleanups.push(stop)
      },
      register(meta, component) {
        registeredSlots.push({ meta, component })
        return () => {
          const idx = registeredSlots.findIndex((s) => s.meta === meta)
          if (idx >= 0) registeredSlots.splice(idx, 1)
        }
      },
    },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ ids: [], byId: {} }) } },
    workspaces: { list: { subscribe: () => () => {}, getSnapshot: () => ({ items: [] }) } },
    fileUpload: {},
    uiSession: {},
    uiWorkspace: { openSession() {} },
    shortcuts: { stopSequenceMs: 500 },
    configForms: { get: () => undefined },
    remote: {},
    get(name) {
      return name === 'uiSession.sessionStatus' ? statusSource : undefined
    },
    effect(fn) {
      const stop = fn()
      if (typeof stop === 'function') cleanups.push(stop)
    },
    deactivate() {
      while (cleanups.length > 0) cleanups.pop()()
    },
    selectedPanels,
    registeredSlots,
  }
  return ctx
}

describe('plugin-runtime lifecycle and isolation', () => {
  it('ref-counts styles across overlapping HMR mounts and removes on last dispose', () => {
    const doc = createFakeDocument()
    const stop1 = installRefCountedStyles(doc, '.a{color:red}')
    assert.equal(doc.styleCount(), 1)

    // Overlapping HMR activation updates CSS in place without duplicating <style>.
    const stop2 = installRefCountedStyles(doc, '.a{color:blue}')
    assert.equal(doc.styleCount(), 1)
    assert.equal(doc.getElementById(SPLIT_STYLE_ID).textContent, '.a{color:blue}')

    // Disposing instance 1 must keep the stylesheet alive for instance 2.
    stop1()
    stop1() // idempotent double-dispose must not decrement twice
    assert.equal(doc.styleCount(), 1)

    // Disposing instance 2 removes the stylesheet cleanly.
    stop2()
    assert.equal(doc.styleCount(), 0)
  })

  it('prevents cross-instance state bleed across concurrent runtimes', async () => {
    const statusSource = createStatusSource(new Map([['s1', { pending: true }]]))
    const statusA = createSessionStatusStore(() => statusSource)
    const statusB = createSessionStatusStore(() => statusSource)
    const rtA = createPluginRuntime({ storage: createFakeStorage(), sessionStatus: statusA })
    const rtB = createPluginRuntime({ storage: createFakeStorage(), sessionStatus: statusB })

    let hitsA = 0
    let hitsB = 0
    const unsubStatusA = statusA.subscribe(() => (hitsA += 1))
    const unsubStatusB = statusB.subscribe(() => (hitsB += 1))
    // Reset after initial source-attach notifications so we count only mutations/emits below.
    hitsA = 0
    hitsB = 0

    try {
      rtA.draftSync.subscribeDraft('s1', () => (hitsA += 1))
      rtB.draftSync.subscribeDraft('s1', () => (hitsB += 1))
      rtA.sessionDraftCache.subscribe('s1', () => (hitsA += 1))
      rtB.sessionDraftCache.subscribe('s1', () => (hitsB += 1))
      rtA.layout.subscribeMode(() => (hitsA += 1))
      rtB.layout.subscribeMode(() => (hitsB += 1))

      rtA.draftSync.notifyDraft('s1', 'draft-a')
      rtA.sessionDraftCache.patch('s1', { expanded: true })
      rtA.layout.updateMode('review')

      assert.equal(hitsA, 3)
      assert.equal(hitsB, 0)
      assert.equal(rtB.sessionDraftCache.get('s1'), null)
      assert.equal(rtB.layout.getMode(), 'display')

      // Disposing instance A detaches its status subscription and listeners while B stays live.
      rtA.dispose()
      assert.equal(rtA.isDisposed(), true)
      assert.equal(rtA.draftSync.subscriberCount(), 0)
      assert.equal(rtA.sessionDraftCache.subscriberCount(), 0)
      assert.equal(statusSource.listenerCount, 1)

      statusSource.emit()
      assert.equal(hitsA, 3)
      assert.equal(hitsB, 1)
    } finally {
      unsubStatusA()
      unsubStatusB()
      rtA.dispose()
      rtB.dispose()
    }
    assert.equal(statusSource.listenerCount, 0)
  })
})

describe('built client.js apply(ctx) lifecycle', () => {
  let scratch
  let builtSource

  before(() => {
    scratch = mkdtempSync(join(tmpdir(), 'dsws-lifecycle-'))
    const target = join(scratch, 'client.js')
    execFileSync(process.execPath, ['build.mjs', target], { cwd: PLUGIN_DIR, stdio: 'pipe' })
    builtSource = readFileSync(target, 'utf8')
  })

  after(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  it('supports deactivate -> reactivate cleanly with fresh state and zero leaks', () => {
    const env = {
      window: {},
      document: createFakeDocument(),
      storage: createFakeStorage(),
    }
    const plugin = loadBuiltPlugin(builtSource, env)
    const statusSource = createStatusSource()

    const ctx1 = createMockCtx(statusSource)
    const ctx2 = createMockCtx(statusSource)
    try {
      // First activation
      plugin.apply(ctx1)
      assert.equal(env.document.styleCount(), 1)
      assert.equal(typeof env.window.__dswsToggle, 'function')
      assert.equal(env.window.__dswsInSplit, false)

      env.window.__dswsToggle()
      assert.equal(env.window.__dswsInSplit, true)
      assert.deepEqual(ctx1.selectedPanels, ['split'])

      // Deactivate first instance
      ctx1.deactivate()
      assert.equal(env.document.styleCount(), 0)
      assert.equal(env.window.__dswsToggle, undefined)
      assert.equal(env.window.__dswsInSplit, undefined)
      assert.equal(ctx1.registeredSlots.length, 0)

      // Reactivate second instance: restores persisted inSplit=true cleanly
      plugin.apply(ctx2)
      assert.equal(env.document.styleCount(), 1)
      assert.equal(env.window.__dswsInSplit, true)
      assert.deepEqual(ctx2.selectedPanels, ['split'])

      env.window.__dswsToggle()
      assert.equal(env.window.__dswsInSplit, false)
      assert.deepEqual(ctx2.selectedPanels, ['split', null])
      // Old ctx1 must receive zero notifications after deactivation.
      assert.deepEqual(ctx1.selectedPanels, ['split'])
    } finally {
      ctx1.deactivate()
      ctx2.deactivate()
    }
    assert.equal(env.document.styleCount(), 0)
  })

  it('handles overlapping HMR reactivation without clobbering globals, styles, or duplicating subscriptions', () => {
    const env = {
      window: {},
      document: createFakeDocument(),
      storage: createFakeStorage(),
    }
    const plugin = loadBuiltPlugin(builtSource, env)
    const statusSource = createStatusSource()

    const ctx1 = createMockCtx(statusSource)
    const ctx2 = createMockCtx(statusSource)
    try {
      plugin.apply(ctx1)
      const panel1 = ctx1.registeredSlots.find((s) => s.meta.name === 'main').component()
      const statusStore1 = panel1.children[0].props.value
      let hits1 = 0
      statusStore1.subscribe(() => (hits1 += 1))
      assert.equal(statusSource.listenerCount, 1)

      // HMR mounts instance 2 BEFORE instance 1 deactivates.
      plugin.apply(ctx2)
      const panel2 = ctx2.registeredSlots.find((s) => s.meta.name === 'main').component()
      const statusStore2 = panel2.children[0].props.value
      let hits2 = 0
      statusStore2.subscribe(() => (hits2 += 1))
      assert.equal(env.document.styleCount(), 1)
      assert.equal(statusSource.listenerCount, 2)

      // Reset initial-attach counts before testing post-teardown emissions.
      hits1 = 0
      hits2 = 0

      // Instance 1 now deactivates: must NOT remove instance 2's styles or window bridge.
      ctx1.deactivate()
      assert.equal(env.document.styleCount(), 1)
      assert.equal(typeof env.window.__dswsToggle, 'function')
      assert.equal(statusSource.listenerCount, 1)

      // Upstream emission wakes ONLY instance 2 (zero duplicate subscriptions).
      statusSource.emit()
      assert.equal(hits1, 0)
      assert.equal(hits2, 1)

      // Toggle routes exclusively to instance 2.
      env.window.__dswsToggle()
      assert.deepEqual(ctx1.selectedPanels, [])
      assert.deepEqual(ctx2.selectedPanels, ['split'])
    } finally {
      ctx1.deactivate()
      ctx2.deactivate()
    }
    assert.equal(env.document.styleCount(), 0)
    assert.equal(env.window.__dswsToggle, undefined)
    assert.equal(statusSource.listenerCount, 0)
  })
})
