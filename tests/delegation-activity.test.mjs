import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { mock } from 'node:test'

import {
  FULL_POLL_EVERY,
  RECENT_LIST_LIMIT,
  activePollLimit,
  canStop,
  cancellationMessage,
  createLatestRequest,
  finishedSince,
  groupDelegationsByChat,
  isActive,
  isUnfinished,
  mergePolledWindow,
  openQuestion,
  startActivePolling,
  statusLabel,
  statusTone,
  watchAppVisibility,
} from '../delegationActivity.js'

test('only the newest detail request may update the expanded task', () => {
  const requests = createLatestRequest()
  const first = requests.begin()
  const second = requests.begin()

  assert.equal(first.signal.aborted, true)
  assert.equal(requests.isCurrent(first.sequence), false)
  assert.equal(requests.isCurrent(second.sequence), true)
})

test('polling detects one active-to-terminal transition', () => {
  assert.equal(finishedSince({ status: 'running' }, { status: 'completed' }), true)
  assert.equal(finishedSince({ status: 'completed' }, { status: 'completed' }), false)
  assert.equal(finishedSince({ status: 'running' }, { status: 'running' }), false)
})

test('stop feedback reflects the returned state', () => {
  assert.equal(cancellationMessage('running'), 'Stop requested')
  assert.equal(cancellationMessage('cancelled'), 'Task stopped')
  assert.equal(cancellationMessage('stopped'), 'Task stopped')
  assert.equal(cancellationMessage('completed'), 'Task had already finished')
})

test('delegation grouping keeps legacy runs separate and groups real chats', () => {
  const rows = [
    { id: 'r1', task_key: 'legacy one', provider: 'codex', status: 'completed' },
    { id: 'r2', task_key: 'legacy two', provider: 'claude', status: 'completed' },
    { id: 'r3', parent_chat_id: 'c1', parent_chat_title: 'Build Atlas', provider: 'codex', model: 'gpt', status: 'running' },
    { id: 'r4', parent_chat_id: 'c1', provider: 'claude', model: 'opus', status: 'completed' },
  ]

  const groups = groupDelegationsByChat(rows)

  assert.deepEqual(groups.map((group) => group.title), [
    'legacy one',
    'legacy two',
    'Build Atlas',
  ])
  assert.equal(groups[2].count, 2)
  assert.equal(groups[2].active, 1)
  assert.deepEqual(groups[2].providers, ['codex', 'claude'])
  assert.deepEqual(groups[2].runs.map((run) => run.id), ['r3', 'r4'])
})

test('compact header uses an inset hairline instead of an edge-to-edge border', () => {
  const source = readFileSync(new URL('../index.jsx', import.meta.url), 'utf8')
  assert.match(source, /\.sa-header-inner::after\s*\{[^}]*inset-inline:\s*16px/s)
  assert.doesNotMatch(source, /\.sa-header(-inner)?\s*\{[^}]*border-bottom/s)
})

const asked = (id = 'q1', extra = {}) => ({
  status: 'needs_input',
  question: { id, question: 'Which branch should I target?', options: ['main', 'develop'] },
  ...extra,
})

test('a helper waiting for an answer is unfinished but not executing', () => {
  assert.equal(isActive('needs_input'), false)
  assert.equal(isUnfinished('needs_input'), true)
  for (const status of ['starting', 'running', 'resuming', 'paused']) {
    assert.equal(isActive(status), true)
    assert.equal(isUnfinished(status), true)
  }
  for (const status of ['completed', 'failed', 'needs_review', 'stopped', 'cancelled', 'interrupted']) {
    assert.equal(isUnfinished(status), false)
  }
})

test('waiting helpers read as Needs an answer and unknown states are not failures', () => {
  assert.equal(statusLabel('needs_input'), 'Needs an answer')
  assert.equal(statusTone('needs_input'), 'waiting')
  assert.equal(statusLabel('needs_review'), 'needs review')
  assert.equal(statusTone('running'), 'active')
  assert.equal(statusTone('completed'), 'done')
  for (const status of ['failed', 'needs_review', 'stopped', 'cancelled', 'interrupted']) {
    assert.equal(statusTone(status), 'failed')
  }
  assert.equal(statusTone('some_future_state'), 'neutral')
})

test('the open question comes only from a waiting row', () => {
  assert.deepEqual(openQuestion(asked()), {
    id: 'q1', text: 'Which branch should I target?', options: ['main', 'develop'],
  })
  assert.equal(openQuestion({ status: 'running', question: asked().question }), null)
  assert.equal(openQuestion({ status: 'needs_input', question: null }), null)
  assert.equal(openQuestion({ status: 'needs_input' }), null)
  assert.deepEqual(
    openQuestion({ status: 'needs_input', question: { id: 'q2', question: 'Go?' } }).options, [],
  )
})

