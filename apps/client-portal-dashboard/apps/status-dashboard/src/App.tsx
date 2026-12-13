import { useEffect, useState } from 'react'
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import {
  ArrowUpRight, BookOpen, Boxes, ChevronRight, CircleCheckBig, Command, FileCode2, GitBranch, Github,
  History, LayoutGrid, Menu, Moon, Search, Settings2, Sun, Waypoints,
} from 'lucide-react'
import { docs, evidence, files, matches, repo, sha, shortSha, snapshot, tools } from './lib/snapshot'
import { Badge, Button, External, Input, Modal } from './components/ui'
import { Overview } from './components/Overview'
import { Validation } from './components/Validation'
import { Catalog } from './components/Catalog'
import { Capabilities } from './components/Capabilities'
import { Releases } from './components/Releases'
import { Setup } from './components/Setup'

const pages = [
  { path: '/', name: 'Overview', icon: LayoutGrid, View: Overview },
  { path: '/validation', name: 'Validation', icon: CircleCheckBig, View: Validation },
  { path: '/tools', name: 'Tool catalog', icon: Boxes, View: Catalog },
  { path: '/capabilities', name: 'MCP features', icon: Waypoints, View: Capabilities },
  { path: '/releases', name: 'Release history', icon: History, View: Releases },
  { path: '/setup', name: 'Quick setup', icon: Settings2, View: Setup },
]
const brand = <Link className="brand" to="/"><img width="38" height="38" alt="" src="/mark.svg" />
  <span>FuseBase MCP<small>Project dashboard</small></span></Link>

function Sidebar({ close }: { close?: () => void }) {
  return <>
    {!close && brand}
    <nav aria-label="Project" onClick={close}>
      {pages.map(({ path, name, icon: Icon }) => <NavLink key={path} to={path} end><Icon />
        {name}{path === '/tools' && <span className="nav-count">{tools.length}</span>}
      </NavLink>)}
    </nav>
    <nav className="links" aria-label="Resources">
      <p className="eyebrow">Resources</p>
      <External href={files + 'README.md'}><BookOpen />Documentation<ArrowUpRight /></External>
      <External href={docs + 'ENDPOINT_REFERENCE.md'}><FileCode2 />API reference<ArrowUpRight /></External>
      <External href={repo + '/actions'}><Github />GitHub Actions<ArrowUpRight /></External>
    </nav>
    <div className="rail-bottom">
      <span className="eyebrow">Source revision</span>
      <External href={repo + '/commit/' + sha}><GitBranch size={15} />
        {snapshot.branch}<code>{shortSha}</code><ArrowUpRight size={14} />
      </External>
    </div>
  </>
}

function Finder({ close }: { close: () => void }) {
  const [query, setQuery] = useState('')
  const navigate = useNavigate()
  const list = [
    ...pages.filter(p => p.name.toLowerCase().includes(query.trim().toLowerCase())),
    ...tools.filter(t => matches(t, query)).sort((a, b) =>
      Number(b.name === query.trim().toLowerCase()) - Number(a.name === query.trim().toLowerCase())
    ).map(t => ({ name: t.name, icon: Boxes, path: '/tools?tool=' + t.name })),
  ].slice(0, 8)
  return <Modal open close={close} title="Search project" description="Find a view or inspect a tool by name, field or description." className="finder">
    <div className="search-box"><Search size={17} aria-hidden />
      <Input value={query} onChange={e => setQuery(e.target.value)} aria-label="Search project" placeholder="Search tools and views…"
        onKeyDown={e => {
          if (e.key === 'Enter' && list[0] && !e.nativeEvent.isComposing) { navigate(list[0].path); close() }
        }} />
    </div>
    {list.map(({ name, icon: Icon, path }) => <Link to={path} key={path} onClick={close}><Icon size={17} />{name}<ChevronRight size={15} /></Link>)}
    {!list.length && <p className="empty">No matches. Try a page, folder or task.</p>}
  </Modal>
}

function Shell() {
  const { pathname } = useLocation()
  const name = pages.find(p => p.path === pathname)?.name ?? 'Project'
  const [search, setSearch] = useState(false)
  const [menu, setMenu] = useState(false)
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
  useEffect(() => {
    document.title = name + ' · FuseBase MCP'
    window.scrollTo(0, 0)
    document.getElementById('main')?.focus({ preventScroll: true })
  }, [name])
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const sync = () => {
      if (window.self !== window.top) return
      let value = media.matches
      try {
        const preference = localStorage.getItem('fusebase-mcp-scheme')
        if (preference) value = preference === 'dark'
      } catch { /* local preferences may be unavailable */ }
      document.documentElement.classList.toggle('dark', value)
      setDark(value)
    }
    media.addEventListener('change', sync)
    window.addEventListener('storage', sync)
    return () => {
      media.removeEventListener('change', sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (!document.querySelector('[role="dialog"]')) setSearch(true)
      }
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [])
  function changeTheme() {
    document.documentElement.classList.toggle('dark', !dark)
    setDark(!dark)
    try { localStorage.setItem('fusebase-mcp-scheme', dark ? 'light' : 'dark') } catch { /* embedded or private browsing */ }
  }
  return <div data-testid="dashboard" data-commit={sha} data-source-hash={evidence.source.sourceHash} data-run-id={evidence.runId} className="frame">
    <a href="#main" className="skip">Skip to content</a>
    <aside className="rail"><Sidebar /></aside>
    <div className="workspace">
      <header className="toolbar">
        <Button className="hamburger" variant="icon" onClick={() => setMenu(true)} aria-label="Open menu"><Menu /></Button>
        <div className="crumb"><span>Project</span><ChevronRight size={15} /><strong>{name}</strong></div>
        <div className="mobile-brand">{brand}</div>
        <Button className="open-search" onClick={() => setSearch(true)} aria-keyshortcuts="Control+k Meta+k">
          <Search /><span className="search-label">Search project</span><kbd aria-hidden="true"><Command size={12} /></kbd>
        </Button>
        {window.self === window.top && <Button variant="icon" onClick={changeTheme} aria-label={dark ? 'Use light theme' : 'Use dark theme'}>{dark ? <Sun /> : <Moon />}</Button>}
        <External className="btn btn-outline git-button" href={repo} aria-label="GitHub repository"><Github /><span>GitHub</span><ArrowUpRight /></External>
      </header>
      <main id="main" tabIndex={-1}>
        <Routes>
          {pages.map(({ path, View }) => <Route path={path} key={path} element={<View />} />)}
          <Route path="*" element={<Navigate replace to="/" />} />
        </Routes>
        <footer><span>FuseBase MCP <Badge>v{snapshot.version}</Badge></span>
          <span data-testid="cloud-status">Build snapshot · Cloud health unverified</span>
          <External href={repo + '/issues'}>Report an issue <ArrowUpRight size={14} /></External></footer>
      </main>
    </div>
    {search && <Finder close={() => setSearch(false)} />}
    <Modal open={menu} close={() => setMenu(false)} title="FuseBase MCP" description="Project navigation" className="mobile-nav">
      <Sidebar close={() => setMenu(false)} />
    </Modal>
  </div>
}

export default function App() {
  return <BrowserRouter><Shell /></BrowserRouter>
}
