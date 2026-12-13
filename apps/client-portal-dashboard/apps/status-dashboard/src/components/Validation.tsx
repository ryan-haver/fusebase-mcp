import { useState } from 'react'
import { ChevronDown, CircleAlert, CircleCheck, CircleDashed, Download, ShieldCheck } from 'lucide-react'
import { Link } from 'react-router-dom'
import { catalogLink, date, docs, duration, evidence, num, repo, run, sha, shortSha } from '@/lib/snapshot'
import { total } from '@/lib/evidence'
import type { Stage } from '@/lib/model'
import { Badge, Button, Card, CopyButton, External, Heading, More, download } from './ui'
import { AssertionRing, StatusBadge } from './Overview'

function Result({ stage }: { stage: Stage }) {
  const [Icon, tone, label] = stage.status === 'not-run' ? [CircleDashed, 'warning', 'Not run'] as const
    : stage.status === 'passed' ? [CircleCheck, 'success', 'Passed'] as const : [CircleAlert, 'danger', 'Failed'] as const
  return <details className="stage">
    <summary>
      <span className="stage-name"><Icon size={18} className={tone} />{stage.name}</span>
      <span className="kind">{stage.kind === 'live' ? 'Sandbox' : 'Offline'}</span>
      <span className="count">{stage.total ? num(stage.passed ?? 0) + ' / ' + num(stage.total) : '—'}</span>
      <span className="seconds">{duration(stage.duration)}</span>
      <Badge tone={tone}>{label}</Badge><ChevronDown size={16} />
    </summary>
    <div className="stage-details">
      <p className="subtle">{stage.finishedAt ? 'Recorded ' + date(stage.finishedAt, true) : 'No recorded result for this stage.'}</p>
      <div className="facts">
        <span>Assertions <b>{stage.total ? num(stage.passed ?? 0) + ' / ' + num(stage.total) : '—'}</b></span>
        <span>Duration <b>{duration(stage.duration)}</b></span>
        <span>Skipped <b>{stage.skipped ?? '—'}</b></span>
        <span>Known gaps <b>{stage.gaps ?? '—'}</b></span>
        <span>Tools called <b>{stage.tools ?? '—'}</b></span>
      </div>
      {stage.excluded.length > 0 && <><h3>Skipped tool checks</h3><div className="chips">{stage.excluded.map(t =>
        <Link key={t} to={catalogLink({ tool: t })}><code>{t}</code></Link>)}</div></>}
      {stage.called.length > 0 && <details className="names"><summary>Tools called ({stage.called.length})</summary>
        <div className="chips">{stage.called.map(t => <Link to={catalogLink({ tool: t })} key={t}><code>{t}</code></Link>)}</div>
      </details>}
    </div>
  </details>
}

export function Validation() {
  const [filter, setFilter] = useState('All')
  const issues = run.checks.filter(s => s.status !== 'passed' || s.gaps || s.skipped)
  const groups = new Map([['All', run.checks], ['Offline', run.offline], ['Sandbox', run.live], ['Exceptions', issues]])
  const visible = groups.get(filter) ?? []
  return <div className="stack">
    <Heading title="Validation" action={<Button onClick={() => download('validation-' + shortSha, evidence)}><Download />Export results</Button>}>
      Recorded checks for <code>{shortSha}</code> · {run.scope}
    </Heading>
    <Card className="validation-summary">
      <AssertionRing />
      <div className="summary-text">
        <div className="cluster"><StatusBadge />{run.failed.length > 0 && <Badge tone="danger">{run.failed.length} failed</Badge>}</div>
        <p>{run.detail}</p>
        <div className="facts">
          <span>Assertions <b>{run.count ? num(run.successes) + ' / ' + num(run.count) : '—'}</b></span>
          <span>Skipped <b>{run.current ? run.skipped : '—'}</b></span>
          <span>Known gaps <b>{run.current ? run.gaps : '—'}</b></span>
          <span>Stage time <b>{run.current ? duration(total(run.recorded, 'duration')) : '—'}</b></span>
        </div>
      </div>
      <div className="cleanup">
        <ShieldCheck size={21} /><strong>{run.swept ? 'Cleanup verified' : 'Cleanup not verified'}</strong>
        <span>{run.swept ? 'The sandbox sweep passed.' : 'No passing sweep for this build.'}</span>
      </div>
    </Card>

    <Card className="stage-list">
      <div className="row">
        <h2>{run.current ? 'Stage results' : 'Recorded stage results'}</h2>
        <div className="segmented" role="group" aria-label="Filter stages">
          {Array.from(groups, ([label, group]) => <Button key={label} variant="plain" onClick={() => setFilter(label)} aria-pressed={label === filter}>{label} <span>{group.length}</span></Button>)}
        </div>
      </div>
      {!run.current && <div className="notice">Unverified for this build. These figures are excluded from the overview.</div>}
      {visible.length ? <>
        <div className="columns" aria-hidden="true"><span>Stage</span><span>Type</span><span>Assertions passed</span><span>Duration</span><span>Result</span></div>
        {visible.map(s => <Result stage={s} key={s.name} />)}
      </> : <p className="empty">{run.checks.length ? 'No stages match this filter.' : 'No results are available for this snapshot.'}</p>}
      <p className="subtle fine">Expand a stage for skipped checks and tool calls. A dash means no count was reported. Exceptions include skips and known gaps.</p>
      {!!run.missing.length && <details className="names unselected">
        <summary>Standard stages outside this run ({run.missing.length})</summary>
        <ul>{run.missing.map(n => <li key={n}>{n}</li>)}</ul>
      </details>}
    </Card>

    <div className="duo lower">
      <Card className="identity"><h2>Run details</h2>
        <dl className="facts-list">
          <div><dt>Run ID</dt><dd><code>{evidence.runId ?? '—'}</code>{evidence.runId && <CopyButton compact text={evidence.runId} label="Copy run ID" />}</dd></div>
          <div><dt>Recorded revision</dt><dd>{evidence.recordedSource ? <External href={repo + '/commit/' + evidence.recordedSource.commit}><code>{evidence.recordedSource.commit.slice(0, 12)}</code></External> : '—'}</dd></div>
          <div><dt>Node.js</dt><dd>{evidence.runtime ?? '—'}</dd></div>
          <div><dt>Started</dt><dd>{date(evidence.startedAt, true)}</dd></div>
          <div><dt>Finished</dt><dd>{date(evidence.finishedAt, true)}</dd></div>
          <div><dt>Source SHA-256</dt><dd><code>{evidence.source.sourceHash.slice(0, 16)}…</code><CopyButton text={evidence.source.sourceHash} label="Copy source hash" compact /></dd></div>
        </dl>
      </Card>
      <Card className="reading">
        <h2>Tool activity</h2>
        {run.called.size || run.excluded.size ? <>
          <div className="facts"><More to="/tools?activity=Called">{run.called.size} called</More><More to="/tools?activity=Skipped">{run.excluded.size} skipped only</More></div>
          <p>Each tool counts once across recorded stages. A call can include a test that expects a refusal. A tool may have other checks that were skipped.</p>
        </> : <p>No tool names were recorded for this revision. Aggregate assertions alone cannot establish tool coverage.</p>}
        <p>Test results describe one selection. For continuous integration, see <External href={repo + '/actions?query=sha%3A' + sha}>GitHub Actions</External>. To check a connection, run <code>check_session_health</code> in your own client.</p>
        <External href={docs + 'TESTING.md'}>How validation works ↗</External>
      </Card>
    </div>
  </div>
}
