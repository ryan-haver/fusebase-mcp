import { ArrowUpRight, GitCompare, GitCommitHorizontal } from 'lucide-react'
import { Link } from 'react-router-dom'
import {
  added, catalogLink, core, date, files, history, previous, repo, retired, sha, shortSha, snapshot, tools,
} from '@/lib/snapshot'
import { Badge, Card, External, Heading, More } from './ui'
import { CommitList } from './Overview'

const archived = [
  ...history.releases, { tag: 'v' + snapshot.version, total: tools.length, core, date: snapshot.updated, commit: sha },
]
const max = Math.max(...archived.map(r => r.total))
const newTools = tools.filter(t => added.has(t.name))

export function Releases() {
  return <div className="stack">
    <Heading title="Release history" action={<External className="btn btn-outline" href={files + 'CHANGELOG.md'}>Changelog <ArrowUpRight /></External>}>
      Compare the current source build with published Git tags.
    </Heading>
    <div className="duo lower">
      <Card className="distribution release-chart">
        <div className="row"><h2>Catalog growth</h2><div className="legend"><span>Core</span><span>Extended</span></div></div>
        <div className="bars">
          {[...archived].reverse().map(point =>
            <External href={repo + '/commit/' + point.commit} key={point.commit} className="bar-row"
              title={point.core + ' core · ' + (point.total - point.core) + ' extended'}>
              <span>{point.tag}<small>{point.commit === sha ? 'Current build' : date(point.date)}</small></span>
              <span className="bar-bg"><span className="bar" style={{ width: point.total / max * 100 + '%' }}>
                <span style={{ width: point.core / point.total * 100 + '%' }} /></span></span>
              <strong>{point.total}</strong>
            </External>)}
        </div>
        <p className="fine subtle">Tag counts come from the catalog archived in each release. The current build uses server discovery.</p>
      </Card>
      <Card className="reading comparison">
        <div className="row"><h2>Since {previous.tag}</h2><Badge tone="teal"><GitCompare size={15} />{shortSha}</Badge></div>
        <div className="facts">
          <span>Added <b>{added.size}</b></span><span>Removed <b>{retired.length}</b></span>
          <span>Core <b>{previous.core} → {core}</b></span>
        </div>
        <p>The new server uses the split MCP SDK, adds background reads and interactive results, and declares structured outputs across the catalog.</p>
        <p>Modern HTTP clients use a fixed catalog. Choose an appropriate tool profile before starting the server.</p>
        <More to="/capabilities">Review compatibility</More>
        <External href={repo + '/compare/' + previous.commit + '...' + sha}>Compare code on GitHub ↗</External>
      </Card>
    </div>
    <Card className="release-tools">
      <div className="row"><h2>New tools ({newTools.length})</h2><More to="/tools?feature=new">Filter catalog</More></div>
      {['core', 'extended'].map(tier => <div key={tier}><h3>{tier === 'core' ? 'Core' : 'Extended'}</h3>
        <div className="chips">{newTools.filter(t => t.tier === tier).map(t =>
          <Link key={t.name} to={catalogLink({ tool: t.name })}><code>{t.name}</code></Link>)}</div></div>)}
      {retired.length > 0 && <p>Removed since {previous.tag} · {retired.join(', ')}</p>}
    </Card>
    <Card className="history">
      <div className="row"><h2>Commit timeline</h2><External href={repo + '/commits/' + sha + '/'} className="more"><GitCommitHorizontal size={16} />Full history ↗</External></div>
      <CommitList />
    </Card>
  </div>
}
