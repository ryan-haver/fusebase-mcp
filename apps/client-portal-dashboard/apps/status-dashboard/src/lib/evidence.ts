import type { Evidence, Stage } from './model.js'

const notices = {
  'working-tree': ['Local changes', 'The run includes uncommitted changes. Commit and rerun to verify this build.'],
  stale: ['Earlier build', 'These results belong to a different revision. The current build needs a new run.'],
  incomplete: ['Run incomplete', 'Some stages have no result yet. Totals are withheld until the run finishes.'],
  missing: ['No results', 'This snapshot has no usable test record.'],
}

export function total(stages: Stage[], key: 'passed' | 'total' | 'duration' | 'skipped' | 'gaps') {
  return stages.reduce((sum, stage) => sum + (stage[key] ?? 0), 0)
}

export function summarize(run: Evidence) {
  const { checks } = run
  const failed = checks.filter(s => s.status === 'failed' || (s.passed !== null && s.passed !== s.total))
  const complete = Boolean(run.runId && run.finishedAt && checks.length && checks.every(s => ['passed', 'failed'].includes(s.status)))
  const state = run.status === 'current' && !complete ? 'incomplete' : run.status
  const current = state === 'current'
  const recorded = checks.filter(s => s.status !== 'not-run')
  const passed = recorded.length - failed.length
  const offline = checks.filter(s => s.kind === 'offline')
  const live = checks.filter(s => s.kind === 'live')
  const scope = !checks.length ? 'No run' : !live.length ? 'Offline only' : !offline.length ? 'Sandbox only' : 'Offline + sandbox'
  const skipped = total(checks, 'skipped')
  const gaps = total(checks, 'gaps')
  const count = current ? total(checks, 'total') : 0
  const successes = current ? total(checks, 'passed') : 0
  const rate = count ? successes === count ? '100%' : Math.min(99.9, Math.round(successes / count * 1000) / 10) + '%' : '—'
  const swept = current && live.some(s => s.name === 'Leftover sweep' && s.status === 'passed')
  const called = new Set(current ? checks.flatMap(s => s.called) : [])
  const excluded = new Set(current ? checks.flatMap(s => s.excluded).filter(n => !called.has(n)) : [])
  const missing = run.standard.filter(name => !checks.some(c => c.name === name))
  const message = state === 'working-tree' || state === 'incomplete' || state === 'stale' ? notices[state] : notices.missing
  const label = !current ? message[0] : failed.length ? 'Checks failed' : 'Checks passed'
  const detail = !current ? message[1] : failed.length
    ? 'One or more selected checks failed. Review the stage results for this revision.'
    : missing.length ? 'All selected stages passed. This run covers part of the standard suite.'
    : 'Every standard stage passed on this revision. Skips and known gaps are reported separately.'
  const tone = !current ? 'warning' : failed.length ? 'danger' : 'success'
  return { checks, recorded, current, failed, passed, offline, live, scope, skipped, gaps, count, successes, rate, swept, called, excluded, missing, label, detail, tone }
}