test('polling reloads detail across every question transition', () => {
  // Running -> asks: execution stopped, the question must appear.
  assert.equal(finishedSince({ status: 'running' }, asked()), true)
  // Still waiting on the same question: nothing new.
  assert.equal(finishedSince(asked(), asked()), false)
  // Answered and resumed: still executing, not finished.
  assert.equal(finishedSince(asked(), { status: 'running' }), false)
  // Answered and finished between polls.
  assert.equal(finishedSince(asked(), { status: 'completed' }), true)
  // Answered, then asked again between polls.
  assert.equal(finishedSince(asked('q1'), asked('q2')), true)
  // Explicitly stopped while waiting.
  assert.equal(finishedSince(asked(), { status: 'cancelled' }), true)
  // Terminal rows never re-trigger.
  assert.equal(finishedSince({ status: 'cancelled' }, { status: 'cancelled' }), false)
})

test('stopping a waiting helper is reported like stopping a running one', () => {
  assert.equal(cancellationMessage('needs_input'), 'Stop requested')
  assert.equal(cancellationMessage('cancelled'), 'Task stopped')
})

test('waiting helpers are counted apart from running helpers', () => {
  const groups = groupDelegationsByChat([
    { id: 'a', parent_chat_id: 'c1', status: 'running' },
    { id: 'b', parent_chat_id: 'c1', ...asked() },
    { id: 'c', parent_chat_id: 'c1', status: 'paused' },
    { id: 'd', parent_chat_id: 'c1', status: 'completed' },
  ])
  assert.equal(groups[0].active, 2)
  assert.equal(groups[0].waiting, 1)
  assert.equal(groups[0].count, 4)
})

test('the UI offers Stop for its own waiting helpers and keeps polling them', () => {
  const source = readFileSync(new URL('../index.jsx', import.meta.url), 'utf8')
  assert.match(source, /const cancelable = canStop\(row, appId\)/)
  assert.match(source, /\{cancelable && \(/)
  assert.match(source, /recent\.some\(\(row\) => isUnfinished\(row\.status\)\)/)
})

test('admitted and recovering source work stays active, polled, and stoppable', () => {
  for (const status of ['accepted', 'retrying']) {
    assert.equal(isActive(status), true)
    assert.equal(isUnfinished(status), true)
    assert.equal(statusTone(status), 'active')
    assert.equal(cancellationMessage(status), 'Stop requested')
  }
  assert.equal(finishedSince({ status: 'accepted' }, { status: 'running' }), false)
  assert.equal(finishedSince({ status: 'retrying' }, { status: 'completed' }), true)
  const [group] = groupDelegationsByChat([
    { id: 'a', parent_chat_id: 'c1', status: 'accepted' },
    { id: 'b', parent_chat_id: 'c1', status: 'retrying' },
    { id: 'c', parent_chat_id: 'c1', status: 'needs_input' },
  ])
  assert.equal(group.active, 2)
  assert.equal(group.waiting, 1)
})

test('Subagents offers Stop only for unfinished helpers it started itself', () => {
  assert.equal(canStop({ status: 'running', app_id: 102 }, 102), true)
  assert.equal(canStop({ status: 'needs_input', app_id: 102 }, '102'), true)
  // Helpers from other chats and apps are visible but stay with their owner.
  assert.equal(canStop({ status: 'running', app_id: null }, 102), false)
  assert.equal(canStop({ status: 'running', app_id: 7 }, 102), false)
  assert.equal(canStop({ status: 'completed', app_id: 102 }, 102), false)
})

test('active polling fetches only the window that reaches the oldest active run', () => {
  const rows = Array.from({ length: 150 }, (_, i) => ({ id: `d${i}`, status: 'completed' }))
  assert.equal(activePollLimit(rows), 20)
  rows[4].status = 'running'
  assert.equal(activePollLimit(rows), 25)
  rows[140].status = 'paused'
  assert.equal(activePollLimit(rows), 161)
  rows[149].status = 'starting'
  assert.equal(activePollLimit(rows.concat(rows)), RECENT_LIST_LIMIT)
})

test('a polled window updates its rows and keeps older rows without duplicates', () => {
  const previous = [
    { id: 'b', status: 'running' }, { id: 'a', status: 'completed' }, { id: 'old', status: 'failed' },
  ]
  const merged = mergePolledWindow(previous, [
    { id: 'c', status: 'starting' }, { id: 'b', status: 'completed' },
  ], 2)
  assert.deepEqual(merged.map((row) => `${row.id}:${row.status}`), [
    'c:starting', 'b:completed', 'a:completed', 'old:failed',
  ])
  const many = Array.from({ length: RECENT_LIST_LIMIT }, (_, i) => ({ id: `p${i}` }))
  assert.equal(mergePolledWindow(many, [{ id: 'new' }], 1).length, RECENT_LIST_LIMIT)
})

test('a row that vanished inside the polled window is dropped', () => {
  const previous = [{ id: 'c' }, { id: 'gone' }, { id: 'b' }, { id: 'a' }]
  assert.deepEqual(mergePolledWindow(previous, [{ id: 'c' }, { id: 'b' }], 2).map((row) => row.id),
    ['c', 'b', 'a'])
  assert.deepEqual(mergePolledWindow(previous, [{ id: 'c' }], 5).map((row) => row.id), ['c'],
    'a short window is the whole list')
})

test('a helper waiting for an answer keeps a narrow poll window', () => {
  const rows = Array.from({ length: 150 }, (_, i) => ({ id: `d${i}`, status: 'completed' }))
  rows[0].status = 'needs_input'
  assert.equal(activePollLimit(rows), 21)
})

test('an open run older than the active window is polled with it', () => {
  const rows = Array.from({ length: 120 }, (_, index) => ({
    id: `d${index}`,
    status: index === 0 ? 'running' : 'completed',
  }))
  assert.equal(activePollLimit(rows), 21)
  assert.equal(activePollLimit(rows, 'd90'), 111)
})

function visibilityHarness() {
  let report = null
  let watching = false
  return {
    watch(onChange) {
      watching = true
      report = onChange
      onChange(true)
      return () => { watching = false }
    },
    set(visible) { report(visible) },
    watching: () => watching,
  }
}

test('active polling reads the whole list periodically, so a reused older helper updates', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const polls = []
    const visibility = visibilityHarness()
    const stop = startActivePolling((full) => { polls.push(full) }, { intervalMs: 1000, watch: visibility.watch })
    for (let i = 0; i < FULL_POLL_EVERY; i += 1) {
      mock.timers.tick(1000)
      await new Promise(setImmediate)
    }
    assert.equal(polls.length, FULL_POLL_EVERY)
    assert.deepEqual(polls.map((full, index) => full ? index + 1 : 0).filter(Boolean), [FULL_POLL_EVERY])
    stop()
    for (let i = 0; i < 10; i += 1) mock.timers.tick(1000)
    assert.equal(polls.length, FULL_POLL_EVERY, 'a stopped poll never runs again')
    assert.equal(visibility.watching(), false)
  } finally {
    mock.timers.reset()
  }
})

