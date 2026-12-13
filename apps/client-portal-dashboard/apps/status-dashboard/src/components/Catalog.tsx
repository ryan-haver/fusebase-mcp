import { useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, ChevronRight, Download, ListFilter, X } from 'lucide-react'
import {
  activity, added, categories, effect, matches, previous, profileNames, profiles, routes, run, shortSha, tools,
} from '@/lib/snapshot'
import type { Tool } from '@/lib/model'
import { Badge, Button, Card, CopyButton, Heading, Modal, SearchBox, Select, download } from './ui'

const pageSize = 15
const options = (values: string[]) => Object.fromEntries(values.map(name => [name, name]))
const features = {
  new: 'New since ' + previous.tag,
  background: 'Background reads',
  app: 'Interactive views',
}
const filters = [
  { field: 'tier', label: 'All tiers', entries: { core: 'Core', extended: 'Extended' } },
  { field: 'profile', label: 'All profiles', entries: profileNames },
  { field: 'connection', label: 'All connections', entries: routes },
  { field: 'effect', label: 'All effects', entries: options(['Read', 'Write', 'Destructive', 'Session']) },
  { field: 'category', label: 'All categories', entries: options(categories) },
  { field: 'feature', label: 'All features', entries: features },
  { field: 'activity', label: 'All activity', entries: options(['Called', 'Skipped', 'Unrecorded']) },
]

function ToolDetail({ tool, close }: { tool: Tool; close: () => void }) {
  const supported = Object.entries(profiles).filter(([, list]) => list.includes(tool.name))
  const lookup = JSON.stringify({ name: 'search_tools', arguments: { name: tool.name } }, null, 2)
  return <Modal open close={close} title={tool.title} description={tool.description} className="detail">
    <div className="identifier"><code>{tool.name}</code><CopyButton label="Copy tool name" text={tool.name} compact /></div>
    <div className="chips">
      <Badge tone={tool.tier === 'core' ? 'teal' : 'blue'}>{tool.tier}</Badge>
      <Badge tone={tool.destructive ? 'danger' : ''}>{effect(tool)}</Badge>
      {tool.background && <Badge>Background eligible</Badge>}
      {tool.app && <Badge>Interactive view</Badge>}
      {added.has(tool.name) && <Badge tone="success">New since {previous.tag}</Badge>}
    </div>
    <dl className="facts-list">
      <div><dt>Category</dt><dd>{tool.category}</dd></div>
      <div><dt>Connections</dt><dd>{tool.connections.map(r => routes[r]).join(' or ')}</dd></div>
      <div><dt>Profiles</dt><dd>Local (all){supported.map(([k]) => ', ' + profileNames[k as keyof typeof profiles]).join('')}</dd></div>
      <div><dt>Sandbox activity</dt><dd>{activity(tool.name)}</dd></div>
    </dl>
    <h3>Inputs ({tool.inputs.length})</h3>
    {!tool.inputs.length && <p className="subtle">No input fields.</p>}
    {tool.inputs.map(i => <div className="parameter" key={i.name}>
      <div className="cluster"><code>{i.name}</code><span className="subtle">{i.type}</span>
        {tool.required.includes(i.name) && <Badge tone="ochre">Required</Badge>}</div>
      <p>{i.description}</p>
    </div>)}
    <h3>Required output fields</h3>
    <div className="chips">{tool.outputs.length ? tool.outputs.map(field => <code key={field}>{field}</code>) : <span>No required top-level fields.</span>}</div>
    <h3>Inspect the full schema</h3>
    <p className="subtle">Use this read-only lookup with your MCP client. It checks which fields your server accepts.</p>
    <pre><code>{lookup}</code></pre>
    <div className="row"><CopyButton text={lookup} label="Copy lookup" /><CopyButton text={new URL('/tools?tool=' + tool.name, window.location.origin).href} label="Copy link" /></div>
  </Modal>
}

