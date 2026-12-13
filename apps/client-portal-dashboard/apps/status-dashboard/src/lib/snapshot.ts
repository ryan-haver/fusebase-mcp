import data from '../data/project-status.json'
import { summarize } from './evidence'
import type { Snapshot, Tool } from './model'

export const snapshot: Snapshot = data
export const { tools, evidence, protocol, profiles, history, commits, prompts, resources, templates } = snapshot
export const repo = 'https://github.com/ryan-haver/fusebase-mcp'
export const sha = evidence.source.commit
export const shortSha = sha.slice(0, 7)
export const files = repo + '/blob/' + sha + '/'
export const docs = files + 'docs/'
export const run = summarize(evidence)
export const skills = resources.filter(r => r.uri.startsWith('skill:'))
export const apps = resources.filter(r => r.uri.startsWith('ui:'))
export const previous = history.releases[history.releases.length - 1]
const original = new Set(history.baseline)
export const added = new Set(tools.filter(t => !original.has(t.name)).map(t => t.name))
export const retired = history.baseline.filter(name => !tools.some(t => t.name === name))
export const categories = [...new Set(tools.map(t => t.category))].sort()
export const core = tools.filter(t => t.tier === 'core').length
export const routes: Record<string, string> = {
  gate: 'Gate', dashboards: 'Dashboards', web: 'Web session', 'gate+web': 'Gate + web', cli: 'CLI', local: 'Local',
}
export const profileNames = {
  starter: 'Starter', local: 'Local default', readOnly: 'Local read-only · all', http: 'HTTP default', httpAll: 'HTTP · all',
  legacy: 'Earlier HTTP default', legacyAll: 'Earlier HTTP · all',
}

export const effect = (t: Tool) => t.readOnly ? 'Read' : ['set_tool_tier', 'switch_active_profile'].includes(t.name)
  ? 'Session' : t.destructive ? 'Destructive' : 'Write'
export const activity = (name: string) => run.called.has(name) ? 'Called' : run.excluded.has(name) ? 'Skipped' : 'Unrecorded'
export const num = (n: number) => n.toLocaleString('en-US')
export const duration = (seconds: number | null) => seconds === null ? '—' : seconds < 60
  ? seconds.toFixed(1) + 's' : Math.floor(seconds / 60) + 'm ' + Math.floor(seconds % 60) + 's'
export const date = (iso: string | null, time = false) => iso
  ? new Date(iso).toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
    ...(time && { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }),
  }) : '—'

export function catalogLink(filters: Record<string, string> = {}) {
  const query = new URLSearchParams(filters).toString()
  return '/tools' + (query ? '?' + query : '')
}

export function matches(t: Tool, text: string) {
  const body = [t.name, t.title, t.category, t.description, ...t.inputs.map(i => i.name), ...t.outputs].join(' ').toLowerCase()
  return text.trim().toLowerCase().split(/\s+/).every(word => body.includes(word))
}