test('active polling pauses while the app is hidden and reads everything on return', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const polls = []
    const visibility = visibilityHarness()
    const stop = startActivePolling((full) => { polls.push(full) }, { intervalMs: 1000, watch: visibility.watch })
    mock.timers.tick(1000)
    await new Promise(setImmediate)
    assert.deepEqual(polls, [false])
    visibility.set(false)
    for (let i = 0; i < 60; i += 1) mock.timers.tick(1000)
    assert.deepEqual(polls, [false], 'no polls while hidden')
    visibility.set(true)
    await new Promise(setImmediate)
    assert.deepEqual(polls, [false, true], 'returning reads the whole list at once')
    visibility.set(true)
    assert.equal(polls.length, 2, 'a repeated visible signal does not poll again')
    mock.timers.tick(1000)
    await new Promise(setImmediate)
    assert.deepEqual(polls, [false, true, false])
    stop()
  } finally {
    mock.timers.reset()
  }
})

test('visibility return queues one full refresh behind an unfinished poll', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    let settle
    const polls = []
    const visibility = visibilityHarness()
    const stop = startActivePolling((full) => {
      polls.push(full)
      if (polls.length === 1) return new Promise((resolve) => { settle = resolve })
    }, { intervalMs: 1000, watch: visibility.watch })
    mock.timers.tick(1000)
    visibility.set(false)
    visibility.set(true)
    assert.deepEqual(polls, [false], 'the return does not overlap the pending request')
    settle()
    await new Promise(setImmediate)
    assert.deepEqual(polls, [false, true], 'one full refresh follows the pending request')
    stop()
  } finally {
    mock.timers.reset()
  }
})

