import { ArrowUpRight, Boxes, Clock3, PanelsTopLeft, RadioTower, ShieldCheck, Workflow } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { apps, catalogLink, docs, profiles, prompts, protocol, resources, skills, templates, tools } from '@/lib/snapshot'
import { Badge, Card, CopyButton, External, Heading, More } from './ui'

const views = [
  ['overview', 'Compatibility'], ['prompts', 'Prompts · ' + prompts.length], ['resources', 'Resources · ' + resources.length],
  ['templates', 'Templates · ' + templates.length], ['skills', 'Skills · ' + skills.length], ['apps', 'Apps · ' + apps.length],
]
const transports = [
  { title: 'Local stdio', description: 'Switch tiers during a session', start: 'local', full: '', total: tools.length },
  { title: 'Streamable HTTP', description: protocol.modernProtocol + ' · fixed catalog', start: 'http', full: 'httpAll', total: profiles.httpAll.length },
  { title: 'Earlier HTTP', description: protocol.legacyProtocol + ' · standard session', start: 'legacy', full: 'legacyAll', total: profiles.legacyAll.length },
] as const

function Compatibility() {
  const { sdk } = protocol
  return <>
    <Card className="compat">
      <div className="row"><h2>Catalog by transport</h2><More to="/tools?profile=starter">Starter · {profiles.starter.length} tools</More></div>
      <p className="subtle">Select a count to see the available tools before any additional policy filters.</p>
      <div className="transport columns"><span>Transport</span><span>Default</span><span>All tools</span></div>
      {transports.map(row => <div className="transport" key={row.start}>
        <span><strong>{row.title}</strong><small>{row.description}</small></span>
        <Link to={catalogLink({ profile: row.start })}>{profiles[row.start].length}</Link>
        <Link to={catalogLink(row.full ? { profile: row.full } : {})}>{row.total}</Link>
      </div>)}
      <p className="fine subtle">The starter profile is read-only. For modern HTTP, choose a catalog when starting the server. Standard legacy sessions can change tiers. <External href={docs + 'MCP-V2.md#compatibility'}>See compatibility ↗</External></p>
    </Card>
    <div className="feature-grid">
      {[
        { icon: Clock3, title: 'Background reads', text: tools.filter(t => t.background).length + ' tools can move slow reads into a task. A compatible client can poll, subscribe or cancel.', to: '/tools?feature=background', link: 'Eligible tools' },
        { icon: PanelsTopLeft, title: 'Interactive results', text: 'Inspect the catalog, sort returned rows and explore pages in clients that render MCP Apps.', to: '/capabilities?view=apps', link: 'See apps' },
        { icon: ShieldCheck, title: 'Review and input', text: 'The host can collect missing search terms and request confirmation for high-impact actions.', anchor: 'reviews-and-form-input' },
        { icon: RadioTower, title: 'Change notifications', text: 'Subscribe to resource changes. Clients can also poll for external changes when Events is enabled.', anchor: 'poll-external-changes' },
        { icon: Workflow, title: 'Discovery and caching', text: 'Private cache hints distinguish stable catalogs from frequently changing workspace data. Routing and tracing are optional.', anchor: 'caching-routing-and-telemetry' },
        { icon: Boxes, title: 'Server Cards', text: 'HTTP deployments can opt into a public description of the server so clients can discover its capabilities.', anchor: 'server-cards' },
      ].map(({ title, text, to, link, icon: Icon, anchor }) =>
        <Card className="reading" key={title}><span className="square teal"><Icon /></span><h2>{title}</h2><p>{text}</p>
          {to ? <More to={to}>{link}</More> : <External href={docs + 'MCP-V2.md#' + anchor}>Read guide ↗</External>}
        </Card>)}
    </div>
    <Card className="stack">
      <h2>Installed packages</h2>
      <div className="facts">{Object.entries(sdk).map(([key, version]) =>
        <span key={key}>@modelcontextprotocol/{key === 'apps' || key === 'tasks' ? 'ext-' : ''}{key} <b>{version}</b></span>)}</div>
    </Card>
  </>
}

export function Capabilities() {
  const [params] = useSearchParams()
  const view = views.find(([key]) => key === params.get('view'))?.[0] ?? 'overview'
  const items = view === 'templates' ? templates : view === 'apps' ? apps : view === 'skills' ? skills : resources
  return <div className="stack">
    <Heading title="MCP features" action={<External className="btn btn-outline" href={docs + 'MCP-V2.md'}>MCP v2 guide <ArrowUpRight /></External>}>
      TypeScript SDK {protocol.sdk.server} · Protocol {protocol.modernProtocol} · Earlier clients supported
    </Heading>
    <nav aria-label="Feature views" className="tabs">
      {views.map(([key, title]) => <Link key={key} aria-current={key === view ? 'page' : undefined} to={'/capabilities?view=' + key}>{title}</Link>)}
    </nav>
    {view === 'overview' ? <Compatibility /> : <Card className="resources">
      <p className="subtle">{view === 'prompts' ? 'Copy a prompt name for prompts/get. Required arguments are marked with an asterisk.' :
        view === 'templates' ? 'Replace placeholders with identifiers from your own workspace before reading a resource.' :
        'These resources are advertised by the full server. The skills and apps are included in the resource total.'}</p>
      {view === 'prompts' ? prompts.map(item => <section key={item.name}>
        <div className="row"><h2>{item.name}</h2><CopyButton compact text={item.name} label={'Copy ' + item.name} /></div>
        <p>{item.description}</p>
        <div className="chips">{item.args.map(arg => <Badge key={arg.name}>{arg.name}{arg.required && ' *'}</Badge>)}</div>
      </section>) : items.map(item => <section key={item.uri}>
        <div className="row"><h2>{item.name}</h2><CopyButton compact text={item.uri} label={'Copy ' + item.name + ' URI'} /></div>
        <code>{item.uri}</code><p>{item.description}</p>
        <div className="chips">{tools.filter(t => t.app === item.uri).map(t =>
          <Link key={t.name} to={catalogLink({ tool: t.name })}><code>{t.name}</code></Link>)}</div>
      </section>)}
    </Card>}
  </div>
}