export function Catalog() {
  const [params, setParams] = useSearchParams()
  const get = (key: string) => params.get(key) ?? ''
  const query = get('q')
  const selected = tools.find(t => t.name === get('tool'))
  const profile = Object.entries(profiles).find(([key]) => key === get('profile'))?.[1]
  const entries = tools.filter(tool =>
    (!query || matches(tool, query)) &&
    (!get('category') || get('category') === tool.category) &&
    (!get('tier') || get('tier') === tool.tier) &&
    (!get('connection') || tool.connections.includes(get('connection'))) &&
    (!get('activity') || get('activity') === activity(tool.name)) &&
    (!get('effect') || get('effect') === effect(tool)) &&
    (!get('profile') || profile?.includes(tool.name)) &&
    (!get('feature') || (get('feature') === 'new' && added.has(tool.name)) ||
      (get('feature') === 'background' && tool.background) || (get('feature') === 'app' && tool.app)),
  ).sort((a, b) => {
    const exact = query.trim().toLowerCase()
    return Number(b.name === exact) - Number(a.name === exact) ||
      (get('sort') === 'tier' ? a.tier.localeCompare(b.tier) : get('sort') === 'category' ? a.category.localeCompare(b.category) : 0) ||
      a.name.localeCompare(b.name)
  })
  const pageCount = Math.max(1, Math.ceil(entries.length / pageSize))
  const page = Math.max(1, Math.min(pageCount, Math.trunc(Number(get('page'))) || 1))
  const offset = (page - 1) * pageSize
  const filtered = filters.some(f => get(f.field)) || !!query

  function set(key: string, value: string) {
    const next = new URLSearchParams(params)
    if (!['page', 'tool'].includes(key)) next.delete('page')
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next, { replace: key === 'q' || (key === 'tool' && !value), preventScrollReset: true })
    if (key === 'page') document.getElementById('catalog-start')?.scrollIntoView({ block: 'start' })
  }

  return <div className="stack">
    <Heading title="Tool catalog" action={<Button disabled={!entries.length} onClick={() => download('tools-' + shortSha, entries)}><Download />Export JSON</Button>}>
      {tools.length} tools with structured outputs. Select a tool to see its inputs and supported connections.
    </Heading>
    <Card className="catalog">
      <div className="catalog-controls">
        <div className="row">
          <SearchBox value={query} change={v => set('q', v)} placeholder="Search names, inputs and descriptions…" />
          <Select label="Sort tools" value={get('sort')} options={{ '': 'Name A–Z', tier: 'Core first', category: 'By category' }} onChange={v => set('sort', v)} />
        </div>
        <div className="filters">
          <ListFilter aria-hidden size={17} />
          {filters.map(f => <Select key={f.field} label={f.label} value={get(f.field)} options={{ '': f.label, ...f.entries }} onChange={v => set(f.field, v)} />)}
          {filtered && <Button variant="ghost" onClick={() => setParams({})}><X />Clear filters</Button>}
        </div>
        <p className="fine subtle">A connection supports at least one use of a tool. Access still depends on permissions. {run.called.size ? 'Activity shows recorded calls, including expected refusals.' : 'No tool activity was recorded for this build.'}</p>
      </div>
      <div id="catalog-start" className="row result-heading">
        <h2 aria-live="polite">{entries.length} of {tools.length} tools</h2>
        {entries.length > 0 && <span className="subtle">{offset + 1}–{Math.min(offset + pageSize, entries.length)} of {entries.length}</span>}
      </div>
      <div className="tool-list">
        {entries.slice(offset, offset + pageSize).map(t => <Button variant="plain" className="tool" key={t.name} onClick={() => set('tool', t.name)} aria-haspopup="dialog">
          <span className="tool-title">
            <span className="cluster"><code>{t.name}</code>
              {added.has(t.name) && <Badge tone="success">New</Badge>}</span>
            <span className="tool-description">{t.description}</span>
          </span>
          <span className="tool-route">{t.connections.map(k => routes[k]).join(' / ')}</span>
          <Badge tone={t.tier === 'core' ? 'teal' : 'blue'}>{t.tier}</Badge>
          <span className={t.destructive ? 'danger' : ''}>{effect(t)}</span>
          <ChevronRight size={17} aria-hidden />
        </Button>)}
        {!entries.length && <div className="empty">
          <h3>No matching tools</h3><p>Try a broader term or remove a filter.</p>
          <Button onClick={() => setParams({})}>Reset search</Button>
        </div>}
      </div>
      {pageCount > 1 && <div className="row pagination">
        <Button onClick={() => set('page', String(page - 1))} disabled={page <= 1}><ArrowLeft />Previous</Button>
        <span>Page {page} of {pageCount}</span>
        <Button onClick={() => set('page', String(page + 1))} disabled={page >= pageCount}>Next<ArrowRight /></Button>
      </div>}
    </Card>
    {selected && <ToolDetail tool={selected} close={() => set('tool', '')} />}
  </div>
}
