/** Public, build-time types. The generator and SPA both check this contract. */
export interface Source {
  commit: string
  sourceHash: string
  dirty: boolean
}

export interface Stage {
  name: string
  kind: string
  status: string
  duration: number | null
  finishedAt: string | null
  passed: number | null
  total: number | null
  skipped: number | null
  gaps: number | null
  tools: number | null
  called: string[]
  excluded: string[]
}

export interface Evidence {
  status: string
  source: Source
  runId: string | null
  recordedSource: Source | null
  startedAt: string | null
  finishedAt: string | null
  runtime: string | null
  checks: Stage[]
  standard: string[]
}

export interface Tool {
  name: string
  title: string
  description: string
  category: string
  tier: string
  readOnly: boolean
  destructive: boolean
  connections: readonly string[]
  inputs: { name: string; type: string; description: string }[]
  required: string[]
  outputs: string[]
  app: string | null
  background: boolean
}

export interface Resource {
  name: string
  uri: string
  description: string
}

export interface Snapshot {
  version: string
  updated: string
  branch: string
  guideCount: number
  guideSections: number
  protocol: {
    sdk: { server: string; client: string; node: string; apps: string; tasks: string }
    modernProtocol: string
    legacyProtocol: string
  }
  profiles: Record<'starter' | 'local' | 'http' | 'httpAll' | 'legacy' | 'legacyAll' | 'readOnly', string[]>
  history: {
    releases: { tag: string; commit: string; date: string; core: number; total: number }[]
    baseline: string[]
  }
  commits: { hash: string; date: string; subject: string }[]
  prompts: { name: string; description: string; args: { name: string; required: boolean }[] }[]
  resources: Resource[]
  templates: Resource[]
  tools: Tool[]
  evidence: Evidence
}