test('app visibility follows the Möbius frame signal, else the document', () => {
  const seen = []
  let frameListener = null
  const mobius = {
    runtimeFeatures: { frameVisibility: true },
    onVisibilityChange(cb) { frameListener = cb; cb(false); return () => { frameListener = null } },
  }
  const stopFrame = watchAppVisibility((visible) => seen.push(['frame', visible]), { mobius, doc: { hidden: false } })
  frameListener(true)
  stopFrame()
  assert.equal(frameListener, null)

  const doc = new EventTarget()
  doc.hidden = false
  const stopDoc = watchAppVisibility((visible) => seen.push(['doc', visible]), { mobius: {}, doc })
  doc.hidden = true
  doc.dispatchEvent(new Event('visibilitychange'))
  stopDoc()
  assert.deepEqual(seen, [['frame', false], ['frame', true], ['doc', true], ['doc', false]])
})

test('the delegation list polls through the visibility-aware scheduler', () => {
  const app = readFileSync(new URL('../index.jsx', import.meta.url), 'utf8')
  assert.match(app, /startActivePolling\(pollRecent\)/)
  assert.doesNotMatch(app, /setInterval\(pollRecent/)
})

function mountPollingEffect(rows, server) {
  const app = readFileSync(new URL('../index.jsx', import.meta.url), 'utf8')
  const match = app.match(/useEffect\((\(\) => \{\n    if \(!token \|\| !hasActiveRecent\)[\s\S]*?\n  \}), \[token, hasActiveRecent, expanded\]/)
  assert.ok(match, 'exercise the actual polling effect, including its cleanup')
  const recentRef = { current: rows }
  const state = { requests: [], poll: null, stopped: false, cleanup: undefined, recentRef }
  const setRecent = (next) => {
    recentRef.current = next
    if (!next.some((row) => isUnfinished(row.status))) {
      state.cleanup?.()
      state.cleanup = undefined
    }
  }
  const effect = new Function('token', 'hasActiveRecent', 'expanded', 'recentRef', 'setRecent',
    'fetch', 'startActivePolling', 'activePollLimit', 'mergePolledWindow', 'RECENT_LIST_LIMIT',
    'finishedSince', 'loadRunDetail', 'window', 'isUnfinished', `return (${match[1]})`)('token', true, null,
    recentRef, setRecent, async (url) => {
      const limit = Number(new URL(url, 'http://test').searchParams.get('limit'))
      state.requests.push(limit)
      return { ok: true, json: async () => ({ items: server.slice(0, limit) }) }
    }, (callback) => { state.poll = callback; return () => { state.stopped = true } }, activePollLimit,
    mergePolledWindow, RECENT_LIST_LIMIT, finishedSince, () => {}, { mobius: {} }, isUnfinished)
  state.cleanup = effect()
  return state
}

test('the mounted polling effect discovers an older reused helper before its last active row tears it down', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: `d${index}`, status: index === 0 ? 'running' : 'completed' }))
  const server = rows.map((row) => ({ ...row }))
  server[0].status = 'completed'
  server[60].status = 'running'
  const state = mountPollingEffect(rows, server)
  await state.poll(false)
  assert.deepEqual(state.requests, [21, RECENT_LIST_LIMIT])
  assert.equal(state.recentRef.current[60].status, 'running')
  assert.equal(state.stopped, false, 'the effect remains mounted to track the reused helper')
  state.cleanup()
  assert.equal(state.stopped, true)
})

test('a list whose only unfinished helper is waiting polls one narrow window', async () => {
  const rows = Array.from({ length: 150 }, (_, index) => ({ id: `d${index}`, status: index === 0 ? 'needs_input' : 'completed' }))
  const state = mountPollingEffect(rows, rows.map((row) => ({ ...row })))
  await state.poll(false)
  await state.poll(false)
  assert.deepEqual(state.requests, [21, 21], 'no full-list re-read while a helper waits')
  assert.equal(state.stopped, false, 'polling continues for the whole wait')
})

test('hiding again while a full refresh is queued does not duplicate it on return', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const visibility = visibilityHarness()
  const polls = []
  let finish
  const stop = startActivePolling(full => {
    polls.push(full)
    if (polls.length === 1) return new Promise(resolve => { finish = resolve })
  }, { intervalMs: 1000, watch: visibility.watch })
  try {
    mock.timers.tick(1000)
    visibility.set(false)
    visibility.set(true)
    visibility.set(false)
    finish()
    await new Promise(setImmediate)
    assert.deepEqual(polls, [false])
    visibility.set(true)
    await new Promise(setImmediate)
    assert.deepEqual(polls, [false, true])
    mock.timers.tick(1000)
    assert.deepEqual(polls, [false, true, false])
  } finally {
    stop()
    mock.timers.reset()
  }
})

test('a late visibility callback cannot restart a stopped poller', () => {
  const visibility = visibilityHarness()
  const polls = []
  const stop = startActivePolling(full => { polls.push(full) }, { watch: visibility.watch })
  visibility.set(false)
  stop()
  visibility.set(true)
  assert.deepEqual(polls, [])
})
