/* eslint-disable max-lines-per-function -- the fixture sequence is one scenario, split only by assertions */
/**
 * Browser regression for the split cell's chat-parity seats.
 *
 * Boots a throwaway DSH web profile with this package linked, opens the client
 * with `?dsws-test`, and drives the guarded fixture hook. The hook only exists
 * behind that query parameter, so a real page never renders fake approvals.
 *
 * Skipped when DSH, Chrome, or the built client artifact is absent.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PACKAGE = join(ROOT, 'packages', 'dsh-workspace-split')
const ARTIFACT = join(PACKAGE, 'client.js')
const READY_TIMEOUT_MS = 30000

const CHROME_CANDIDATES = [
  process.env.DSWS_CHROME,
  process.env.CHROME_BIN,
  '/snap/bin/chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
]

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== '' && existsSync(candidate)) return candidate
  }
  return null
}

function findOnPath(command) {
  try {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which'
    const output = execFileSync(locator, [command], { encoding: 'utf8' })
    const lines = output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== '')
    // `where` also lists the extensionless POSIX shim, which Node cannot spawn
    // on Windows; prefer the .cmd/.exe launcher when both exist.
    return lines.find((line) => /\.(?:cmd|exe|bat)$/iu.test(line)) ?? lines[0] ?? null
  } catch {
    return null
  }
}

const chromePath = firstExisting(CHROME_CANDIDATES)
const dshPath = process.env.DSH_BIN ?? findOnPath('dsh')

/** Spawn DSH through its JS entry when the launcher is a shim. */
function dshInvocation() {
  if (dshPath === null) return null
  const entry = join(resolve(dshPath, '..'), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (existsSync(entry)) return { command: process.execPath, prefix: [entry], shell: false }
  // A Windows .cmd shim must be quoted: with shell:true Node concatenates the
  // command with its args, so an unquoted path containing spaces (e.g. the
  // desktop runtime under "DeepSeek Harness") is split at the first space.
  const shell = process.platform === 'win32'
  return { command: shell ? `"${dshPath}"` : dshPath, prefix: [], shell }
}

const dshCommand = dshInvocation()

const skip =
  chromePath === null
    ? 'no Chromium/Chrome binary; set DSWS_CHROME'
    : dshCommand === null
      ? 'no dsh binary; set DSH_BIN'
      : !existsSync(ARTIFACT)
        ? 'client.js is not built; run npm run build'
        : false

/** Free TCP port. */
async function freePort() {
  const probe = createServer()
  await new Promise((done) => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port
  await new Promise((done) => probe.close(done))
  return port
}

/** Wait for Chromium's DevTools endpoint. */
async function waitForDevTools(port, deadline) {
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) return
    } catch {}
    if (Date.now() > deadline) throw new Error('Chromium DevTools endpoint never answered')
    await new Promise((done) => setTimeout(done, 100))
  }
}

/** Minimal DevTools client. */
function connect(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl)
  const pending = new Map()
  let nextId = 0
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    waiter(message)
  })
  const opened = new Promise((done, fail) => {
    socket.addEventListener('open', done, { once: true })
    socket.addEventListener('error', () => fail(new Error('DevTools socket failed')), {
      once: true,
    })
  })
  return {
    opened,
    close: () => socket.close(),
    send: (method, params) =>
      new Promise((done) => {
        nextId += 1
        pending.set(nextId, done)
        socket.send(JSON.stringify({ id: nextId, method, params }))
      }),
  }
}

async function evaluate(client, expression) {
  const reply = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (reply.error !== undefined) throw new Error(JSON.stringify(reply.error))
  if (reply.result.exceptionDetails !== undefined) {
    throw new Error(reply.result.exceptionDetails.exception?.description ?? 'page threw')
  }
  return reply.result.result.value
}

/** Wait until the tab has a real HTTP origin (not about:blank). */
async function waitForOrigin(client) {
  const deadline = Date.now() + READY_TIMEOUT_MS
  for (;;) {
    const origin = await evaluate(client, 'location.origin').catch(() => 'null')
    if (origin.startsWith('http')) return
    if (Date.now() > deadline) throw new Error('the DSH tab never reached an HTTP origin')
    await new Promise((done) => setTimeout(done, 150))
  }
}

/** Wait until the page published the fixture hook. */
async function waitForHook(client) {
  const deadline = Date.now() + READY_TIMEOUT_MS
  for (;;) {
    const ready = await evaluate(client, 'typeof window.__dswsTest?.render === "function"').catch(
      () => false,
    )
    if (ready === true) return
    if (Date.now() > deadline) throw new Error('the split fixture hook never appeared')
    await new Promise((done) => setTimeout(done, 150))
  }
}

