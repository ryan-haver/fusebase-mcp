import { useState } from 'react'
import { ArrowUpRight, Terminal } from 'lucide-react'
import { docs, files, profiles, repo, sha, snapshot } from '@/lib/snapshot'
import { Button, Card, CopyButton, External, Heading, More } from './ui'

const formats = { json: 'JSON', codex: 'Codex', vscode: 'VS Code', opencode: 'OpenCode' }
const build = ['git clone ' + repo + '.git', 'cd fusebase-mcp', 'git checkout --detach ' + sha, 'npm ci --ignore-scripts', 'npm run build', 'node dist/index.js --list-tools'].join('\n')
function Code({ value, label }: { value: string; label: string }) {
  return <div className="snippet"><pre><code>{value}</code></pre><CopyButton compact label={label} text={value} /></div>
}

export function Setup() {
  const [format, setFormat] = useState('json')
  return <div className="stack">
    <Heading title="Quick setup" action={<External className="btn btn-outline" href={files + 'README.md'}>Installation guide <ArrowUpRight /></External>}>
      Start with {profiles.starter.length} read-only tools and the exact source shown in this snapshot.
    </Heading>
    <div className="duo setup">
      <Card className="instructions">
        <section>
          <h2><span>1</span>Build the server</h2>
          <p>Use Node.js 22.19 or newer and npm. The last command lists the tools offline.</p>
          <Code value={build} label="Copy build commands" />
        </section>
        <section>
          <h2><span>2</span>Choose a connection</h2>
          <p>Configure the server environment locally. Use <code>FUSEBASE_GATE_TOKEN</code> for pages and <code>FUSEBASE_DASHBOARDS_TOKEN</code> for tables. Both must belong to the same organization. Other operations can require a web session.</p>
          <p>Keep credentials in your secret manager or an untracked environment file. <External href={docs + 'TOKEN-ROUTES.md'}>Compare routes ↗</External></p>
          <Code value="node dist/index.js --starter --doctor" label="Copy diagnostic command" />
        </section>
        <section>
          <h2><span>3</span>Connect your client</h2>
          <p>Select a format, run the command locally, merge its output into the client settings and restart your client.</p>
          <div className="segmented" role="group" aria-label="Client format">
            {Object.entries(formats).map(([key, name]) => <Button variant="plain" key={key} aria-pressed={key === format} onClick={() => setFormat(key)}>{name}</Button>)}
          </div>
          <Code value={'node dist/index.js --client-config ' + format} label="Copy client command" />
          <p>Call <code>check_version</code> to inspect capabilities. Then call <code>check_session_health</code> to check access.</p>
        </section>
      </Card>
      <div className="stack">
        <Card className="reading">
          <span className="square teal"><Terminal /></span><h2>Choose a tool set</h2>
          <p>The starter pins the profile and excludes writes. In a standard local session, begin with core tools and switch tiers as needed.</p>
          <More to="/tools?profile=starter">Explore starter tools</More>
          <More to="/capabilities">Compare transports</More>
        </Card>
        <Card className="reading">
          <h2>Operator guides</h2>
          <External href={docs + 'BUNDLES.md'}>Desktop extensions ↗</External>
          <External href={docs + 'OPERATIONS.md#network-deployment'}>Network deployment ↗</External>
          <External href={docs + 'OPERATIONS.md#oauth-access-for-managed-clients'}>OAuth and scopes ↗</External>
          <External href={docs + 'CONTENT.md'}>Page content examples ↗</External>
          <External href={docs + 'UPSTREAM-COMPATIBILITY.md'}>Upstream services ↗</External>
          <p>{snapshot.guideCount ? snapshot.guideCount + ' optional guides in ' + snapshot.guideSections + ' sections were indexed on the build machine.' : 'The local guide index is optional.'} Use <code>npm run guides:fetch</code> to install them locally.</p>
        </Card>
      </div>
    </div>
  </div>
}
