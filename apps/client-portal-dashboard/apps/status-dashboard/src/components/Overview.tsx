import { useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight, ArrowUpRight, ArrowUp, Boxes, Check, CircleAlert, Clock3, FileStack, GitBranch,
  GitCommitHorizontal, Hourglass, MessageSquareText, Sparkles,
} from 'lucide-react'
import {
  added, categories, catalogLink, commits, core, date, docs, num, previous, prompts,
  protocol, repo, resources, run, sha, shortSha, skills, snapshot, templates, tools,
} from '@/lib/snapshot'
import { Badge, Button, Card, External, More } from './ui'
import { Illustration } from './Illustration'

export function StatusBadge() {
  const Icon = run.tone === 'success' ? Check : run.tone === 'danger' ? CircleAlert : Hourglass
  return <Badge tone={run.tone} data-testid="validation-status"><Icon size={14} />{run.label}</Badge>
}

export function AssertionRing() {
  const fraction = run.count ? run.successes / run.count : 0
  return <div className="dial">
    <svg viewBox="0 0 120 120" aria-hidden="true">
      <circle cx="60" cy="60" r="53" fill="none" stroke="var(--track)" strokeWidth="9" />
      {run.count > 0 && <circle cx="60" cy="60" r="53" fill="none" pathLength="100" stroke="var(--series)" strokeWidth="9"
        transform="rotate(-90 60 60)" strokeDasharray={100 * fraction + ' 100'} />}
    </svg>
    <div><strong data-testid="assertion-rate">{run.rate}</strong><span>Pass rate</span></div>
  </div>
}

function Health() {
  return <Card className="health">
    <div className="row"><h2>Validation</h2><StatusBadge /></div>
    <div className="run-body">
      <AssertionRing />
      <dl className="pairs">
        <div><dt>Assertions</dt><dd>{run.count ? num(run.successes) + ' / ' + num(run.count) : '—'}</dd></div>
        <div><dt>Stages passed</dt><dd>{run.current ? run.passed + ' / ' + run.checks.length : '—'}</dd></div>
        <div><dt>Skipped</dt><dd>{run.current ? num(run.skipped) : '—'}</dd></div>
        <div><dt>Known gaps</dt><dd>{run.current ? num(run.gaps) : '—'}</dd></div>
      </dl>
    </div>
    <div className="row card-foot"><span className="subtle">{run.current ? run.scope : 'Unverified build'}</span><More to="/validation">View results</More></div>
  </Card>
}

const categoriesBySize = categories.map(name => {
  const group = tools.filter(t => t.category === name)
  return { name, total: group.length, core: group.filter(t => t.tier === 'core').length }
}).sort((a, b) => b.total - a.total)

export function Distribution() {
  const [all, setAll] = useState(false)
  const max = categoriesBySize[0].total
  return <Card className="distribution">
    <div className="row">
      <h2>Tools by category</h2>
      <div className="legend"><span>Core</span><span>Extended</span></div>
    </div>
    <div className="bars">
      {categoriesBySize.slice(0, all ? undefined : 6).map(item =>
        <Link key={item.name} to={catalogLink({ category: item.name })} className="bar-row"
          title={item.core + ' core · ' + (item.total - item.core) + ' extended'}>
          <span>{item.name}</span>
          <span className="bar-bg">
            <span className="bar" style={{ width: item.total / max * 100 + '%' }}>
              <span style={{ width: item.core / item.total * 100 + '%' }} />
            </span>
          </span>
          <strong>{item.total}</strong><span className="sr-only"> tools, {item.core} core and {item.total - item.core} extended</span>
        </Link>)}
    </div>
    <Button variant="plain" aria-expanded={all} onClick={() => setAll(v => !v)}>{all ? 'Show fewer categories' : 'Show all ' + categories.length + ' categories'} <ArrowRight size={15} /></Button>
  </Card>
}

export function CommitList({ limit = commits.length }: { limit?: number }) {
  return <ol className="commits">{commits.slice(0, limit).map(commit =>
    <li key={commit.hash}>
      <External href={repo + '/commit/' + commit.hash}>
        <GitCommitHorizontal aria-hidden size={19} />
        <span><strong>{commit.subject}</strong><small><code>{commit.hash.slice(0, 7)}</code>{date(commit.date)}</small></span>
        <ArrowUpRight aria-hidden size={15} />
      </External>
    </li>)}</ol>
}

export function Overview() {
  const preview = snapshot.version.includes('-')
  return <div className="stack">
    <div className="page-title overview-title"><h1>Project overview</h1>
      <span className="timestamp"><Clock3 size={15} />Snapshot <time dateTime={snapshot.updated}>{date(snapshot.updated, true)}</time></span>
    </div>

    <div className="duo">
      <section className="hero">
        <Illustration />
        <div className="hero-copy">
          <div className="hero-meta"><span className="release-label"><span />{preview ? 'Preview build' : 'Project build'}</span>
            <External href={repo + '/commit/' + sha}><GitBranch size={14} />{shortSha}</External>
          </div>
          <h2>FuseBase MCP</h2>
          <p className="version">v{snapshot.version}</p>
          <p className="protocol-line">SDK {protocol.sdk.server}<span />Protocol {protocol.modernProtocol}</p>
          <div className="hero-links">
            <Link to="/releases" className="btn">What’s changed <ArrowRight /></Link>
            <Link to="/setup">Quick setup <ArrowUpRight size={15} /></Link>
          </div>
        </div>
      </section>
      <Health />
    </div>

    <div className="metrics">
      {[
        { label: 'MCP tools', value: tools.length, detail: core + ' core · ' + (tools.length - core) + ' extended', icon: Boxes, to: '/tools', tone: 'teal' },
        { label: 'Prompts', value: prompts.length, detail: 'Guided workflows', icon: MessageSquareText, to: '/capabilities?view=prompts', tone: 'blue' },
        { label: 'Resources', value: resources.length, detail: '+ ' + templates.length + ' URI templates', icon: FileStack, to: '/capabilities?view=resources', tone: 'indigo' },
        { label: 'Skills', value: skills.length, detail: 'Bundled instructions', icon: Sparkles, to: '/capabilities?view=skills', tone: 'ochre' },
      ].map(({ label, value, detail, icon: Icon, to, tone }) =>
        <Link to={to} className="card metric" key={label}>
          <div className="metric-heading"><span className={'square ' + tone}><Icon /></span>{label}<ArrowUpRight aria-hidden size={16} /></div>
          <div className="metric-value">{value}{to === '/tools' && added.size > 0 &&
            <span className="delta" title={'Introduced since ' + previous.tag}><ArrowUp size={13} />{added.size} new</span>}</div>
          <p>{detail}</p>
        </Link>)}
    </div>

    <div className="duo lower">
      <Distribution />
      <Card className="recent">
        <div className="row"><h2>Recent commits</h2><More to="/releases">View history</More></div>
        <CommitList limit={3} />
      </Card>
    </div>
    <Card className="overview-notes">
      <div><h2>About this snapshot</h2><p className="subtle">{run.detail} {run.swept ? 'Sandbox cleanup passed.' : 'Cleanup not verified.'}</p></div>
      <External className="btn btn-outline" href={docs + 'TESTING.md'}>Testing guide <ArrowUpRight /></External>
    </Card>
  </div>
}