describe('split composer parity (headless DSH)', { skip }, () => {
  let home = null
  let dsh = null
  let browser = null
  let profileDir = null
  let page = null
  let url = null

  before(async () => {
    home = await mkdtemp(join(tmpdir(), 'dsws-dsh-e2e-'))
    const env = { ...process.env, DSH_HOME: home }
    const { command, prefix, shell } = dshCommand
    execFileSync(command, [...prefix, 'plugin', '--profile', 'web', 'add', PACKAGE], {
      env,
      stdio: 'ignore',
      shell,
    })
    const port = await freePort()
    dsh = spawn(command, [...prefix, 'web', '--no-open', '--port', String(port)], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell,
    })
    url = await new Promise((done, fail) => {
      let output = ''
      const timer = setTimeout(
        () => fail(new Error(`dsh web never printed a URL: ${output}`)),
        60000,
      )
      const read = (chunk) => {
        output += String(chunk)
        const match = /http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/u.exec(output)
        if (match !== null) {
          clearTimeout(timer)
          done(`${match[0]}&dsws-test`)
        }
      }
      dsh.stdout.on('data', read)
      dsh.stderr.on('data', read)
      dsh.once('exit', (code) => {
        clearTimeout(timer)
        fail(new Error(`dsh web exited ${code}: ${output}`))
      })
    })

    const debugPort = await freePort()
    profileDir = await mkdtemp(join(tmpdir(), 'dsws-dsh-chrome-'))
    browser = spawn(
      chromePath,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    )
    await waitForDevTools(debugPort, Date.now() + READY_TIMEOUT_MS)
    const created = await fetch(
      `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(url)}`,
      { method: 'PUT' },
    ).then((response) => response.json())
    page = connect(created.webSocketDebuggerUrl)
    await page.opened
    await waitForOrigin(page)
    // The app rewrites the URL and drops the query before the plugin bundle
    // evaluates, so persist the flag and reload with the token URL once.
    await evaluate(
      page,
      `localStorage.setItem('dsws-test', '1'); location.href = ${JSON.stringify(url)}; true`,
    )
    await waitForHook(page)
  })

  after(async () => {
    page?.close()
    await stop(browser)
    await stop(dsh)
    if (profileDir !== null) {
      await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
    if (home !== null) {
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('answers an approval once and disables on the second decision', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        const pending = {
          kind: 'approval',
          key: 'test-approval',
          sessionId: 's1',
          toolName: 'bash',
          reason: 'needs to write outside',
          answerable: true,
          answer: (outcome) => { window.__approvalDecision = outcome; return Promise.resolve() },
        }
        window.__dswsTest.render('approval', root, { pending })
        await new Promise((done) => setTimeout(done, 100))
        const allow = root.querySelector('[data-dsws-approval-action="allow-once"]')
        const reject = root.querySelector('[data-dsws-approval-action="reject"]')
        allow.click()
        await new Promise((done) => setTimeout(done, 50))
        return {
          decision: window.__approvalDecision ?? '',
          busy: root.querySelector('[data-dsws-interaction="approval"]')?.getAttribute('aria-busy'),
          buttons: Boolean(allow && reject),
        }
      })()`,
    )
    assert.deepEqual(result, { decision: 'allowed-once', busy: 'true', buttons: true })
  })

  it('submits selected labels and custom text from a question card', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        const snapshot = { channel: 'waterfall', closed: false, state: 'open', waitState: 'counting', countdown: undefined }
        const pending = {
          kind: 'question',
          key: 'q1',
          sessionId: 's1',
          callId: 'c1',
          questions: [{ id: 'q1', header: 'Pick', question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }],
          subscribe: () => () => {},
          snapshot: () => snapshot,
          getSnapshot: () => snapshot,
          engage: () => {},
          answer: (batch) => { window.__questionBatch = batch; return Promise.resolve() },
        }
        window.__dswsTest.render('question', root, { pending })
        await new Promise((done) => setTimeout(done, 100))
        const option = [...root.querySelectorAll('[data-dsws-question="q1"] button')].find((b) => b.innerText === 'A')
        option.click()
        await new Promise((done) => setTimeout(done, 50))
        root.querySelector('[data-dsws-question-submit]').click()
        await new Promise((done) => setTimeout(done, 50))
        return window.__questionBatch
      })()`,
    )
    assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['A'] }] })
  })

  it('shows a completed process duration and the context footer', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const processRoot = document.createElement('div')
        const metaRoot = document.createElement('div')
        document.body.append(processRoot, metaRoot)
        window.__dswsTest.render('process', processRoot, {
          group: {
            kind: 'process',
            running: false,
            startedAt: 1000,
            endedAt: 2600,
            items: [{ kind: 'tool', tool: { name: 'bash', argsRaw: '{}', resultText: 'ok' } }],
          },
        })
        window.__dswsTest.render('meta', metaRoot, {
          occupancy: { percent: 42, usedTokens: 42000, contextWindow: 100000 },
          controls: null,
          metaError: '',
        })
        await new Promise((done) => setTimeout(done, 100))
        return {
          duration: processRoot.querySelector('[data-dsws-process-duration]')?.innerText ?? '',
          context: metaRoot.querySelector('[data-dsws-context]')?.innerText ?? '',
        }
      })()`,
    )
    assert.deepEqual(result, { duration: '1.6s', context: '42% · ~42.0k / 100k' })
  })

  it('keeps a reasoning-only group folded behind a Think row', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsTest.render('process', root, {
          group: {
            kind: 'process',
            running: false,
            startedAt: 1000,
            endedAt: 2000,
            items: [
              { kind: 'reasoning', key: 'r1', text: '先看目录\\n再看文件', streaming: false },
            ],
          },
        })
        await new Promise((done) => setTimeout(done, 100))
        root.querySelector('[data-dsws-process] > div[role="button"]')?.click()
        await new Promise((done) => setTimeout(done, 100))
        const row = root.querySelector('[data-dsws-reasoning-row]')
        const beforeThink = root.querySelector('[data-dsws-reasoning]') === null
        row?.querySelector('[role="button"]')?.click()
        await new Promise((done) => setTimeout(done, 100))
        return {
          header: root.querySelector('[data-dsws-process]')?.innerText ?? '',
          hasRow: row !== null,
          beforeThink,
          think: row?.innerText ?? '',
          body: root.querySelector('[data-dsws-reasoning]')?.textContent ?? '',
        }
      })()`,
    )
    assert.equal(result.hasRow, true)
    assert.equal(result.beforeThink, true)
    assert.equal(result.think.includes('思考'), true)
    assert.equal(result.header.includes('思考过程'), true)
    assert.equal(result.body, '先看目录\n再看文件')
  })

  it('creates a new chat only after the empty tile action', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsCalls = 0
        window.__dswsTest.render('empty', root, {
          options: [],
          wsTitle: null,
          picker: {
            value: '',
            rows: [],
            showProject: true,
            searchPlaceholder: '',
            emptyTitle: '',
            onChange: () => {},
          },
          pickerLabel: '选择已有会话',
          ready: true,
          creating: false,
          createError: '',
          onNewChat: () => {
            window.__dswsCalls += 1
            return Promise.resolve('s1')
          },
        })
        await new Promise((done) => setTimeout(done, 150))
        const before = window.__dswsCalls
        const choose = root.querySelector('[aria-haspopup="listbox"]')
        root.querySelector('[data-dsws-new-chat]')?.click()
        await new Promise((done) => setTimeout(done, 150))
        return {
          before,
          after: window.__dswsCalls,
          choose: choose?.innerText ?? '',
          empty: root.querySelector('[data-dsws-empty]') !== null,
        }
      })()`,
    )
    assert.equal(result.before, 0)
    assert.equal(result.after, 1)
    assert.equal(result.choose.includes('选择已有会话'), true)
    assert.equal(result.empty, true)
  })

  it('shows the empty-tile failure and retries it', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsCalls = 0
        const picker = {
          value: '',
          rows: [],
          showProject: true,
          searchPlaceholder: '',
          emptyTitle: '',
          onChange: () => {},
        }
        window.__dswsTest.render('empty', root, {
          options: [],
          wsTitle: null,
          picker,
          pickerLabel: '选择已有会话',
          ready: true,
          creating: false,
          createError: 'refused',
          onNewChat: () => {
            window.__dswsCalls += 1
            return Promise.resolve('s1')
          },
        })
        await new Promise((done) => setTimeout(done, 100))
        const status = root.querySelector('[role="status"]')?.innerText ?? ''
        const retry = [...root.querySelectorAll('button')].find(
          (button) => button.innerText === '重试',
        )
        retry?.click()
        await new Promise((done) => setTimeout(done, 100))
        const calls = window.__dswsCalls
        window.__dswsTest.render('empty', root, {
          options: [],
          wsTitle: null,
          picker,
          pickerLabel: '选择已有会话',
          ready: true,
          creating: true,
          createError: 'refused',
          onNewChat: () => {},
        })
        await new Promise((done) => setTimeout(done, 100))
        const creating = [...root.querySelectorAll('button')].find((button) =>
          button.innerText.includes('正在创建'),
        )
        const retryWhileBusy = [...root.querySelectorAll('button')].find(
          (button) => button.innerText === '重试',
        )
        return {
          status: status.includes('refused'),
          retry: retry !== undefined,
          calls,
          creatingLabel: creating !== undefined,
          creatingDisabled: creating?.disabled === true,
          retryDisabled: retryWhileBusy?.disabled === true,
        }
      })()`,
    )
    assert.equal(result.status, true)
    assert.equal(result.retry, true)
    assert.equal(result.calls, 1)
    assert.equal(result.creatingLabel, true)
    assert.equal(result.creatingDisabled, true)
    assert.equal(result.retryDisabled, true)
  })

  it('shows a creation failure above an occupied tile', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsCalls = 0
        window.__dswsTest.render('creationError', root, {
          message: 'refused by host',
          ready: true,
          creating: false,
          onRetry: () => {
            window.__dswsCalls += 1
          },
        })
        await new Promise((done) => setTimeout(done, 100))
        const notice = root.querySelector('[data-dsws-create-error]')
        ;[...root.querySelectorAll('button')]
          .find((button) => button.innerText === '重试')
          ?.click()
        return {
          message: notice?.innerText ?? '',
          calls: window.__dswsCalls,
        }
      })()`,
    )
    assert.equal(result.message.includes('refused by host'), true)
    assert.equal(result.calls, 1)
  })

  it('renders @ candidates as selectable rows', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsTest.render('mention', root, {
          candidates: [{ path: 'src/client.js', kind: 'file' }],
          index: 0,
          onChoose: () => {},
        })
        await new Promise((done) => setTimeout(done, 100))
        return {
          rows: root.querySelectorAll('[data-dsws-mention]').length,
          text: root.querySelector('[data-dsws-mention]')?.innerText ?? '',
        }
      })()`,
    )
    assert.deepEqual(result, { rows: 1, text: 'client.js\nsrc' })
  })

  it('puts a project badge before the session title on one aligned row', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsTest.render('title', root, {
          sessions: {},
          sessionId: 's1',
          title: 'Long session title',
          running: false,
          project: 'dsh-workspace-split',
        })
        await new Promise((done) => setTimeout(done, 100))
        const badge = root.querySelector('[data-dsws-project]')
        const dot = root.querySelector('span[style*="border-radius: 50%"]')
        const row = badge.parentElement
        const titleButton = row.querySelector('button[title="切换会话"]')
        const b = badge.getBoundingClientRect()
        const d = dot.getBoundingClientRect()
        return {
          badge: badge.innerText,
          rowHeight: row.getBoundingClientRect().height,
          badgeCenter: b.y + b.height / 2,
          dotCenter: d.y + d.height / 2,
          badgeFont: getComputedStyle(badge).fontSize,
          titleFont: titleButton === null ? '' : getComputedStyle(titleButton).fontSize,
          title: titleButton?.innerText ?? '',
        }
      })()`,
    )
    assert.equal(result.badge, 'dsh-workspace-split')
    assert.equal(result.rowHeight, 30)
    assert.ok(Math.abs(result.badgeCenter - result.dotCenter) < 0.6)
    assert.equal(result.badgeFont, result.titleFont)
    assert.equal(result.title, 'Long session title')
  })

  it('offers pull (main->cell) or push (cell->main) but never both', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const mk = () => { const d = document.createElement('div'); document.body.append(d); return d }
        let pulls = 0
        let pushes = 0

        // A: main non-empty and different -> pull (main -> cell).
        const pullRoot = mk()
        window.__dswsTest.render('mirror', pullRoot, {
          mainDraft: 'hello from the main input',
          cellDraft: 'a different cell draft',
          onPull: () => { pulls += 1 },
          onPush: () => { pushes += 1 },
          blocked: '',
        })
        await new Promise((done) => setTimeout(done, 80))
        const pullBar = pullRoot.querySelector('[data-dsws-mirror]')
        const pullAction = pullBar?.getAttribute('data-dsws-mirror') ?? ''
        const pullLabel = pullBar?.innerText ?? ''
        const pullBtn = pullBar?.querySelector('button')
        const pullBtnText = pullBtn?.innerText ?? ''
        if (pullBtn) pullBtn.click()
        await new Promise((done) => setTimeout(done, 10))

        // B: main empty and cell non-empty -> push (cell -> main).
        const pushRoot = mk()
        window.__dswsTest.render('mirror', pushRoot, {
          mainDraft: '',
          cellDraft: 'cell-only draft',
          onPull: () => { pulls += 100 },
          onPush: () => { pushes += 1 },
          blocked: '',
        })
        await new Promise((done) => setTimeout(done, 80))
        const pushBar = pushRoot.querySelector('[data-dsws-mirror]')
        const pushAction = pushBar?.getAttribute('data-dsws-mirror') ?? ''
        const pushBtn = pushBar?.querySelector('button')
        const pushBtnText = pushBtn?.innerText ?? ''
        if (pushBtn) pushBtn.click()
        await new Promise((done) => setTimeout(done, 10))

        // Hidden: identical non-empty, and both empty.
        const sameRoot = mk()
        window.__dswsTest.render('mirror', sameRoot, {
          mainDraft: 'same text', cellDraft: 'same text', onPull: () => {}, onPush: () => {}, blocked: '',
        })
        const emptyRoot = mk()
        window.__dswsTest.render('mirror', emptyRoot, {
          mainDraft: '', cellDraft: '', onPull: () => {}, onPush: () => {}, blocked: '',
        })
        // Blocked notice renders on a push row, never on a pull row.
        const blockedRoot = mk()
        window.__dswsTest.render('mirror', blockedRoot, {
          mainDraft: '', cellDraft: 'cell text', onPull: () => {}, onPush: () => {},
          blocked: '主输入框已有内容，未导入',
        })
        const pullBlockedRoot = mk()
        window.__dswsTest.render('mirror', pullBlockedRoot, {
          mainDraft: 'main text', cellDraft: 'cell text', onPull: () => {}, onPush: () => {},
          blocked: '主输入框已有内容，未导入',
        })
        await new Promise((done) => setTimeout(done, 80))

        return {
          pullAction, pullLabel, pullBtnText,
          pushAction, pushBtnText,
          pulls, pushes,
          hiddenSame: sameRoot.querySelector('[data-dsws-mirror]') === null,
          hiddenEmpty: emptyRoot.querySelector('[data-dsws-mirror]') === null,
          blockedText: blockedRoot.querySelector('[data-dsws-mirror]')?.innerText ?? '',
          pullBlockedStatus: pullBlockedRoot.querySelector('[role="status"]') !== null,
        }
      })()`,
    )
    assert.equal(result.pullAction, 'pull')
    assert.ok(
      result.pullLabel.includes('hello from the main input'),
      'pull label previews main draft',
    )
    assert.equal(result.pullBtnText, '带入格子')
    assert.equal(result.pushAction, 'push')
    assert.equal(result.pushBtnText, '送到主框')
    assert.equal(result.pulls, 1, 'only the pull button fired onPull')
    assert.equal(result.pushes, 1, 'only the push button fired onPush')
    assert.equal(result.hiddenSame, true, 'identical drafts hide the row')
    assert.equal(result.hiddenEmpty, true, 'both empty hides the row')
    assert.ok(result.blockedText.includes('未导入'), 'the blocked notice renders')
    assert.equal(result.pullBlockedStatus, false, 'a push notice does not show on a pull row')
  })

  it('clears a push failure notice once the main draft changes and never revives it on return to push', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        root.style.height = '320px'
        root.style.display = 'flex'
        root.style.flexDirection = 'column'
        document.body.append(root)
        let inputSnap = { draft: '' }
        const listeners = new Set()
        const setMainDraft = (next) => {
          inputSnap = { draft: next }
          for (const listener of listeners) listener()
        }
        const inputState = {
          subscribe: (cb) => {
            listeners.add(cb)
            return () => listeners.delete(cb)
          },
          getSnapshot: () => inputSnap,
        }
        const sid = 's-mirror-notice-regression'
        const storageKey = 'dsws.draft.' + sid
        localStorage.removeItem(storageKey)
        const sessionSnap = { running: false }
        const eventSnap = { entries: [] }
        const binding = {
          session: {
            subscribe: () => () => {},
            getSnapshot: () => sessionSnap,
            prompt: async () => ({ ok: true }),
          },
          eventSource: {
            subscribe: () => () => {},
            getSnapshot: () => eventSnap,
          },
        }
        const catalog = {
          phase: 'ready',
          ids: [sid],
          byId: { [sid]: { id: sid, running: false } },
        }
        const sessions = {
          list: { subscribe: () => () => {}, getSnapshot: () => catalog },
          scope: () => ({ sessionId: sid }),
          retain: () => ({ ready: Promise.resolve(binding), release: () => {} }),
        }
        const conversation = {
          input: {
            for: () => ({ state: inputState }),
            requestDraftInitialization: () => 'preserved',
          },
        }
        try {
          window.__dswsTest.render('cellView', root, {
            sessions,
            sessionId: sid,
            fileUpload: null,
            remote: null,
            readBusyEnter: () => false,
            active: true,
            stopSequenceMs: 500,
            getConversation: () => conversation,
          })
          await new Promise((done) => setTimeout(done, 150))
          const textarea = root.querySelector('textarea')
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          setValue.call(textarea, 'cell unsent draft')
          textarea.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise((done) => setTimeout(done, 80))

          // Failed push shows the blocked notice on the push bar.
          root.querySelector('[data-dsws-mirror-action="push"]')?.click()
          await new Promise((done) => setTimeout(done, 80))
          const afterFailedPush = {
            mode: root.querySelector('[data-dsws-mirror]')?.getAttribute('data-dsws-mirror') ?? '',
            notice: root.querySelector('[data-dsws-mirror] [role="status"]')?.textContent ?? '',
          }

          // Main composer gains text -> switches to pull and clears mirrorNotice.
          setMainDraft('draft in main composer')
          await new Promise((done) => setTimeout(done, 80))
          const duringPull = {
            mode: root.querySelector('[data-dsws-mirror]')?.getAttribute('data-dsws-mirror') ?? '',
            notice: root.querySelector('[data-dsws-mirror] [role="status"]')?.textContent ?? '',
          }

          // Main composer clears -> switches back to push; old failure notice must stay gone.
          setMainDraft('')
          await new Promise((done) => setTimeout(done, 80))
          const backToPush = {
            mode: root.querySelector('[data-dsws-mirror]')?.getAttribute('data-dsws-mirror') ?? '',
            notice: root.querySelector('[data-dsws-mirror] [role="status"]')?.textContent ?? '',
          }
          return { afterFailedPush, duringPull, backToPush }
        } finally {
          window.__dswsTest.unmount(root)
          localStorage.removeItem(storageKey)
          root.remove()
        }
      })()`,
    )
    const leftover = await evaluate(
      page,
      `localStorage.getItem('dsws.draft.s-mirror-notice-regression')`,
    )
    assert.equal(leftover, null, 'regression test must clean up its persisted draft key')
    assert.equal(result.afterFailedPush.mode, 'push')
    assert.ok(result.afterFailedPush.notice.includes('未导入'))
    assert.equal(result.duringPull.mode, 'pull')
    assert.equal(result.duringPull.notice, '')
    assert.equal(result.backToPush.mode, 'push')
    assert.equal(result.backToPush.notice, '')
  })

  it('keeps Session B draft intact when Session A settles a delayed send after tile switch', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const sidA = 's-switch-send-a'
        const sidB = 's-switch-send-b'
        const keyA = 'dsws.draft.' + sidA
        const keyB = 'dsws.draft.' + sidB
        window.__dswsTest.resetDraftSync()
        localStorage.removeItem(keyA)
        localStorage.setItem(keyB, 'draft belonging to B')
        const root = document.createElement('div')
        root.style.width = '420px'
        root.style.height = '320px'
        document.body.append(root)
        let resolvePromptA = null
        const catalogSnap = {
          phase: 'ready',
          ids: [sidA, sidB],
          byId: {
            [sidA]: { id: sidA, title: 'Session A', running: false },
            [sidB]: { id: sidB, title: 'Session B', running: false },
          },
        }
        const eventSnap = { entries: [] }
        const snaps = new Map([
          [sidA, { running: false }],
          [sidB, { running: false }],
        ])
        const sessions = {
          list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
          retain: (id) => ({
            ready: Promise.resolve({
              session: {
                sessionId: id,
                subscribe: () => () => {},
                getSnapshot: () => snaps.get(id),
                prompt: () =>
                  id === sidA
                    ? new Promise((resolve) => {
                        resolvePromptA = resolve
                      })
                    : Promise.resolve({ ok: true }),
              },
              eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
            }),
            release: () => {},
          }),
        }
        const renderTile = (sid) =>
          window.__dswsTest.render('splitCell', root, {
            index: 0,
            cell: { t: 'session', id: sid },
            sessions,
            fileUpload: null,
            uiSession: null,
            remote: undefined,
            readBusyEnter: () => false,
            getConversation: () => undefined,
            sessionItems: [catalogSnap.byId[sidA], catalogSnap.byId[sidB]],
            pickable: [],
            workspaceItems: [],
            projectById: new Map(),
            sessionsOfWorkspace: () => [],
            ready: true,
            creating: false,
            createError: '',
            onNewChat: () => {},
            active: true,
            stopSequenceMs: 500,
            dragOver: false,
            zoom: 1,
            frozen: false,
            cellStyle: { display: 'flex', flexDirection: 'column', height: '100%' },
            headerStyle: { display: 'flex', alignItems: 'center' },
            onActivate: () => {},
            onDragOverCell: () => {},
            onDragLeaveCell: () => {},
            onDropCell: () => {},
            onPick: () => {},
            onZoom: () => {},
          })
        try {
          renderTile(sidA)
          for (let i = 0; i < 20; i += 1) {
            if (Boolean(root.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          const areaA = root.querySelector('textarea')
          setValue.call(areaA, 'prompt from A')
          areaA.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise((done) => setTimeout(done, 50))
          root.querySelector('button[aria-label="发送"]')?.click()
          await new Promise((done) => setTimeout(done, 50))

          // Rebind the tile from A to B before A's prompt settles.
          renderTile(sidB)
          for (let i = 0; i < 20; i += 1) {
            if (root.querySelector('textarea')?.value === 'draft belonging to B') break
            await new Promise((done) => setTimeout(done, 40))
          }
          const bBeforeSettle = root.querySelector('textarea')?.value ?? ''

          // Resolve A's in-flight prompt: B's draft must stay intact, while A's sent draft clears.
          resolvePromptA?.({ ok: true })
          await new Promise((done) => setTimeout(done, 100))
          const bAfterSettle = root.querySelector('textarea')?.value ?? ''
          const storedA = localStorage.getItem(keyA)
          return { bBeforeSettle, bAfterSettle, storedA }
        } finally {
          window.__dswsTest.unmount(root)
          window.__dswsTest.resetDraftSync()
          localStorage.removeItem(keyA)
          localStorage.removeItem(keyB)
          root.remove()
        }
      })()`,
    )
    assert.equal(result.bBeforeSettle, 'draft belonging to B')
    assert.equal(result.bAfterSettle, 'draft belonging to B')
    assert.equal(result.storedA, null)
  })

  it('locks mirror buttons while sending and preserves newer revisions and multi-tile sync', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const sid = 's-mirror-lock-sync'
        const key = 'dsws.draft.' + sid
        window.__dswsTest.resetDraftSync()
        localStorage.removeItem(key)
        const root1 = document.createElement('div')
        const root2 = document.createElement('div')
        root1.style.height = '320px'
        root2.style.height = '320px'
        document.body.append(root1, root2)
        let resolvePrompt = null
        let inputSnap = { draft: 'main text waiting to pull' }
        const inputState = { subscribe: () => () => {}, getSnapshot: () => inputSnap }
        const catalogSnap = {
          phase: 'ready',
          ids: [sid],
          byId: { [sid]: { id: sid, title: 'Shared Session', running: false } },
        }
        const sessionSnap = { running: false }
        const eventSnap = { entries: [] }
        const binding = {
          session: {
            sessionId: sid,
            subscribe: () => () => {},
            getSnapshot: () => sessionSnap,
            prompt: () =>
              new Promise((resolve) => {
                resolvePrompt = resolve
              }),
          },
          eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
        }
        const sessions = {
          list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
          scope: () => ({ sessionId: sid }),
          retain: () => ({ ready: Promise.resolve(binding), release: () => {} }),
        }
        const conversation = {
          input: {
            for: () => ({ state: inputState }),
            requestDraftInitialization: () => 'applied',
          },
        }
        const props = {
          sessions,
          sessionId: sid,
          fileUpload: null,
          remote: undefined,
          readBusyEnter: () => false,
          active: true,
          stopSequenceMs: 500,
          getConversation: () => conversation,
        }
        try {
          window.__dswsTest.render('cellView', root1, props)
          window.__dswsTest.render('cellView', root2, props)
          for (let i = 0; i < 20; i += 1) {
            if (Boolean(root1.querySelector('textarea')) && Boolean(root2.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          const typeIn = (el, text) => {
            const area = el.querySelector('textarea')
            setValue.call(area, text)
            area.dispatchEvent(new Event('input', { bubbles: true }))
          }

          // Multi-tile live sync: typing in tile 1 syncs to tile 2.
          typeIn(root1, 'initial prompt')
          await new Promise((done) => setTimeout(done, 50))
          const syncedToTile2 = root2.querySelector('textarea')?.value ?? ''

          // Start delayed send in tile 1 -> mirror pull button must disable and ignore clicks.
          root1.querySelector('button[aria-label="发送"]')?.click()
          await new Promise((done) => setTimeout(done, 50))
          const mirrorBtn = root1.querySelector('[data-dsws-mirror-action]')
          const disabledDuringSend = mirrorBtn?.disabled === true
          mirrorBtn?.click()
          await new Promise((done) => setTimeout(done, 40))
          const textAfterBlockedPull = root1.querySelector('textarea')?.value ?? ''

          // A newer revision written from tile 2 while tile 1's send is in flight must survive settlement.
          typeIn(root2, 'newer draft from sibling')
          await new Promise((done) => setTimeout(done, 50))
          resolvePrompt?.({ ok: true })
          await new Promise((done) => setTimeout(done, 80))
          const textAfterOldSend = root1.querySelector('textarea')?.value ?? ''

          // Unmounting tile 1 (which held an older pending debounce) must not overwrite tile 2's newer text.
          window.__dswsTest.unmount(root1)
          window.__dswsTest.unmount(root2)
          const persistedAfterUnmount = localStorage.getItem(key)
          return {
            syncedToTile2,
            disabledDuringSend,
            textAfterBlockedPull,
            textAfterOldSend,
            persistedAfterUnmount,
          }
        } finally {
          window.__dswsTest.unmount(root1)
          window.__dswsTest.unmount(root2)
          window.__dswsTest.resetDraftSync()
          localStorage.removeItem(key)
          root1.remove()
          root2.remove()
        }
      })()`,
    )
    assert.equal(result.syncedToTile2, 'initial prompt')
    assert.equal(result.disabledDuringSend, true)
    assert.equal(result.textAfterBlockedPull, 'initial prompt')
    assert.equal(result.textAfterOldSend, 'newer draft from sibling')
    assert.equal(result.persistedAfterUnmount, 'newer draft from sibling')
  })

  it('keeps new Composer sending lock when an unmounted Composer settles, and survives storage write failure', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        // Part 1: old Composer unmounts during delayed send, new Composer starts sending,
        // old Composer settles -> old finally must NOT unlock new Composer's sending state.
        const root1 = document.createElement('div')
        const root2 = document.createElement('div')
        document.body.append(root1, root2)
        let sendingState = false
        const onSendingChange = (next) => { sendingState = next }
        let resolveOld = null
        let resolveNew = null
        const makeSession = (save) => ({
          sessionId: 's-lock',
          prompt: () => new Promise((resolve) => save(resolve)),
        })
        const common = {
          text: 'hello',
          onText: () => {},
          onSendingChange,
          running: false,
          active: true,
          stoppable: false,
          stopSequenceMs: 500,
          fileUpload: null,
          occupancy: null,
          controls: null,
          metaError: '',
          remote: undefined,
          readBusyEnter: () => false,
          readRunning: () => false,
        }

        // Part 2: storage.setItem throws during flush, remounted CellView still reads latest in-memory draft.
        const sid = 's-storage-fail'
        const key = 'dsws.draft.' + sid
        window.__dswsTest.resetDraftSync()
        localStorage.removeItem(key)
        const cellRoot = document.createElement('div')
        cellRoot.style.height = '300px'
        document.body.append(cellRoot)
        const origSetItem = Storage.prototype.setItem
        try {
          window.__dswsTest.render('composer', root1, { ...common, session: makeSession((r) => { resolveOld = r }) })
          await new Promise((done) => setTimeout(done, 60))
          root1.querySelector('button[aria-label="发送"]')?.click()
          await new Promise((done) => setTimeout(done, 40))
          const lockedByOld = sendingState

          // Unmount old Composer, mount new Composer and start a new send.
          window.__dswsTest.unmount(root1)
          window.__dswsTest.render('composer', root2, { ...common, session: makeSession((r) => { resolveNew = r }) })
          await new Promise((done) => setTimeout(done, 60))
          root2.querySelector('button[aria-label="发送"]')?.click()
          await new Promise((done) => setTimeout(done, 40))
          const lockedByNew = sendingState

          // Old Composer's delayed send finally resolves -> must NOT flip sendingState to false!
          resolveOld?.({ ok: true })
          await new Promise((done) => setTimeout(done, 60))
          const stillLockedAfterOldSettle = sendingState
          resolveNew?.({ ok: true })
          await new Promise((done) => setTimeout(done, 60))
          const unlockedAfterNewSettle = sendingState

          // Now verify storage write failure keeps in-memory draft across remount.
          const catalogSnap = { phase: 'ready', ids: [sid], byId: { [sid]: { id: sid, title: 'S', running: false } } }
          const sessionSnap = { running: false }
          const eventSnap = { entries: [] }
          const binding = {
            session: { sessionId: sid, subscribe: () => () => {}, getSnapshot: () => sessionSnap, prompt: async () => ({ ok: true }) },
            eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
          }
          const sessions = {
            list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
            retain: () => ({ ready: Promise.resolve(binding), release: () => {} }),
          }
          const cellProps = {
            sessions,
            sessionId: sid,
            fileUpload: null,
            remote: undefined,
            readBusyEnter: () => false,
            active: true,
            stopSequenceMs: 500,
            getConversation: () => undefined,
          }
          window.__dswsTest.render('cellView', cellRoot, cellProps)
          for (let i = 0; i < 20; i += 1) {
            if (Boolean(cellRoot.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          Storage.prototype.setItem = function (k, v) {
            if (k === key) throw new Error('quota exceeded')
            return origSetItem.call(this, k, v)
          }
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          const area = cellRoot.querySelector('textarea')
          setValue.call(area, 'survives quota failure')
          area.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise((done) => setTimeout(done, 40))
          // Unmount triggers flushDraft() which hits throwing setItem, then remount.
          window.__dswsTest.unmount(cellRoot)
          window.__dswsTest.render('cellView', cellRoot, cellProps)
          for (let i = 0; i < 20; i += 1) {
            if (Boolean(cellRoot.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          const remountedText = cellRoot.querySelector('textarea')?.value ?? ''
          return {
            lockedByOld,
            lockedByNew,
            stillLockedAfterOldSettle,
            unlockedAfterNewSettle,
            remountedText,
          }
        } finally {
          Storage.prototype.setItem = origSetItem
          window.__dswsTest.unmount(root1)
          window.__dswsTest.unmount(root2)
          window.__dswsTest.unmount(cellRoot)
          window.__dswsTest.resetDraftSync()
          localStorage.removeItem(key)
          root1.remove()
          root2.remove()
          cellRoot.remove()
        }
      })()`,
    )
    assert.equal(result.lockedByOld, true)
    assert.equal(result.lockedByNew, true)
    assert.equal(result.stillLockedAfterOldSettle, true)
    assert.equal(result.unlockedAfterNewSettle, false)
    assert.equal(result.remountedText, 'survives quota failure')
  })

  it('scales the header by tile width but not by a manual zoom override', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const roots = [document.createElement('div'), document.createElement('div')]
        for (const root of roots) root.style.width = '400px'
        document.body.append(...roots)
        window.__dswsTest.render('zoom', roots[0], { zoom: 0.6 })
        window.__dswsTest.render('zoom', roots[1], { zoom: 1 })
        await new Promise((done) => setTimeout(done, 180))
        const measure = (root) => {
          const header = root.querySelector('[data-probe="header"]').getBoundingClientRect()
          const body = root.querySelector('[data-probe="body"]').getBoundingClientRect()
          return { header: header.height, body: body.height }
        }
        return { small: measure(roots[0]), normal: measure(roots[1]) }
      })()`,
    )
    // 400px is below ZOOM_FULL_WIDTH, so the width-driven factor is its 0.78
    // floor; both headers must use it even though their manual zooms differ.
    assert.ok(Math.abs(result.small.header - 23.4) < 0.6)
    assert.ok(Math.abs(result.normal.header - 23.4) < 0.6)
    assert.equal(result.small.header, result.normal.header)
    assert.ok(result.small.body < result.normal.body - 2)
  })

  it('resets a gutter on pointer double-click and resizes with arrow keys', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const grid = document.createElement('div')
        Object.assign(grid.style, { width: '800px', height: '400px', display: 'grid' })
        document.body.append(grid)
        const root = document.createElement('div')
        grid.append(root)
        const changes = []
        window.__dswsTest.render('gutters', root, {
          axis: 'x',
          ratios: [1, 2],
          mins: [0, 0],
          gridRef: { current: grid },
          label: 'Columns',
          onChange: (next) => changes.push(next),
        })
        await new Promise((done) => setTimeout(done, 100))
        const gutter = root.querySelector('[role="separator"]')
        const down = (detail) => gutter.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          detail,
          pointerId: 1,
          clientX: 100,
          clientY: 100,
        }))
        down(1)
        down(2)
        const afterDouble = changes.at(-1)
        gutter.dispatchEvent(new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'ArrowLeft',
        }))
        const afterKey = changes.at(-1)
        return { afterDouble, afterKey, tabIndex: gutter.tabIndex }
      })()`,
    )
    assert.deepEqual(result.afterDouble, [1, 1])
    assert.ok(result.afterKey[0] < 1 && result.afterKey[1] > 1)
    assert.equal(result.tabIndex, 0)
  })

  it('discards pointer-cancel and capture-loss drags without committing', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const grid = document.createElement('div')
        Object.assign(grid.style, { width: '800px', height: '400px', display: 'grid' })
        document.body.append(grid)
        const root = document.createElement('div')
        grid.append(root)
        const changes = []
        window.__dswsTest.render('gutters', root, {
          axis: 'x',
          ratios: [1, 1],
          mins: [0, 0],
          gridRef: { current: grid },
          label: 'Columns',
          onChange: (next) => changes.push(next),
        })
        await new Promise((done) => setTimeout(done, 80))
        const gutter = root.querySelector('[role="separator"]')
        const down = () => gutter.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          detail: 1,
          pointerId: 1,
          clientX: 100,
          clientY: 100,
        }))
        const move = (clientX) => gutter.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          clientX,
          clientY: 100,
        }))
        down()
        move(160)
        const moved = grid.style.gridTemplateColumns
        gutter.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }))
        await new Promise((done) => setTimeout(done, 20))
        const afterCancel = { count: changes.length, template: grid.style.gridTemplateColumns }
        down()
        move(220)
        gutter.dispatchEvent(new Event('lostpointercapture', { bubbles: true }))
        await new Promise((done) => setTimeout(done, 20))
        const afterCaptureLoss = { count: changes.length, template: grid.style.gridTemplateColumns }
        return { moved, afterCancel, afterCaptureLoss }
      })()`,
    )
    assert.notEqual(result.moved, '')
    assert.equal(result.afterCancel.count, 0)
    assert.equal(result.afterCaptureLoss.count, 0)
    assert.equal(result.afterCancel.template, 'minmax(0px, 1fr) minmax(0px, 1fr)')
    assert.equal(result.afterCaptureLoss.template, 'minmax(0px, 1fr) minmax(0px, 1fr)')
  })

  it('opens the model menu and reports a selection', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsTest.render('model', root, {
          catalog: {
            default: { provider: 'p', model: 'm1' },
            groups: [{ id: 'p', name: 'Provider', models: [{ id: 'm1', name: 'Model One' }, { id: 'm2', name: 'Model Two' }] }],
          },
          selection: null,
          onSelect: (value) => { window.__modelPick = value },
        })
        await new Promise((done) => setTimeout(done, 100))
        root.querySelector('[data-dsws-model] button').click()
        await new Promise((done) => setTimeout(done, 80))
        const items = [...root.querySelectorAll('[data-dsws-model] [role="menuitem"]')]
        items.find((b) => b.innerText.includes('Model Two')).click()
        await new Promise((done) => setTimeout(done, 80))
        return { items: items.length, pick: window.__modelPick ?? null }
      })()`,
    )
    assert.equal(result.items, 2)
    assert.deepEqual(result.pick, { provider: 'p', model: 'm2' })
  })

  it('asks for confirmation before full access', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsTest.render('permission', root, {
          catalog: { options: [
            { value: 'read-only', name: 'Read only' },
            { value: 'workspace-write', name: 'Workspace write' },
            { value: 'danger-full-access', name: 'Full access' },
          ] },
          current: 'workspace-write',
          onSelect: (value) => { window.__permissionPick = value },
        })
        await new Promise((done) => setTimeout(done, 100))
        root.querySelector('[data-dsws-permission] button').click()
        await new Promise((done) => setTimeout(done, 80))
        const full = [...root.querySelectorAll('[data-dsws-permission] [role="menuitem"]')].find((b) => b.innerText.includes('Full access'))
        full.click()
        await new Promise((done) => setTimeout(done, 80))
        const confirm = root.querySelector('[data-dsws-permission-confirm]')
        const before = window.__permissionPick ?? null
        confirm.click()
        await new Promise((done) => setTimeout(done, 80))
        return { confirm: Boolean(confirm), before, after: window.__permissionPick ?? null }
      })()`,
    )
    assert.deepEqual(result, { confirm: true, before: null, after: 'danger-full-access' })
  })

  it('removes one staged file without touching the others', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsTest.render('files', root, {
          files: [
            { id: 'f1', name: 'one.txt', size: 1024, status: 'ready' },
            { id: 'f2', name: 'two.txt', size: 2048, status: 'ready' },
          ],
          onRemove: (id) => { window.__removedFile = id },
        })
        await new Promise((done) => setTimeout(done, 100))
        root.querySelector('button[aria-label="移除文件"]').click()
        await new Promise((done) => setTimeout(done, 50))
        return { removed: window.__removedFile ?? '', rows: root.querySelectorAll('[data-dsws-files] > div').length }
      })()`,
    )
    assert.deepEqual(result, { removed: 'f1', rows: 2 })
  })

  it('opens a transcript image in a viewport preview and dismisses it', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        // 1x1 transparent PNG: readAttachment needs real bytes to hand back.
        const png = Uint8Array.from(
          atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII='),
          (c) => c.charCodeAt(0),
        )
        const session = {
          readAttachment: async () => ({
            ok: true,
            value: { data: png, attachment: { mediaType: 'image/png' } },
          }),
        }
        window.__dswsTest.render('image', root, {
          session,
          attachment: { attachmentId: 'a1', mediaType: 'image/png', name: 'one.png' },
        })
        await new Promise((done) => setTimeout(done, 150))
        const thumb = root.querySelector('[data-dsws-image-thumb]')
        thumb.click()
        await new Promise((done) => setTimeout(done, 100))
        const overlay = document.querySelector('[data-dsws-image-preview]')
        const opened = overlay !== null
        // The portal escapes the tile: it must be a viewport-sized surface, and
        // the picture must be capped by the viewport (92vh resolves to px).
        const sized = overlay === null ? '' : getComputedStyle(overlay).position
        const image = overlay === null ? null : overlay.querySelector('img')
        const capRatio =
          image === null
            ? 0
            : Number((parseFloat(getComputedStyle(image).maxHeight) / window.innerHeight).toFixed(2))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        await new Promise((done) => setTimeout(done, 100))
        return {
          thumb: thumb !== null,
          opened,
          sized,
          capRatio,
          closed: document.querySelector('[data-dsws-image-preview]') === null,
        }
      })()`,
    )
    assert.deepEqual(result, {
      thumb: true,
      opened: true,
      sized: 'fixed',
      capRatio: 0.92,
      closed: true,
    })
  })

  it('previews a staged draft image and closes it on a click', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsTest.render('drafts', root, {
          images: [
            {
              id: 'i1',
              name: 'one.png',
              url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=',
            },
          ],
          onRemove: (id) => { window.__removedDraft = id },
        })
        await new Promise((done) => setTimeout(done, 100))
        const thumb = root.querySelector('[data-dsws-draft-thumb]')
        thumb.click()
        await new Promise((done) => setTimeout(done, 100))
        const overlay = document.querySelector('[data-dsws-image-preview]')
        const opened = overlay !== null
        // A click on the surface dismisses it; the remove seat must stay a remove.
        if (overlay !== null) overlay.click()
        await new Promise((done) => setTimeout(done, 100))
        return {
          thumb: thumb !== null,
          opened,
          closedByClick: document.querySelector('[data-dsws-image-preview]') === null,
          removed: window.__removedDraft ?? '',
        }
      })()`,
    )
    assert.deepEqual(result, { thumb: true, opened: true, closedByClick: true, removed: '' })
  })

  it('opens the session picker, filters it, and chooses with the keyboard', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__chosen = 'none'
        window.__dswsTest.render('picker', root, {
          value: '',
          rows: [
            { id: 'a', title: 'Fix the grid', project: 'Split view', running: false },
            { id: 'b', title: 'Write the score', project: 'Music', running: true },
            { id: 'c', title: 'Music notes', project: 'Split view', running: false },
          ],
          showProject: true,
          searchPlaceholder: 'Search sessions…',
          emptyTitle: 'Choose a session…',
          onChange: (id) => { window.__chosen = String(id) },
        })
        await new Promise((done) => setTimeout(done, 100))
        root.querySelector('button[aria-haspopup="listbox"]').click()
        await new Promise((done) => setTimeout(done, 150))
        const panel = document.querySelector('[data-dsws-picker]')
        const rows = [...panel.querySelectorAll('[data-dsws-picker-row]')]
        const shape = {
          badgeOnProjectRow: rows[0].textContent.includes('Split view'),
          titleOnProjectRow: rows[0].textContent.includes('Fix the grid'),
          runningMarked: /(run|运行)/u.test(rows[1].textContent),
        }
        // Filter by the project, then take the single row with Enter.
        const search = panel.querySelector('[data-dsws-picker-search]')
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setValue.call(search, 'Music')
        search.dispatchEvent(new Event('input', { bubbles: true }))
        await new Promise((done) => setTimeout(done, 100))
        const filtered = document.querySelectorAll('[data-dsws-picker-row]').length
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((done) => setTimeout(done, 100))
        const closedAfterChoose = document.querySelector('[data-dsws-picker]') === null
        // Reopen: Escape closes without choosing again.
        root.querySelector('button[aria-haspopup="listbox"]').click()
        await new Promise((done) => setTimeout(done, 100))
        const reopened = document.querySelector('[data-dsws-picker]') !== null
        document
          .querySelector('[data-dsws-picker-search]')
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        await new Promise((done) => setTimeout(done, 100))
        return {
          ...shape,
          filtered,
          chosen: window.__chosen,
          closedAfterChoose,
          reopened,
          closedByEscape: document.querySelector('[data-dsws-picker]') === null,
        }
      })()`,
    )
    assert.deepEqual(result, {
      badgeOnProjectRow: true,
      titleOnProjectRow: true,
      runningMarked: true,
      filtered: 2,
      chosen: 'b',
      closedAfterChoose: true,
      reopened: true,
      closedByEscape: true,
    })
  })

  it('keeps the picker open while a row is pressed, so a mouse click chooses', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__chosen = 'none'
        window.__dswsTest.render('picker', root, {
          value: '',
          rows: [
            { id: 'a', title: 'First row', project: 'Split view', running: false },
            { id: 'b', title: 'Second row', project: 'Music', running: false },
          ],
          showProject: true,
          searchPlaceholder: 'Search sessions…',
          emptyTitle: 'Choose a session…',
          onChange: (id) => { window.__chosen = String(id) },
        })
        await new Promise((done) => setTimeout(done, 150))
        root.querySelector('button[aria-haspopup="listbox"]').click()
        await new Promise((done) => setTimeout(done, 150))
        const row = [...document.querySelectorAll('[data-dsws-picker-row]')][1]
        // A human holds the button: React flushes between press and release, so a
        // panel that closes on mousedown removes the row before its click lands.
        row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
        await new Promise((done) => setTimeout(done, 150))
        const openAfterPress = document.querySelector('[data-dsws-picker]') !== null
        row.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        await new Promise((done) => setTimeout(done, 150))
        return {
          openAfterPress,
          chosen: window.__chosen,
          closed: document.querySelector('[data-dsws-picker]') === null,
        }
      })()`,
    )
    assert.deepEqual(result, { openAfterPress: true, chosen: 'b', closed: true })
  })

  it('keeps the keyboard cursor scrolled into view', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        const rows = Array.from({ length: 60 }, (_, at) => ({
          id: 's' + at,
          title: 'Session ' + at,
          project: 'P' + (at % 3),
          running: false,
        }))
        window.__dswsTest.render('picker', root, {
          value: 's50',
          rows,
          showProject: true,
          searchPlaceholder: 'Search sessions…',
          emptyTitle: 'Choose a session…',
          onChange: () => {},
        })
        await new Promise((done) => setTimeout(done, 150))
        root.querySelector('button[aria-haspopup="listbox"]').click()
        await new Promise((done) => setTimeout(done, 200))
        const panel = document.querySelector('[data-dsws-picker]')
        const list = panel.querySelector('[role="listbox"]')
        const visible = (row) => {
          const box = list.getBoundingClientRect()
          const cell = row.getBoundingClientRect()
          return cell.top >= box.top - 1 && cell.bottom <= box.bottom + 1
        }
        const current = document.getElementById(list.getAttribute('aria-activedescendant'))
        const openedScroll = list.scrollTop
        const openedVisible = current !== null && visible(current)
        document
          .querySelector('[data-dsws-picker-search]')
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
        await new Promise((done) => setTimeout(done, 150))
        const last = document.getElementById(list.getAttribute('aria-activedescendant'))
        const attr = list.getAttribute('aria-activedescendant')
        return {
          openedScroll,
          openedVisible,
          endScroll: list.scrollTop,
          endVisible: last !== null && visible(last),
          activeDescendant: typeof attr === 'string' && attr !== '',
          rowTabIndex: [...panel.querySelectorAll('[data-dsws-picker-row]')][0]?.tabIndex,
        }
      })()`,
    )
    assert.equal(result.openedScroll > 0, true, 'the bound row must be scrolled to on open')
    assert.equal(result.openedVisible, true)
    assert.equal(result.endScroll >= result.openedScroll, true)
    assert.equal(result.endVisible, true)
    assert.equal(result.activeDescendant, true)
    assert.equal(result.rowTabIndex, -1)
  })

  // Regression for the DSH 0.2.3 "split disappears" bug: the crash only fired
  // when a tile held a real Session and its CellView read the pending-interaction
  // service at mount, so fixture-only tests above cannot catch it. Here we open
  // the real split, create a Session from an empty tile, and require the grid to
  // stay rendered with no uncaught error.
  it('opens the split with a real Session and keeps the panel', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        window.__dswsErrors = []
        window.addEventListener('error', (event) => window.__dswsErrors.push(String(event.message)))
        if (window.__dswsInSplit !== true) window.__dswsToggle?.()
        await new Promise((done) => setTimeout(done, 600))
        const newChat = document.querySelector('[data-dsws-new-chat]')
        if (newChat !== null) newChat.click()
        await new Promise((done) => setTimeout(done, 3000))
        return {
          inSplit: window.__dswsInSplit === true,
          headers: document.querySelectorAll('[data-dsws-header]').length,
          errors: window.__dswsErrors,
        }
      })()`,
    )
    assert.equal(result.inSplit, true, 'the split toggle must keep inSplit true')
    assert.ok(
      result.headers >= 1,
      `a tile must render after creating a Session; errors: ${JSON.stringify(result.errors)}`,
    )
  })

  it('renders the display and review mode buttons', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        document.body.append(root)
        window.__dswsTest.render('mode', root, {})
        await new Promise((done) => setTimeout(done, 120))
        const buttons = [...root.querySelectorAll('.dsws-mode-btn')]
        return {
          labels: buttons.map((button) => button.innerText),
          active: buttons.map((button) => button.getAttribute('data-active')),
        }
      })()`,
    )
    assert.deepEqual(result.labels, ['展示', '批阅'])
    assert.deepEqual(result.active, ['true', 'false'])
  })

  it('renders the review-mode lock banner', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const root = document.createElement('div')
        root.style.position = 'relative'
        document.body.append(root)
        window.__dswsTest.render('reviewBanner', root, {})
        await new Promise((done) => setTimeout(done, 120))
        const banner = root.querySelector('[data-dsws-review-banner]')
        return {
          role: banner === null ? '' : banner.getAttribute('role'),
          live: banner === null ? '' : banner.getAttribute('aria-live'),
          text: banner === null ? '' : banner.innerText,
        }
      })()`,
    )
    assert.equal(result.role, 'status')
    assert.equal(result.live, 'polite')
    assert.ok(result.text.includes('批阅模式'), `banner text was: ${result.text}`)
  })

  it('preserves A unsent draft and attachments across [A, B] -> [X, Y] -> [B, A] without leaking onto B', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const wasInSplit = window.__dswsInSplit === true
        if (wasInSplit) {
          window.__dswsToggle?.()
          await new Promise((done) => setTimeout(done, 120))
        }
        const prevLayout = localStorage.getItem('dsws-layout')
        const prevMode = window.__dswsTest.getMode()
        const prevGeo = window.__dswsTest.getGeometry()
        window.__dswsTest.clearDraftCache()
        window.__dswsTest.resetDraftSync()
        localStorage.removeItem('dsws.draft.A')
        localStorage.removeItem('dsws.draft.B')
        const root = document.createElement('div')
        root.style.width = '800px'
        root.style.height = '400px'
        document.body.append(root)
        try {
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(1, 2)
          localStorage.setItem(
            'dsws-layout',
            JSON.stringify({
              rows: 1,
              cols: 2,
              cells: [{ t: 'session', id: 'A' }, { t: 'session', id: 'B' }],
              activeCell: 0,
              mode: 'review',
              inSplit: true,
            }),
          )
          window.__dswsTest.setMode('review')
          const catalogSnap = {
            phase: 'ready',
            ids: ['A', 'B', 'X', 'Y'],
            byId: {
              A: { id: 'A', title: 'Session A', running: false },
              B: { id: 'B', title: 'Session B', running: false },
              X: { id: 'X', title: 'Session X', running: false },
              Y: { id: 'Y', title: 'Session Y', running: false },
            },
          }
          let wsSnap = { phase: 'ready', items: [], archivedSessionIds: [] }
          const wsListeners = new Set()
          const setArchived = (ids) => {
            wsSnap = { phase: 'ready', items: [], archivedSessionIds: ids }
            for (const cb of wsListeners) cb()
          }
          const sessionSnaps = new Map()
          const eventSnap = { entries: [] }
          const sentPrompts = []
          const makeBinding = (id) => {
            if (!sessionSnaps.has(id)) sessionSnaps.set(id, { running: false })
            const snap = sessionSnaps.get(id)
            return {
              session: {
                sessionId: id,
                subscribe: () => () => {},
                getSnapshot: () => snap,
                prompt: async (parts) => {
                  sentPrompts.push({ id, parts })
                  return { ok: true }
                },
              },
              eventSource: {
                subscribe: () => () => {},
                getSnapshot: () => eventSnap,
              },
            }
          }
          const retainInfoSnap = { retainedBy: {} }
          const sessions = {
            list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
            retain: (id) => ({ ready: Promise.resolve(makeBinding(id)), release: () => {} }),
            retainInfo: () => ({ subscribe: () => () => {}, getSnapshot: () => retainInfoSnap }),
            create: async () => 'unused',
          }
          const workspaces = {
            list: {
              subscribe: (cb) => { wsListeners.add(cb); return () => wsListeners.delete(cb) },
              getSnapshot: () => wsSnap,
            },
          }
          const fileUpload = {
            upload: async (_sid, file) => ({
              ok: true,
              value: { receiptId: 'rcpt-' + file.name, file: { bytes: file.size } },
            }),
          }
          let statusSnap = new Map()
          const statusListeners = new Set()
          const setPending = (ids) => {
            const next = new Map()
            for (const id of ids) {
              next.set(id, {
                pendingInteraction: {
                  kind: 'approval',
                  key: 'app-' + id,
                  sessionId: id,
                  toolName: 'bash',
                  answerable: true,
                  answer: async () => {},
                },
              })
            }
            statusSnap = next
            for (const cb of statusListeners) cb()
          }
          const statusStore = {
            subscribe: (cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb) },
            getSnapshot: () => statusSnap,
          }
          window.__dswsTest.render('splitMain', root, {
            statusStore,
            __sessions: sessions,
            __workspaces: workspaces,
            __fileUpload: fileUpload,
            __uiSession: null,
            __uiWorkspace: { openSession: () => {} },
            __keepSplit: () => {},
            __remote: undefined,
            __readBusyEnter: () => false,
            __stopSequenceMs: 500,
          })
          const cells = () => [...root.querySelectorAll('.dsws-cell')]
          for (let attempt = 0; attempt < 25; attempt += 1) {
            if (Boolean(cells()[0]?.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 50))
          }
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          const setInput = (cell, text) => {
            const area = cell.querySelector('textarea')
            setValue.call(area, text)
            area.dispatchEvent(new Event('input', { bubbles: true }))
          }
          setInput(cells()[0], 'draft meant only for A')
          // Stage an image and a generic file, and toggle expand on A.
          const pngBytes = Uint8Array.from(
            atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII='),
            (c) => c.charCodeAt(0),
          )
          const fileInputs = cells()[0].querySelectorAll('input[type="file"]')
          const imgTransfer = new DataTransfer()
          imgTransfer.items.add(new File([pngBytes], 'a-shot.png', { type: 'image/png' }))
          fileInputs[0].files = imgTransfer.files
          fileInputs[0].dispatchEvent(new Event('change', { bubbles: true }))
          const docTransfer = new DataTransfer()
          docTransfer.items.add(new File(['hello'], 'spec.txt', { type: 'text/plain' }))
          fileInputs[1].files = docTransfer.files
          fileInputs[1].dispatchEvent(new Event('change', { bubbles: true }))
          const expandBtn0 = cells()[0].querySelector('button[aria-expanded="false"][aria-label*="展开"]')
          expandBtn0?.click()
          await new Promise((done) => setTimeout(done, 120))
          const typedOnA = cells()[0].querySelector('textarea')?.value ?? ''

          // [A, B] -> [X, Y] -> Y finishes -> [X, A] -> X finishes -> [B, A].
          setPending(['X', 'Y'])
          await new Promise((done) => setTimeout(done, 120))
          setPending(['X'])
          await new Promise((done) => setTimeout(done, 120))
          setPending([])
          for (let attempt = 0; attempt < 25; attempt += 1) {
            if (Boolean(cells()[0]?.querySelector('textarea')) && Boolean(cells()[1]?.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 50))
          }

          const headers = cells().map((cell) => cell.querySelector('[data-dsws-header]')?.innerText ?? '')
          const slot0B = {
            text: cells()[0].querySelector('textarea')?.value ?? 'MISSING',
            images: cells()[0].querySelectorAll('[data-dsws-draft-thumb]').length,
            files: cells()[0].querySelector('[data-dsws-files]')?.innerText ?? '',
            expanded: cells()[0].querySelector('button[aria-label*="展开"], button[aria-label*="收起"]')?.getAttribute('aria-expanded') ?? '',
          }
          const slot1A = {
            text: cells()[1].querySelector('textarea')?.value ?? 'MISSING',
            imageAlts: [...cells()[1].querySelectorAll('[data-dsws-draft-thumb]')].map((img) => img.alt),
            files: cells()[1].querySelector('[data-dsws-files]')?.innerText ?? '',
            expanded: cells()[1].querySelector('button[aria-label*="展开"], button[aria-label*="收起"]')?.getAttribute('aria-expanded') ?? '',
          }

          // Sending A's restored draft submits all parts and clears A from cache.
          cells()[1].querySelector('button[aria-label="发送"]')?.click()
          await new Promise((done) => setTimeout(done, 150))
          const afterSendA = {
            sentCount: sentPrompts.length,
            sentSession: sentPrompts[0]?.id ?? '',
            sentPartTypes: (sentPrompts[0]?.parts ?? []).map((p) => p.type),
            textAfterSend: cells()[1].querySelector('textarea')?.value ?? 'MISSING',
            cacheSizeAfterSend: window.__dswsTest.draftCacheSize(),
          }

          // Staging non-text draft state and text on B then archiving B prunes both cleanly.
          setInput(cells()[0], 'ephemeral draft on B')
          cells()[0].querySelector('button[aria-label*="展开"], button[aria-label*="收起"]')?.click()
          await new Promise((done) => setTimeout(done, 60))
          const cacheBeforeArchive = window.__dswsTest.draftCacheSize()
          setArchived(['B'])
          await new Promise((done) => setTimeout(done, 120))
          const cacheAfterArchive = window.__dswsTest.draftCacheSize()

          return {
            typedOnA,
            headers,
            slot0B,
            slot1A,
            afterSendA,
            cacheBeforeArchive,
            cacheAfterArchive,
          }
        } finally {
          window.__dswsTest.unmount(root)
          window.__dswsTest.clearDraftCache()
          window.__dswsTest.resetDraftSync()
          localStorage.removeItem('dsws.draft.A')
          localStorage.removeItem('dsws.draft.B')
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(prevGeo.rows, prevGeo.cols)
          window.__dswsTest.setMode(prevMode)
          if (prevLayout === null) localStorage.removeItem('dsws-layout')
          else localStorage.setItem('dsws-layout', prevLayout)
          root.remove()
        }
      })()`,
    )
    assert.equal(result.typedOnA, 'draft meant only for A')
    assert.ok(result.headers[0].includes('Session B'), `slot 0 header was: ${result.headers[0]}`)
    assert.ok(result.headers[1].includes('Session A'), `slot 1 header was: ${result.headers[1]}`)
    assert.deepEqual(
      result.slot0B,
      { text: '', images: 0, files: '', expanded: 'false' },
      'A unsent draft and attachments must never leak onto B in slot 0',
    )
    assert.equal(
      result.slot1A.text,
      'draft meant only for A',
      'restored A must keep its unsent text',
    )
    assert.deepEqual(
      result.slot1A.imageAlts,
      ['a-shot.png'],
      'restored A must keep its staged image',
    )
    assert.ok(result.slot1A.files.includes('spec.txt'), 'restored A must keep its staged file')
    assert.equal(result.slot1A.expanded, 'true', 'restored A must keep composer expanded state')
    assert.equal(result.afterSendA.sentCount, 1)
    assert.equal(result.afterSendA.sentSession, 'A')
    assert.equal(result.afterSendA.textAfterSend, '')
    assert.equal(result.afterSendA.cacheSizeAfterSend, 0)
    assert.equal(result.cacheBeforeArchive, 1)
    assert.equal(result.cacheAfterArchive, 0)
  })

  it('blocks grid picker, updateGeometry, and gutter resizing while in review mode', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const prevLayout = localStorage.getItem('dsws-layout')
        const prevMode = window.__dswsTest.getMode()
        const prevGeo = window.__dswsTest.getGeometry()
        const sidebarRoot = document.createElement('div')
        const gutterRoot = document.createElement('div')
        const grid = document.createElement('div')
        Object.assign(grid.style, { width: '800px', height: '400px', display: 'grid' })
        grid.append(gutterRoot)
        document.body.append(sidebarRoot, grid)
        try {
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(1, 2)
          window.__dswsTest.setMode('review')
          const savedBefore = localStorage.getItem('dsws-layout')

          window.__dswsTest.render('sidebarControl', sidebarRoot, { maxCells: 9, confirmCells: 6 })
          await new Promise((done) => setTimeout(done, 80))
          const iconBtn = sidebarRoot.querySelector('.dsws-icon-btn')
          iconBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
          await new Promise((done) => setTimeout(done, 80))
          const pickerDialogCount = sidebarRoot.querySelectorAll('[role="dialog"]').length
          window.__dswsTest.setGeometry(3, 3)
          const geoAfterLockedWrite = window.__dswsTest.getGeometry()
          const savedAfterLockedWrite = localStorage.getItem('dsws-layout')

          // Unlocked drag interrupted by entering review mode must abort without committing.
          const changes = []
          const gutterProps = {
            axis: 'x',
            ratios: [1, 1],
            mins: [0, 0],
            gridRef: { current: grid },
            label: 'Columns',
            onChange: (next) => changes.push(next),
          }
          window.__dswsTest.render('gutters', gutterRoot, { ...gutterProps, locked: false })
          await new Promise((done) => setTimeout(done, 80))
          const sep = gutterRoot.querySelector('[role="separator"]')
          sep.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true, cancelable: true, button: 0, detail: 1, pointerId: 1, clientX: 100, clientY: 100,
          }))
          sep.dispatchEvent(new PointerEvent('pointermove', {
            bubbles: true, cancelable: true, pointerId: 1, clientX: 180, clientY: 100,
          }))
          window.__dswsTest.render('gutters', gutterRoot, { ...gutterProps, locked: true })
          await new Promise((done) => setTimeout(done, 80))
          window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }))
          await new Promise((done) => setTimeout(done, 40))

          return {
            pickerDialogCount,
            geoAfterLockedWrite,
            layoutUnchanged: savedAfterLockedWrite === savedBefore,
            lockedSeparators: gutterRoot.querySelectorAll('[role="separator"]').length,
            gutterChanges: changes.length,
            templateRestored: grid.style.gridTemplateColumns,
          }
        } finally {
          window.__dswsTest.unmount(sidebarRoot)
          window.__dswsTest.unmount(gutterRoot)
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(prevGeo.rows, prevGeo.cols)
          window.__dswsTest.setMode(prevMode)
          if (prevLayout === null) localStorage.removeItem('dsws-layout')
          else localStorage.setItem('dsws-layout', prevLayout)
          sidebarRoot.remove()
          grid.remove()
        }
      })()`,
    )
    assert.equal(result.pickerDialogCount, 0)
    assert.deepEqual(result.geoAfterLockedWrite, { rows: 1, cols: 2 })
    assert.equal(result.layoutUnchanged, true)
    assert.equal(result.lockedSeparators, 0)
    assert.equal(result.gutterChanges, 0)
    assert.equal(result.templateRestored, 'minmax(0px, 1fr) minmax(0px, 1fr)')
  })

  it('drops an in-flight createChat result when review mode is entered before it settles', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const prevLayout = localStorage.getItem('dsws-layout')
        const prevMode = window.__dswsTest.getMode()
        const prevGeo = window.__dswsTest.getGeometry()
        const root = document.createElement('div')
        root.style.width = '800px'
        root.style.height = '400px'
        document.body.append(root)
        try {
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(1, 2)
          localStorage.setItem(
            'dsws-layout',
            JSON.stringify({
              rows: 1,
              cols: 2,
              cells: [null, { t: 'session', id: 'B' }],
              activeCell: 0,
              mode: 'display',
              inSplit: true,
            }),
          )
          let resolveCreate = null
          const catalogSnap = {
            phase: 'ready',
            ids: ['B', 'S-LATE'],
            byId: {
              B: { id: 'B', title: 'Session B', running: false },
              'S-LATE': { id: 'S-LATE', title: 'Late Session', running: false },
            },
          }
          const wsSnap = { phase: 'ready', items: [], archivedSessionIds: [] }
          const sessionSnap = { running: false }
          const eventSnap = { entries: [] }
          const retainInfoSnap = { retainedBy: {} }
          const sessions = {
            list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
            retain: () => ({
              ready: Promise.resolve({
                session: { subscribe: () => () => {}, getSnapshot: () => sessionSnap },
                eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
              }),
              release: () => {},
            }),
            retainInfo: () => ({ subscribe: () => () => {}, getSnapshot: () => retainInfoSnap }),
            create: () => new Promise((resolve) => { resolveCreate = resolve }),
          }
          const workspaces = { list: { subscribe: () => () => {}, getSnapshot: () => wsSnap } }
          window.__dswsTest.render('splitMain', root, {
            statusStore: null,
            __sessions: sessions,
            __workspaces: workspaces,
            __fileUpload: null,
            __uiSession: null,
            __uiWorkspace: { openSession: () => {} },
            __keepSplit: () => {},
            __remote: undefined,
            __readBusyEnter: () => false,
            __stopSequenceMs: 500,
          })
          await new Promise((done) => setTimeout(done, 150))
          root.querySelector('[data-dsws-new-chat]').click()
          await new Promise((done) => setTimeout(done, 50))
          // Switch into review mode while create() is still in flight.
          window.__dswsTest.setMode('review')
          await new Promise((done) => setTimeout(done, 50))
          const separatorsInReview = root.querySelectorAll('[role="separator"]').length
          resolveCreate('S-LATE')
          await new Promise((done) => setTimeout(done, 150))
          const savedInReview = JSON.parse(localStorage.getItem('dsws-layout') ?? '{}')
          // Return to display mode: tile 0 must still be empty, never S-LATE.
          window.__dswsTest.setMode('display')
          await new Promise((done) => setTimeout(done, 120))
          const slot0Header = root.querySelector('.dsws-cell [data-dsws-header]')?.innerText ?? ''
          const savedAfterDisplay = JSON.parse(localStorage.getItem('dsws-layout') ?? '{}')
          return {
            separatorsInReview,
            cell0InReview: savedInReview.cells?.[0] ?? null,
            cell0AfterDisplay: savedAfterDisplay.cells?.[0] ?? null,
            slot0HasLate: slot0Header.includes('Late Session'),
          }
        } finally {
          window.__dswsTest.unmount(root)
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(prevGeo.rows, prevGeo.cols)
          window.__dswsTest.setMode(prevMode)
          if (prevLayout === null) localStorage.removeItem('dsws-layout')
          else localStorage.setItem('dsws-layout', prevLayout)
          root.remove()
        }
      })()`,
    )
    assert.equal(result.separatorsInReview, 0)
    assert.equal(result.cell0InReview, null)
    assert.equal(result.cell0AfterDisplay, null)
    assert.equal(result.slot0HasLate, false)
  })

  it('evicts archived Sessions live from the review grid and restore queue', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const prevLayout = localStorage.getItem('dsws-layout')
        const prevMode = window.__dswsTest.getMode()
        const prevGeo = window.__dswsTest.getGeometry()
        const root = document.createElement('div')
        root.style.width = '800px'
        root.style.height = '400px'
        document.body.append(root)
        try {
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(1, 2)
          localStorage.setItem(
            'dsws-layout',
            JSON.stringify({
              rows: 1,
              cols: 2,
              cells: [{ t: 'session', id: 'A' }, { t: 'session', id: 'B' }],
              activeCell: 0,
              mode: 'review',
              inSplit: true,
            }),
          )
          window.__dswsTest.setMode('review')
          const catalogSnap = {
            phase: 'ready',
            ids: ['A', 'B', 'X', 'Y'],
            byId: {
              A: { id: 'A', title: 'Session A', running: false },
              B: { id: 'B', title: 'Session B', running: false },
              X: { id: 'X', title: 'Session X', running: false },
              Y: { id: 'Y', title: 'Session Y', running: false },
            },
          }
          let wsSnap = { phase: 'ready', items: [], archivedSessionIds: [] }
          const wsListeners = new Set()
          const setArchived = (ids) => {
            wsSnap = { phase: 'ready', items: [], archivedSessionIds: ids }
            for (const cb of wsListeners) cb()
          }
          let statusSnap = new Map()
          const statusListeners = new Set()
          const setPending = (ids) => {
            const next = new Map()
            for (const id of ids) {
              next.set(id, {
                pendingInteraction: {
                  kind: 'approval',
                  key: 'app-' + id,
                  sessionId: id,
                  toolName: 'bash',
                  answerable: true,
                  answer: async () => {},
                },
              })
            }
            statusSnap = next
            for (const cb of statusListeners) cb()
          }
          setPending(['X', 'Y'])
          const sessionSnap = { running: false }
          const eventSnap = { entries: [] }
          const retainInfoSnap = { retainedBy: {} }
          const sessions = {
            list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
            retain: () => ({
              ready: Promise.resolve({
                session: { subscribe: () => () => {}, getSnapshot: () => sessionSnap },
                eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
              }),
              release: () => {},
            }),
            retainInfo: () => ({ subscribe: () => () => {}, getSnapshot: () => retainInfoSnap }),
            create: async () => 'unused',
          }
          const workspaces = {
            list: {
              subscribe: (cb) => { wsListeners.add(cb); return () => wsListeners.delete(cb) },
              getSnapshot: () => wsSnap,
            },
          }
          const statusStore = {
            subscribe: (cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb) },
            getSnapshot: () => statusSnap,
          }
          window.__dswsTest.render('splitMain', root, {
            statusStore,
            __sessions: sessions,
            __workspaces: workspaces,
            __fileUpload: null,
            __uiSession: null,
            __uiWorkspace: { openSession: () => {} },
            __keepSplit: () => {},
            __remote: undefined,
            __readBusyEnter: () => false,
            __stopSequenceMs: 500,
          })
          await new Promise((done) => setTimeout(done, 150))
          const headers = () => [...root.querySelectorAll('.dsws-cell [data-dsws-header]')].map((el) => el.innerText)
          const initial = headers()

          // Archive A (in restore) and Y (seated pending) while statusStore still holds Y.
          setArchived(['A', 'Y'])
          await new Promise((done) => setTimeout(done, 150))
          const afterArchiveAY = headers()

          // Finish X: A was archived so slot 0 must stay empty, never restore A.
          setPending([])
          await new Promise((done) => setTimeout(done, 150))
          const afterFinishX = headers()

          // Archive B too while still in review mode: B must leave immediately.
          setArchived(['A', 'Y', 'B'])
          await new Promise((done) => setTimeout(done, 150))
          const afterArchiveB = headers()

          return { initial, afterArchiveAY, afterFinishX, afterArchiveB }
        } finally {
          window.__dswsTest.unmount(root)
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(prevGeo.rows, prevGeo.cols)
          window.__dswsTest.setMode(prevMode)
          if (prevLayout === null) localStorage.removeItem('dsws-layout')
          else localStorage.setItem('dsws-layout', prevLayout)
          root.remove()
        }
      })()`,
    )
    assert.ok(result.initial[0].includes('Session X'))
    assert.ok(result.initial[1].includes('Session Y'))
    assert.ok(result.afterArchiveAY[0].includes('Session X'))
    assert.ok(
      result.afterArchiveAY[1].includes('Session B'),
      `expected B to replace archived Y while skipping archived A, got: ${JSON.stringify(result.afterArchiveAY)}`,
    )
    assert.equal(result.afterFinishX[0].includes('Session A'), false)
    assert.ok(result.afterFinishX[1].includes('Session B'))
    assert.equal(result.afterArchiveB[1].includes('Session B'), false)
  })

  it('prevents Settings maxCells lowering from shrinking or overwriting the locked review layout', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const prevLayout = localStorage.getItem('dsws-layout')
        const prevLimits = localStorage.getItem('dsws-limits')
        const prevMode = window.__dswsTest.getMode()
        const prevGeo = window.__dswsTest.getGeometry()
        const prevLimitsSnap = window.__dswsTest.getLimits()
        const root = document.createElement('div')
        root.style.width = '800px'
        root.style.height = '400px'
        document.body.append(root)
        try {
          window.__dswsTest.setMode('display')
          window.__dswsTest.setLimits({ maxCells: 9, confirmOverCells: 6 })
          window.__dswsTest.setGeometry(2, 2)
          localStorage.setItem(
            'dsws-layout',
            JSON.stringify({
              rows: 2,
              cols: 2,
              cells: [
                { t: 'session', id: 'A' },
                { t: 'session', id: 'B' },
                { t: 'session', id: 'C' },
                { t: 'session', id: 'D' },
              ],
              colRatios: [1.5, 0.5],
              rowRatios: [1.2, 0.8],
              activeCell: 0,
              mode: 'review',
              inSplit: true,
            }),
          )
          window.__dswsTest.setMode('review')
          const catalogSnap = {
            phase: 'ready',
            ids: ['A', 'B', 'C', 'D'],
            byId: {
              A: { id: 'A', title: 'Session A', running: false },
              B: { id: 'B', title: 'Session B', running: false },
              C: { id: 'C', title: 'Session C', running: false },
              D: { id: 'D', title: 'Session D', running: false },
            },
          }
          const wsSnap = { phase: 'ready', items: [], archivedSessionIds: [] }
          const sessionSnap = { running: false }
          const eventSnap = { entries: [] }
          const retainInfoSnap = { retainedBy: {} }
          const sessions = {
            list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
            retain: () => ({
              ready: Promise.resolve({
                session: { subscribe: () => () => {}, getSnapshot: () => sessionSnap },
                eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
              }),
              release: () => {},
            }),
            retainInfo: () => ({ subscribe: () => () => {}, getSnapshot: () => retainInfoSnap }),
            create: async () => 'unused',
          }
          const workspaces = { list: { subscribe: () => () => {}, getSnapshot: () => wsSnap } }
          window.__dswsTest.render('splitMain', root, {
            statusStore: null,
            __sessions: sessions,
            __workspaces: workspaces,
            __fileUpload: null,
            __uiSession: null,
            __uiWorkspace: { openSession: () => {} },
            __keepSplit: () => {},
            __remote: undefined,
            __readBusyEnter: () => false,
            __stopSequenceMs: 500,
          })
          await new Promise((done) => setTimeout(done, 150))
          const savedBefore = localStorage.getItem('dsws-layout')
          const tilesBefore = root.querySelectorAll('.dsws-cell').length

          // Lowering maxCells in Settings during review must not shrink or overwrite the locked grid.
          window.__dswsTest.setLimits({ maxCells: 1 })
          await new Promise((done) => setTimeout(done, 120))
          const geoInReview = window.__dswsTest.getGeometry()
          const tilesInReview = root.querySelectorAll('.dsws-cell').length
          const savedInReview = localStorage.getItem('dsws-layout')

          // Restoring maxCells before leaving review preserves the original 2x2 layout intact.
          window.__dswsTest.setLimits({ maxCells: 9 })
          window.__dswsTest.setMode('display')
          await new Promise((done) => setTimeout(done, 100))
          const geoAfterRestoreExit = window.__dswsTest.getGeometry()
          const ratiosAfterRestoreExit = JSON.parse(localStorage.getItem('dsws-layout') ?? '{}').colRatios

          // Re-entering review, lowering maxCells to 1, and then exiting review applies the cap on exit.
          window.__dswsTest.setMode('review')
          await new Promise((done) => setTimeout(done, 60))
          window.__dswsTest.setLimits({ maxCells: 1 })
          await new Promise((done) => setTimeout(done, 60))
          const geoStillLocked = window.__dswsTest.getGeometry()
          window.__dswsTest.setMode('display')
          await new Promise((done) => setTimeout(done, 100))
          const geoAfterCappedExit = window.__dswsTest.getGeometry()

          return {
            tilesBefore,
            geoInReview,
            tilesInReview,
            layoutUnchanged: savedInReview === savedBefore,
            geoAfterRestoreExit,
            ratiosAfterRestoreExit,
            geoStillLocked,
            geoAfterCappedExit,
          }
        } finally {
          window.__dswsTest.unmount(root)
          window.__dswsTest.setMode('display')
          window.__dswsTest.setLimits(prevLimitsSnap)
          window.__dswsTest.setGeometry(prevGeo.rows, prevGeo.cols)
          window.__dswsTest.setMode(prevMode)
          if (prevLimits === null) localStorage.removeItem('dsws-limits')
          else localStorage.setItem('dsws-limits', prevLimits)
          if (prevLayout === null) localStorage.removeItem('dsws-layout')
          else localStorage.setItem('dsws-layout', prevLayout)
          root.remove()
        }
      })()`,
    )
    assert.equal(result.tilesBefore, 4)
    assert.deepEqual(result.geoInReview, { rows: 2, cols: 2 })
    assert.equal(result.tilesInReview, 4)
    assert.equal(result.layoutUnchanged, true)
    assert.deepEqual(result.geoAfterRestoreExit, { rows: 2, cols: 2 })
    assert.deepEqual(result.ratiosAfterRestoreExit, [1.5, 0.5])
    assert.deepEqual(result.geoStillLocked, { rows: 2, cols: 2 })
    assert.deepEqual(result.geoAfterCappedExit, { rows: 1, cols: 1 })
  })

  it('keeps cached pendingFiles intact if a remounted cell unmounts on the first resume frame', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        window.__dswsTest.clearDraftCache()
        const sid = 's-pending-first-frame'
        const pendingFile = new File(['queued payload'], 'queued.txt', { type: 'text/plain' })
        window.__dswsTest.draftCachePatch(sid, { pendingFiles: [pendingFile] })
        const root = document.createElement('div')
        root.style.width = '400px'
        root.style.height = '300px'
        document.body.append(root)
        const catalogSnap = {
          phase: 'ready',
          ids: [sid],
          byId: { [sid]: { id: sid, title: 'Pending File Session', running: false } },
        }
        const sessionSnap = { running: false }
        const eventSnap = { entries: [] }
        const binding = {
          session: {
            sessionId: sid,
            subscribe: () => () => {},
            getSnapshot: () => sessionSnap,
            prompt: async () => ({ ok: true }),
          },
          eventSource: {
            subscribe: () => () => {},
            getSnapshot: () => eventSnap,
          },
        }
        const sessions = {
          list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
          retain: () => ({ ready: Promise.resolve(binding), release: () => {} }),
        }
        let sawEmptyDuringMount = false
        let uploadCalls = 0
        try {
          // 1. Mount with pendingFiles and immediately unmount as soon as upload starts
          // (on the very first resume microtask before any upload resolves).
          const abortingUpload = {
            upload: () => {
              uploadCalls += 1
              if ((window.__dswsTest.draftCacheGet(sid)?.pendingFiles?.length ?? 0) === 0) {
                sawEmptyDuringMount = true
              }
              window.__dswsTest.unmount(root)
              return new Promise(() => {})
            },
          }
          window.__dswsTest.render('cellView', root, {
            sessions,
            sessionId: sid,
            fileUpload: abortingUpload,
            remote: undefined,
            readBusyEnter: () => false,
            active: true,
            stopSequenceMs: 500,
          })
          await new Promise((done) => setTimeout(done, 150))
          const afterImmediateUnmount = {
            uploadCalls,
            sawEmptyDuringMount,
            pendingNames: (window.__dswsTest.draftCacheGet(sid)?.pendingFiles ?? []).map((f) => f.name),
          }

          // 2. Mount again without fileUpload (cannot resume yet) and unmount immediately:
          // pendingFiles must still stay intact.
          window.__dswsTest.render('cellView', root, {
            sessions,
            sessionId: sid,
            fileUpload: null,
            remote: undefined,
            readBusyEnter: () => false,
            active: true,
            stopSequenceMs: 500,
          })
          await new Promise((done) => setTimeout(done, 100))
          window.__dswsTest.unmount(root)
          const afterNoUploadUnmount = (window.__dswsTest.draftCacheGet(sid)?.pendingFiles ?? []).map((f) => f.name)

          // 3. Mount a third time with a settling upload service: queued.txt resumes and finishes.
          const readyUpload = {
            upload: async (_s, file) => ({
              ok: true,
              value: { receiptId: 'rcpt-resumed', file: { bytes: file.size } },
            }),
          }
          window.__dswsTest.render('cellView', root, {
            sessions,
            sessionId: sid,
            fileUpload: readyUpload,
            remote: undefined,
            readBusyEnter: () => false,
            active: true,
            stopSequenceMs: 500,
          })
          await new Promise((done) => setTimeout(done, 200))
          const filesText = root.querySelector('[data-dsws-files]')?.innerText ?? ''
          const readyReceipts = (window.__dswsTest.draftCacheGet(sid)?.readyFiles ?? []).map((f) => f.receiptId)
          const remainingPending = window.__dswsTest.draftCacheGet(sid)?.pendingFiles?.length ?? -1
          return {
            afterImmediateUnmount,
            afterNoUploadUnmount,
            filesText,
            readyReceipts,
            remainingPending,
          }
        } finally {
          window.__dswsTest.unmount(root)
          window.__dswsTest.clearDraftCache()
          root.remove()
        }
      })()`,
    )
    assert.equal(result.afterImmediateUnmount.uploadCalls, 1)
    assert.equal(
      result.afterImmediateUnmount.sawEmptyDuringMount,
      false,
      'mount commit sync must not clear pendingFiles before resumed rows commit',
    )
    assert.deepEqual(result.afterImmediateUnmount.pendingNames, ['queued.txt'])
    assert.deepEqual(result.afterNoUploadUnmount, ['queued.txt'])
    assert.ok(result.filesText.includes('queued.txt'))
    assert.deepEqual(result.readyReceipts, ['rcpt-resumed'])
    assert.equal(result.remainingPending, 0)
  })

  it('guards in-flight send settlement by revision and aborts image encoding on unmount', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const wasInSplit = window.__dswsInSplit === true
        if (wasInSplit) {
          window.__dswsToggle?.()
          await new Promise((done) => setTimeout(done, 100))
        }
        const prevLayout = localStorage.getItem('dsws-layout')
        const prevMode = window.__dswsTest.getMode()
        const prevGeo = window.__dswsTest.getGeometry()
        window.__dswsTest.clearDraftCache()
        window.__dswsTest.resetDraftSync()
        localStorage.removeItem('dsws.draft.A')
        localStorage.removeItem('dsws.draft.B')
        const root = document.createElement('div')
        root.style.width = '800px'
        root.style.height = '400px'
        document.body.append(root)
        const imgRoot = document.createElement('div')
        imgRoot.style.width = '400px'
        imgRoot.style.height = '300px'
        document.body.append(imgRoot)
        try {
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(1, 2)
          localStorage.setItem(
            'dsws-layout',
            JSON.stringify({
              rows: 1,
              cols: 2,
              cells: [{ t: 'session', id: 'A' }, { t: 'session', id: 'B' }],
              activeCell: 0,
              mode: 'review',
              inSplit: true,
            }),
          )
          window.__dswsTest.setMode('review')
          const resolvers = new Map()
          const catalogSnap = {
            phase: 'ready',
            ids: ['A', 'B', 'X', 'Y'],
            byId: {
              A: { id: 'A', title: 'Session A', running: false },
              B: { id: 'B', title: 'Session B', running: false },
              X: { id: 'X', title: 'Session X', running: false },
              Y: { id: 'Y', title: 'Session Y', running: false },
            },
          }
          const wsSnap = { phase: 'ready', items: [], archivedSessionIds: [] }
          const snaps = new Map()
          const eventSnap = { entries: [] }
          const retainInfoSnap = { retainedBy: {} }
          const sessions = {
            list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
            retain: (id) => {
              if (!snaps.has(id)) snaps.set(id, { running: false })
              return {
                ready: Promise.resolve({
                  session: {
                    sessionId: id,
                    subscribe: () => () => {},
                    getSnapshot: () => snaps.get(id),
                    prompt: () =>
                      new Promise((resolve) => {
                        resolvers.set(id, resolve)
                      }),
                  },
                  eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
                }),
                release: () => {},
              }
            },
            retainInfo: () => ({ subscribe: () => () => {}, getSnapshot: () => retainInfoSnap }),
            create: async () => 'unused',
          }
          const workspaces = { list: { subscribe: () => () => {}, getSnapshot: () => wsSnap } }
          let statusSnap = new Map()
          const statusListeners = new Set()
          const setPending = (ids) => {
            const next = new Map()
            for (const id of ids) {
              next.set(id, {
                pendingInteraction: {
                  kind: 'approval',
                  key: 'app-' + id,
                  sessionId: id,
                  toolName: 'bash',
                  answerable: true,
                  answer: async () => {},
                },
              })
            }
            statusSnap = next
            for (const cb of statusListeners) cb()
          }
          const statusStore = {
            subscribe: (cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb) },
            getSnapshot: () => statusSnap,
          }
          window.__dswsTest.render('splitMain', root, {
            statusStore,
            __sessions: sessions,
            __workspaces: workspaces,
            __fileUpload: null,
            __uiSession: null,
            __uiWorkspace: { openSession: () => {} },
            __keepSplit: () => {},
            __remote: undefined,
            __readBusyEnter: () => false,
            __stopSequenceMs: 500,
          })
          const cells = () => [...root.querySelectorAll('.dsws-cell')]
          for (let i = 0; i < 25; i += 1) {
            if (Boolean(cells()[0]?.querySelector('textarea')) && Boolean(cells()[1]?.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          const typeIn = (cell, text) => {
            const area = cell.querySelector('textarea')
            setValue.call(area, text)
            area.dispatchEvent(new Event('input', { bubbles: true }))
          }

          // Start delayed sends on both A (will be edited after restore) and B (will stay unedited).
          typeIn(cells()[0], 'first send on A')
          typeIn(cells()[1], 'first send on B')
          await new Promise((done) => setTimeout(done, 50))
          cells()[0].querySelector('button[aria-label="发送"]')?.click()
          cells()[1].querySelector('button[aria-label="发送"]')?.click()
          await new Promise((done) => setTimeout(done, 60))

          // Evict both A and B.
          setPending(['X', 'Y'])
          await new Promise((done) => setTimeout(done, 100))

          // B's send succeeds while B is unmounted (and unedited): cache for B must clear.
          resolvers.get('B')?.({ ok: true })
          await new Promise((done) => setTimeout(done, 60))

          // Restore A (Y done -> [X, A]), edit a brand new draft in A, then settle A's OLD send.
          setPending(['X'])
          for (let i = 0; i < 25; i += 1) {
            if (Boolean(cells()[1]?.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          typeIn(cells()[1], 'brand new draft for A')
          await new Promise((done) => setTimeout(done, 50))
          resolvers.get('A')?.({ ok: true })
          await new Promise((done) => setTimeout(done, 80))

          // Restore B too (X done -> [B, A]) and also bounce A through another eviction/restore.
          setPending([])
          for (let i = 0; i < 25; i += 1) {
            if (Boolean(cells()[0]?.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          const bRestoredText = cells()[0].querySelector('textarea')?.value ?? 'MISSING'
          const aNewText = cells()[1].querySelector('textarea')?.value ?? 'MISSING'
          setPending(['X', 'Y'])
          await new Promise((done) => setTimeout(done, 80))
          setPending([])
          for (let i = 0; i < 25; i += 1) {
            if (Boolean(cells()[1]?.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          const aAfterSecondRestore = cells()[1].querySelector('textarea')?.value ?? 'MISSING'

          // Part 2: unmounting during async image encoding must abort before calling session.prompt().
          let encodePromptCalls = 0
          const imgSid = 's-encode-abort'
          const imgCatalog = {
            phase: 'ready',
            ids: [imgSid],
            byId: { [imgSid]: { id: imgSid, title: 'Img Session', running: false } },
          }
          const imgSnap = { running: false }
          const imgSessions = {
            list: { subscribe: () => () => {}, getSnapshot: () => imgCatalog },
            retain: () => ({
              ready: Promise.resolve({
                session: {
                  sessionId: imgSid,
                  subscribe: () => () => {},
                  getSnapshot: () => imgSnap,
                  prompt: async () => {
                    encodePromptCalls += 1
                    return { ok: true }
                  },
                },
                eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
              }),
              release: () => {},
            }),
          }
          const pngBytes = Uint8Array.from(
            atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII='),
            (c) => c.charCodeAt(0),
          )
          window.__dswsTest.draftCachePatch(imgSid, {
            imageFiles: [new File([pngBytes], 'encode.png', { type: 'image/png' })],
          })
          const OrigFileReader = window.FileReader
          let finishRead = null
          window.FileReader = class SlowFileReader {
            readAsDataURL() {
              finishRead = () => {
                this.result = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII='
                this.onload?.()
              }
            }
          }
          try {
            window.__dswsTest.render('cellView', imgRoot, {
              sessions: imgSessions,
              sessionId: imgSid,
              fileUpload: null,
              remote: undefined,
              readBusyEnter: () => false,
              active: true,
              stopSequenceMs: 500,
            })
            for (let i = 0; i < 25; i += 1) {
              if (Boolean(imgRoot.querySelector('[data-dsws-draft-thumb]'))) break
              await new Promise((done) => setTimeout(done, 40))
            }
            imgRoot.querySelector('button[aria-label="发送"]')?.click()
            await new Promise((done) => setTimeout(done, 40))
            // Unmount while image encoding is still pending, then let FileReader finish.
            window.__dswsTest.unmount(imgRoot)
            finishRead?.()
            await new Promise((done) => setTimeout(done, 80))
          } finally {
            window.FileReader = OrigFileReader
          }
          const imgStillCached = (window.__dswsTest.draftCacheGet(imgSid)?.imageFiles ?? []).length

          return {
            bRestoredText,
            aNewText,
            aAfterSecondRestore,
            encodePromptCalls,
            imgStillCached,
          }
        } finally {
          window.__dswsTest.unmount(root)
          window.__dswsTest.unmount(imgRoot)
          window.__dswsTest.clearDraftCache()
          window.__dswsTest.resetDraftSync()
          localStorage.removeItem('dsws.draft.A')
          localStorage.removeItem('dsws.draft.B')
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(prevGeo.rows, prevGeo.cols)
          window.__dswsTest.setMode(prevMode)
          if (prevLayout === null) localStorage.removeItem('dsws-layout')
          else localStorage.setItem('dsws-layout', prevLayout)
          root.remove()
          imgRoot.remove()
        }
      })()`,
    )
    assert.equal(result.bRestoredText, '', 'accepted old send on unedited B must not resurrect')
    assert.equal(result.aNewText, 'brand new draft for A')
    assert.equal(result.aAfterSecondRestore, 'brand new draft for A')
    assert.equal(result.encodePromptCalls, 0, 'unmounting during encode must abort before prompt')
    assert.equal(result.imgStillCached, 1, 'aborted image send must keep cached image draft')
  })

  it('syncs drafts across two tiles bound to one Session and pairs blob URL create/revoke', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        window.__dswsTest.clearDraftCache()
        const sid = 's-two-tiles-sync'
        const root1 = document.createElement('div')
        const root2 = document.createElement('div')
        root1.style.height = '300px'
        root2.style.height = '300px'
        document.body.append(root1, root2)
        const origCreate = URL.createObjectURL.bind(URL)
        const origRevoke = URL.revokeObjectURL.bind(URL)
        const createdUrls = []
        const revokedUrls = []
        URL.createObjectURL = (blob) => {
          const url = origCreate(blob)
          createdUrls.push(url)
          return url
        }
        URL.revokeObjectURL = (url) => {
          revokedUrls.push(url)
          return origRevoke(url)
        }
        const catalogSnap = {
          phase: 'ready',
          ids: [sid],
          byId: { [sid]: { id: sid, title: 'Shared Session', running: false } },
        }
        const sessionSnap = { running: false }
        const eventSnap = { entries: [] }
        const binding = {
          session: {
            sessionId: sid,
            subscribe: () => () => {},
            getSnapshot: () => sessionSnap,
            prompt: async () => ({ ok: true }),
          },
          eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
        }
        const sessions = {
          list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
          retain: () => ({ ready: Promise.resolve(binding), release: () => {} }),
        }
        const fileUpload = {
          upload: async (_s, file) => ({
            ok: true,
            value: { receiptId: 'rcpt-' + file.name, file: { bytes: file.size } },
          }),
        }
        const props = {
          sessions,
          sessionId: sid,
          fileUpload,
          remote: undefined,
          readBusyEnter: () => false,
          active: true,
          stopSequenceMs: 500,
        }
        try {
          window.__dswsTest.render('cellView', root1, props)
          window.__dswsTest.render('cellView', root2, props)
          for (let i = 0; i < 25; i += 1) {
            if (Boolean(root1.querySelector('textarea')) && Boolean(root2.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          const area1 = root1.querySelector('textarea')
          setValue.call(area1, 'unified draft text')
          area1.dispatchEvent(new Event('input', { bubbles: true }))

          const pngBytes = Uint8Array.from(
            atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII='),
            (c) => c.charCodeAt(0),
          )
          const inputs2 = root2.querySelectorAll('input[type="file"]')
          const imgTransfer = new DataTransfer()
          imgTransfer.items.add(new File([pngBytes], 'sync.png', { type: 'image/png' }))
          inputs2[0].files = imgTransfer.files
          inputs2[0].dispatchEvent(new Event('change', { bubbles: true }))
          const docTransfer = new DataTransfer()
          docTransfer.items.add(new File(['sync body'], 'sync.txt', { type: 'text/plain' }))
          inputs2[1].files = docTransfer.files
          inputs2[1].dispatchEvent(new Event('change', { bubbles: true }))
          await new Promise((done) => setTimeout(done, 150))

          const tile1 = {
            text: root1.querySelector('textarea')?.value ?? '',
            images: [...root1.querySelectorAll('[data-dsws-draft-thumb]')].map((img) => img.alt),
            files: root1.querySelector('[data-dsws-files]')?.innerText ?? '',
          }
          const tile2 = {
            text: root2.querySelector('textarea')?.value ?? '',
            images: [...root2.querySelectorAll('[data-dsws-draft-thumb]')].map((img) => img.alt),
            files: root2.querySelector('[data-dsws-files]')?.innerText ?? '',
          }

          window.__dswsTest.unmount(root1)
          window.__dswsTest.unmount(root2)
          await new Promise((done) => setTimeout(done, 40))
          return {
            tile1,
            tile2,
            createdCount: createdUrls.length,
            revokedCount: revokedUrls.length,
          }
        } finally {
          window.__dswsTest.unmount(root1)
          window.__dswsTest.unmount(root2)
          URL.createObjectURL = origCreate
          URL.revokeObjectURL = origRevoke
          window.__dswsTest.clearDraftCache()
          window.__dswsTest.resetDraftSync()
          localStorage.removeItem('dsws.draft.' + sid)
          root1.remove()
          root2.remove()
        }
      })()`,
    )
    assert.equal(result.tile1.text, 'unified draft text')
    assert.deepEqual(result.tile1.images, ['sync.png'])
    assert.ok(result.tile1.files.includes('sync.txt'))
    assert.equal(result.tile2.text, 'unified draft text')
    assert.deepEqual(result.tile2.images, ['sync.png'])
    assert.ok(result.tile2.files.includes('sync.txt'))
    assert.ok(
      result.createdCount >= 2,
      `expected >= 2 created blob URLs, got ${result.createdCount}`,
    )
    assert.equal(result.revokedCount, result.createdCount, 'every created blob URL must be revoked')
  })

  it('preserves concurrent slow uploads across sibling tiles, blocks premature send, and syncs expand purely', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        window.__dswsTest.clearDraftCache()
        const sid = 's-two-tiles-concurrent-upload'
        const root1 = document.createElement('div')
        const root2 = document.createElement('div')
        const root3 = document.createElement('div')
        root1.style.height = '300px'
        root2.style.height = '300px'
        root3.style.height = '300px'
        document.body.append(root1, root2, root3)

        const origConsoleError = console.error.bind(console)
        const consoleErrors = []
        console.error = (...args) => {
          consoleErrors.push(args.map((arg) => String(arg)).join(' '))
          origConsoleError(...args)
        }

        const catalogSnap = {
          phase: 'ready',
          ids: [sid],
          byId: { [sid]: { id: sid, title: 'Concurrent Upload Session', running: false } },
        }
        const sessionSnap = { running: false }
        const eventSnap = { entries: [] }
        let promptCalls = 0
        const binding = {
          session: {
            sessionId: sid,
            subscribe: () => () => {},
            getSnapshot: () => sessionSnap,
            prompt: async () => {
              promptCalls += 1
              return { ok: true }
            },
          },
          eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
        }
        const sessions = {
          list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
          retain: () => ({ ready: Promise.resolve(binding), release: () => {} }),
        }
        let allowSlowSettle = false
        let slowAttempts = 0
        const fileUpload = {
          upload: async (_s, file, _name, signal) => {
            if (file.name === 'slow.txt') {
              slowAttempts += 1
              if (!allowSlowSettle) {
                return await new Promise((resolve) => {
                  signal?.addEventListener('abort', () => resolve({ ok: false, error: 'aborted' }))
                })
              }
            }
            return {
              ok: true,
              value: { receiptId: 'rcpt-' + file.name, file: { bytes: file.size } },
            }
          },
        }
        const props = {
          sessions,
          sessionId: sid,
          fileUpload,
          remote: undefined,
          readBusyEnter: () => false,
          active: true,
          stopSequenceMs: 500,
        }

        try {
          window.__dswsTest.render('cellView', root1, props)
          window.__dswsTest.render('cellView', root2, props)
          for (let i = 0; i < 25; i += 1) {
            if (Boolean(root1.querySelector('textarea')) && Boolean(root2.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }

          // Start a slow upload on tile 1.
          const slowTransfer = new DataTransfer()
          slowTransfer.items.add(new File(['slow body'], 'slow.txt', { type: 'text/plain' }))
          const fileInput1 = root1.querySelectorAll('input[type="file"]')[1]
          fileInput1.files = slowTransfer.files
          fileInput1.dispatchEvent(new Event('change', { bubbles: true }))
          await new Promise((done) => setTimeout(done, 80))

          // On tile 2, type text and upload fast.txt (settles immediately and syncs).
          const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          const area2 = root2.querySelector('textarea')
          setValue.call(area2, 'do not send early')
          area2.dispatchEvent(new Event('input', { bubbles: true }))
          const fastTransfer = new DataTransfer()
          fastTransfer.items.add(new File(['fast body'], 'fast.txt', { type: 'text/plain' }))
          const fileInput2 = root2.querySelectorAll('input[type="file"]')[1]
          fileInput2.files = fastTransfer.files
          fileInput2.dispatchEvent(new Event('change', { bubbles: true }))
          await new Promise((done) => setTimeout(done, 150))

          const pendingAfterFastSync = (window.__dswsTest.draftCacheGet(sid)?.pendingFiles ?? []).map(
            (file) => file.name,
          )
          const tile1FilesText = root1.querySelector('[data-dsws-files]')?.innerText ?? ''
          const tile2SendBtn = area2.nextElementSibling?.nextElementSibling
          const tile2SendDisabled = tile2SendBtn?.disabled === true
          tile2SendBtn?.click()
          await new Promise((done) => setTimeout(done, 50))
          const promptCallsWhileSlowUploading = promptCalls

          // Toggle expand on tile 1 and ensure tile 2 syncs without React cross-render warnings.
          const expandBtn1 = root1.querySelector('textarea')?.nextElementSibling
          const expandBtn2 = area2.nextElementSibling
          expandBtn1?.click()
          await new Promise((done) => setTimeout(done, 80))
          const expanded1 = expandBtn1?.getAttribute('aria-expanded')
          const expanded2 = expandBtn2?.getAttribute('aria-expanded')

          // Unmount both tiles; slow.txt must remain cached in pendingFiles for remount resume.
          window.__dswsTest.unmount(root1)
          window.__dswsTest.unmount(root2)
          await new Promise((done) => setTimeout(done, 60))
          const pendingAfterBothUnmount = (window.__dswsTest.draftCacheGet(sid)?.pendingFiles ?? []).map(
            (file) => file.name,
          )

          // Remount on tile 3 with slow.txt allowed to settle; both files become ready.
          allowSlowSettle = true
          window.__dswsTest.render('cellView', root3, props)
          for (let i = 0; i < 25; i += 1) {
            const cached = window.__dswsTest.draftCacheGet(sid)
            if (cached && cached.pendingFiles.length === 0 && cached.readyFiles.length === 2) break
            await new Promise((done) => setTimeout(done, 40))
          }
          const tile3FilesText = root3.querySelector('[data-dsws-files]')?.innerText ?? ''
          const tile3SendDisabled =
            root3.querySelector('textarea')?.nextElementSibling?.nextElementSibling?.disabled === true
          const readyNamesAfterResume = (window.__dswsTest.draftCacheGet(sid)?.readyFiles ?? []).map(
            (file) => file.name,
          )

          return {
            pendingAfterFastSync,
            tile1HasFast: tile1FilesText.includes('fast.txt'),
            tile1HasSlow: tile1FilesText.includes('slow.txt'),
            tile2SendDisabled,
            promptCallsWhileSlowUploading,
            expanded1,
            expanded2,
            renderWarnings: consoleErrors.filter((line) =>
              line.includes('Cannot update a component'),
            ),
            pendingAfterBothUnmount,
            readyNamesAfterResume,
            tile3HasFast: tile3FilesText.includes('fast.txt'),
            tile3HasSlow: tile3FilesText.includes('slow.txt'),
            tile3SendDisabled,
            slowAttempts,
          }
        } finally {
          window.__dswsTest.unmount(root1)
          window.__dswsTest.unmount(root2)
          window.__dswsTest.unmount(root3)
          console.error = origConsoleError
          window.__dswsTest.clearDraftCache()
          window.__dswsTest.resetDraftSync()
          localStorage.removeItem('dsws.draft.' + sid)
          root1.remove()
          root2.remove()
          root3.remove()
        }
      })()`,
    )
    assert.deepEqual(result.pendingAfterFastSync, ['slow.txt'])
    assert.equal(result.tile1HasFast, true)
    assert.equal(result.tile1HasSlow, true)
    assert.equal(
      result.tile2SendDisabled,
      true,
      'sibling tile must stay blocked while slow upload is active',
    )
    assert.equal(result.promptCallsWhileSlowUploading, 0)
    assert.equal(result.expanded1, 'true')
    assert.equal(result.expanded2, 'true')
    assert.deepEqual(result.renderWarnings, [])
    assert.deepEqual(result.pendingAfterBothUnmount, ['slow.txt'])
    assert.deepEqual(result.readyNamesAfterResume.sort(), ['fast.txt', 'slow.txt'])
    assert.equal(result.tile3HasFast, true)
    assert.equal(result.tile3HasSlow, true)
    assert.equal(result.tile3SendDisabled, false, 'send must unlock once resumed upload settles')
    assert.ok(result.slowAttempts >= 2)
  })

  it('merges same-tick ready uploads across sibling tiles and removes only the deleted file', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        window.__dswsTest.clearDraftCache()
        const sid = 's-two-tiles-same-tick-ready'
        const root1 = document.createElement('div')
        const root2 = document.createElement('div')
        root1.style.height = '300px'
        root2.style.height = '300px'
        document.body.append(root1, root2)

        const catalogSnap = {
          phase: 'ready',
          ids: [sid],
          byId: { [sid]: { id: sid, title: 'Same Tick Session', running: false } },
        }
        const sessionSnap = { running: false }
        const eventSnap = { entries: [] }
        const binding = {
          session: {
            sessionId: sid,
            subscribe: () => () => {},
            getSnapshot: () => sessionSnap,
            prompt: async () => ({ ok: true }),
          },
          eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
        }
        const sessions = {
          list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
          retain: () => ({ ready: Promise.resolve(binding), release: () => {} }),
        }
        const resolvers = new Map()
        const fileUpload = {
          upload: (_s, file) =>
            new Promise((resolve) => {
              resolvers.set(file.name, () =>
                resolve({
                  ok: true,
                  value: { receiptId: 'rcpt-' + file.name, file: { bytes: file.size } },
                }),
              )
            }),
        }
        const props = {
          sessions,
          sessionId: sid,
          fileUpload,
          remote: undefined,
          readBusyEnter: () => false,
          active: true,
          stopSequenceMs: 500,
        }

        try {
          window.__dswsTest.render('cellView', root1, props)
          window.__dswsTest.render('cellView', root2, props)
          for (let i = 0; i < 25; i += 1) {
            if (Boolean(root1.querySelector('textarea')) && Boolean(root2.querySelector('textarea'))) break
            await new Promise((done) => setTimeout(done, 40))
          }

          const transferA = new DataTransfer()
          transferA.items.add(new File(['body a'], 'a.txt', { type: 'text/plain' }))
          const input1 = root1.querySelectorAll('input[type="file"]')[1]
          input1.files = transferA.files
          input1.dispatchEvent(new Event('change', { bubbles: true }))

          const transferB = new DataTransfer()
          transferB.items.add(new File(['body b'], 'b.txt', { type: 'text/plain' }))
          const input2 = root2.querySelectorAll('input[type="file"]')[1]
          input2.files = transferB.files
          input2.dispatchEvent(new Event('change', { bubbles: true }))

          for (let i = 0; i < 25; i += 1) {
            if (resolvers.has('a.txt') && resolvers.has('b.txt')) break
            await new Promise((done) => setTimeout(done, 30))
          }

          // Resolve both uploads back-to-back in the exact same synchronous stack.
          resolvers.get('a.txt')()
          resolvers.get('b.txt')()
          await new Promise((done) => setTimeout(done, 150))

          const cacheAfterBoth = (window.__dswsTest.draftCacheGet(sid)?.readyFiles ?? []).map(
            (row) => row.receiptId,
          )
          const tile1AfterBoth = root1.querySelector('[data-dsws-files]')?.innerText ?? ''
          const tile2AfterBoth = root2.querySelector('[data-dsws-files]')?.innerText ?? ''

          // Manually remove a.txt from tile 1; b.txt must remain in cache and on both tiles.
          const removeButtons = [...root1.querySelectorAll('[data-dsws-files] button')]
          const removeA = removeButtons.find((btn) => btn.closest('div,span')?.innerText?.includes('a.txt')) ?? removeButtons[0]
          removeA?.click()
          await new Promise((done) => setTimeout(done, 120))

          const cacheAfterRemoveA = (window.__dswsTest.draftCacheGet(sid)?.readyFiles ?? []).map(
            (row) => row.receiptId,
          )
          const tile1AfterRemoveA = root1.querySelector('[data-dsws-files]')?.innerText ?? ''
          const tile2AfterRemoveA = root2.querySelector('[data-dsws-files]')?.innerText ?? ''

          return {
            cacheAfterBoth,
            tile1HasA: tile1AfterBoth.includes('a.txt'),
            tile1HasB: tile1AfterBoth.includes('b.txt'),
            tile2HasA: tile2AfterBoth.includes('a.txt'),
            tile2HasB: tile2AfterBoth.includes('b.txt'),
            cacheAfterRemoveA,
            tile1StillHasA: tile1AfterRemoveA.includes('a.txt'),
            tile1StillHasB: tile1AfterRemoveA.includes('b.txt'),
            tile2StillHasA: tile2AfterRemoveA.includes('a.txt'),
            tile2StillHasB: tile2AfterRemoveA.includes('b.txt'),
          }
        } finally {
          window.__dswsTest.unmount(root1)
          window.__dswsTest.unmount(root2)
          window.__dswsTest.clearDraftCache()
          root1.remove()
          root2.remove()
        }
      })()`,
    )
    assert.deepEqual(result.cacheAfterBoth.sort(), ['rcpt-a.txt', 'rcpt-b.txt'])
    assert.equal(result.tile1HasA, true)
    assert.equal(result.tile1HasB, true)
    assert.equal(result.tile2HasA, true)
    assert.equal(result.tile2HasB, true)
    assert.deepEqual(result.cacheAfterRemoveA, ['rcpt-b.txt'])
    assert.equal(result.tile1StillHasA, false)
    assert.equal(result.tile1StillHasB, true)
    assert.equal(result.tile2StillHasA, false)
    assert.equal(result.tile2StillHasB, true)
  })

  it('integrates draft-store mirror push and review eviction without text resurrection or race loss', async () => {
    const result = await evaluate(
      page,
      `(async () => {
        const wasInSplit = window.__dswsInSplit === true
        if (wasInSplit) {
          window.__dswsToggle?.()
          await new Promise((done) => setTimeout(done, 100))
        }
        const prevLayout = localStorage.getItem('dsws-layout')
        const prevMode = window.__dswsTest.getMode()
        const prevGeo = window.__dswsTest.getGeometry()
        window.__dswsTest.clearDraftCache()
        window.__dswsTest.resetDraftSync()
        localStorage.removeItem('dsws.draft.A')
        localStorage.removeItem('dsws.draft.B')

        const root = document.createElement('div')
        root.style.width = '800px'
        root.style.height = '400px'
        document.body.append(root)

        const mainDrafts = { A: '', B: '' }
        const mirrorListeners = { A: new Set(), B: new Set() }
        const mirrorSnaps = { A: { draft: '' }, B: { draft: '' } }
        const setMainDraft = (id, text) => {
          mainDrafts[id] = text
          mirrorSnaps[id] = { draft: text }
          for (const cb of mirrorListeners[id] ?? []) cb()
        }
        const conversation = {
          input: {
            for: (scope) => {
              const id = scope?.sessionId ?? 'A'
              return {
                state: {
                  subscribe: (cb) => {
                    if (!mirrorListeners[id]) mirrorListeners[id] = new Set()
                    mirrorListeners[id].add(cb)
                    return () => mirrorListeners[id].delete(cb)
                  },
                  getSnapshot: () => mirrorSnaps[id] ?? { draft: '' },
                },
              }
            },
            requestDraftInitialization: (binding, { prompt }) => {
              const id = binding?.session?.sessionId ?? 'A'
              if ((mainDrafts[id] ?? '').trim() !== '') return 'preserved'
              setMainDraft(id, prompt)
              return 'applied'
            },
          },
        }

        const catalogSnap = {
          phase: 'ready',
          ids: ['A', 'B', 'X', 'Y'],
          byId: {
            A: { id: 'A', title: 'Session A', running: false },
            B: { id: 'B', title: 'Session B', running: false },
            X: { id: 'X', title: 'Session X', running: false },
            Y: { id: 'Y', title: 'Session Y', running: false },
          },
        }
        const wsSnap = { phase: 'ready', items: [], archivedSessionIds: [] }
        const snaps = new Map()
        const eventSnap = { entries: [] }
        const retainInfoSnap = { retainedBy: {} }
        let holdPrompt = false
        let resolveHeldPrompt = null
        const sessions = {
          list: { subscribe: () => () => {}, getSnapshot: () => catalogSnap },
          scope: (id) => ({ sessionId: id }),
          retain: (id) => {
            if (!snaps.has(id)) snaps.set(id, { running: false })
            return {
              ready: Promise.resolve({
                session: {
                  sessionId: id,
                  subscribe: () => () => {},
                  getSnapshot: () => snaps.get(id),
                  prompt: () => {
                    if (holdPrompt && id === 'A') {
                      return new Promise((resolve) => {
                        resolveHeldPrompt = resolve
                      })
                    }
                    return Promise.resolve({ ok: true })
                  },
                },
                eventSource: { subscribe: () => () => {}, getSnapshot: () => eventSnap },
              }),
              release: () => {},
            }
          },
          retainInfo: () => ({ subscribe: () => () => {}, getSnapshot: () => retainInfoSnap }),
          create: async () => 'unused',
        }
        const workspaces = { list: { subscribe: () => () => {}, getSnapshot: () => wsSnap } }
        let statusSnap = new Map()
        const statusListeners = new Set()
        const setPending = (ids) => {
          const next = new Map()
          for (const id of ids) {
            next.set(id, {
              pendingInteraction: {
                kind: 'approval',
                key: 'app-' + id,
                sessionId: id,
                toolName: 'bash',
                answerable: true,
                answer: async () => {},
              },
            })
          }
          statusSnap = next
          for (const cb of statusListeners) cb()
        }
        const statusStore = {
          subscribe: (cb) => {
            statusListeners.add(cb)
            return () => statusListeners.delete(cb)
          },
          getSnapshot: () => statusSnap,
        }
        const fileUpload = {
          upload: async (_s, file) => ({
            ok: true,
            value: { receiptId: 'rcpt-' + file.name, file: { bytes: file.size } },
          }),
        }
        const mountSplit = () => {
          window.__dswsTest.render('splitMain', root, {
            statusStore,
            __sessions: sessions,
            __workspaces: workspaces,
            __fileUpload: fileUpload,
            __uiSession: null,
            __uiWorkspace: { openSession: () => {} },
            __keepSplit: () => {},
            __remote: undefined,
            __readBusyEnter: () => false,
            __stopSequenceMs: 500,
            __getConversation: () => conversation,
          })
        }
        const cells = () => [...root.querySelectorAll('.dsws-cell')]
        const findCell = (title) =>
          cells().find((cell) => (cell.querySelector('[data-dsws-header]')?.innerText ?? '').includes(title))
        const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        const typeInCell = (cell, text) => {
          const area = cell.querySelector('textarea')
          setValue.call(area, text)
          area.dispatchEvent(new Event('input', { bubbles: true }))
        }
        const waitBoth = async () => {
          for (let i = 0; i < 25; i += 1) {
            if (Boolean(cells()[0]?.querySelector('textarea')) && Boolean(cells()[1]?.querySelector('textarea'))) return
            await new Promise((done) => setTimeout(done, 40))
          }
        }
        const evictAndRestore = async () => {
          setPending(['X', 'Y'])
          await new Promise((done) => setTimeout(done, 120))
          setPending(['X'])
          await new Promise((done) => setTimeout(done, 100))
          setPending([])
          await waitBoth()
          await new Promise((done) => setTimeout(done, 80))
        }
        const pngBytes = Uint8Array.from(
          atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII='),
          (c) => c.charCodeAt(0),
        )

        try {
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(1, 2)
          localStorage.setItem(
            'dsws-layout',
            JSON.stringify({
              rows: 1,
              cols: 2,
              cells: [{ t: 'session', id: 'A' }, { t: 'session', id: 'B' }],
              activeCell: 0,
              mode: 'review',
              inSplit: true,
            }),
          )
          window.__dswsTest.setMode('review')
          mountSplit()
          await waitBoth()

          // 1. Push A's draft to main -> clears A -> review eviction + restore + full remount:
          // A's pushed text must NEVER resurrect from any cache.
          typeInCell(findCell('Session A'), 'pushed to main only')
          await new Promise((done) => setTimeout(done, 80))
          findCell('Session A').querySelector('[data-dsws-mirror-action="push"]')?.click()
          await new Promise((done) => setTimeout(done, 80))
          const mainAfterPush = mainDrafts.A
          const cellAfterPush = findCell('Session A').querySelector('textarea')?.value ?? 'MISSING'

          await evictAndRestore()
          const cellAfterEvictRestore = findCell('Session A').querySelector('textarea')?.value ?? 'MISSING'
          const storageAfterEvictRestore = localStorage.getItem('dsws.draft.A')

          // Full unmount + remount simulating reload.
          window.__dswsTest.unmount(root)
          await new Promise((done) => setTimeout(done, 40))
          mountSplit()
          await waitBoth()
          const cellAfterReload = findCell('Session A').querySelector('textarea')?.value ?? 'MISSING'

          // 2. Stage text + image + file on A -> review eviction + restore keeps all three.
          setMainDraft('A', '')
          const cellA = findCell('Session A')
          typeInCell(cellA, 'keep text across eviction')
          const inputsA = cellA.querySelectorAll('input[type="file"]')
          const imgTransfer = new DataTransfer()
          imgTransfer.items.add(new File([pngBytes], 'shot.png', { type: 'image/png' }))
          inputsA[0].files = imgTransfer.files
          inputsA[0].dispatchEvent(new Event('change', { bubbles: true }))
          const docTransfer = new DataTransfer()
          docTransfer.items.add(new File(['doc body'], 'doc.txt', { type: 'text/plain' }))
          inputsA[1].files = docTransfer.files
          inputsA[1].dispatchEvent(new Event('change', { bubbles: true }))
          await new Promise((done) => setTimeout(done, 150))

          await evictAndRestore()
          const restoredA = findCell('Session A')
          const restoredBundle = {
            text: restoredA.querySelector('textarea')?.value ?? 'MISSING',
            images: [...restoredA.querySelectorAll('[data-dsws-draft-thumb]')].map((img) => img.alt),
            files: restoredA.querySelector('[data-dsws-files]')?.innerText ?? '',
          }

          // 3. Start delayed send on A with main draft present -> mirror pull button locks;
          // evict + restore + edit new text & new image -> old send resolves without wiping new edits.
          setMainDraft('A', 'main draft waiting')
          await new Promise((done) => setTimeout(done, 60))
          holdPrompt = true
          restoredA.querySelector('button[aria-label="发送"]')?.click()
          for (let i = 0; i < 25; i += 1) {
            if (resolveHeldPrompt !== null) break
            await new Promise((done) => setTimeout(done, 30))
          }
          const pullDisabledWhileSending =
            restoredA.querySelector('[data-dsws-mirror-action="pull"]')?.disabled === true

          await evictAndRestore()
          const editedA = findCell('Session A')
          typeInCell(editedA, 'edited after restore')
          const newImgTransfer = new DataTransfer()
          newImgTransfer.items.add(new File([pngBytes], 'fresh.png', { type: 'image/png' }))
          const imgInputAfter = editedA.querySelectorAll('input[type="file"]')[0]
          imgInputAfter.files = newImgTransfer.files
          imgInputAfter.dispatchEvent(new Event('change', { bubbles: true }))
          await new Promise((done) => setTimeout(done, 120))

          // Settle the old delayed send now: neither new text nor new image may be deleted.
          resolveHeldPrompt?.({ ok: true })
          await new Promise((done) => setTimeout(done, 120))
          await evictAndRestore()
          const finalA = findCell('Session A')
          const finalBundle = {
            text: finalA.querySelector('textarea')?.value ?? 'MISSING',
            images: [...finalA.querySelectorAll('[data-dsws-draft-thumb]')].map((img) => img.alt),
          }

          return {
            mainAfterPush,
            cellAfterPush,
            cellAfterEvictRestore,
            storageAfterEvictRestore,
            cellAfterReload,
            restoredBundle,
            pullDisabledWhileSending,
            finalBundle,
          }
        } finally {
          window.__dswsTest.unmount(root)
          window.__dswsTest.clearDraftCache()
          window.__dswsTest.resetDraftSync()
          localStorage.removeItem('dsws.draft.A')
          localStorage.removeItem('dsws.draft.B')
          window.__dswsTest.setMode('display')
          window.__dswsTest.setGeometry(prevGeo.rows, prevGeo.cols)
          window.__dswsTest.setMode(prevMode)
          if (prevLayout === null) localStorage.removeItem('dsws-layout')
          else localStorage.setItem('dsws-layout', prevLayout)
          root.remove()
        }
      })()`,
    )
    assert.equal(result.mainAfterPush, 'pushed to main only')
    assert.equal(result.cellAfterPush, '')
    assert.equal(
      result.cellAfterEvictRestore,
      '',
      'pushed draft must not resurrect after review eviction',
    )
    assert.equal(result.storageAfterEvictRestore, null)
    assert.equal(result.cellAfterReload, '', 'pushed draft must not resurrect after reload')
    assert.equal(result.restoredBundle.text, 'keep text across eviction')
    assert.deepEqual(result.restoredBundle.images, ['shot.png'])
    assert.ok(result.restoredBundle.files.includes('doc.txt'))
    assert.equal(
      result.pullDisabledWhileSending,
      true,
      'mirror pull must stay locked while sending',
    )
    assert.equal(result.finalBundle.text, 'edited after restore')
    assert.ok(result.finalBundle.images.includes('fresh.png'))
  })
})

/** Stop one child process and wait for it to release files. */
function stop(child) {
  return new Promise((done) => {
    if (child === null || child.exitCode !== null) {
      done()
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done()
    }, 5000)
    child.once('exit', () => {
      clearTimeout(timer)
      done()
    })
    child.kill()
  })
}
