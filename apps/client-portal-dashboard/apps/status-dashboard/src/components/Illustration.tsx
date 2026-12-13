/** A small isometric rendering of the linked documents on the repository icon. */
export function Illustration() {
  return <svg viewBox="0 0 310 240" className="illustration" fill="none" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="face" x1="0" y1="0" x2=".9" y2="1">
        <stop stopColor="#43ffe4" /><stop offset="1" stopColor="#14cbbb" />
      </linearGradient>
      <linearGradient id="front">
        <stop stopColor="#21acaa" /><stop offset=".51" stopColor="#27d7c0" /><stop offset=".52" stopColor="#079b94" /><stop offset="1" stopColor="#057e87" />
      </linearGradient>
      <linearGradient id="blue" x2=".9" y2="1">
        <stop stopColor="#315b80" /><stop offset="1" stopColor="#152f55" />
      </linearGradient>
      <linearGradient id="side">
        <stop stopColor="#1e4364" /><stop offset=".5" stopColor="#2e5681" /><stop offset=".53" stopColor="#142e54" /><stop offset="1" stopColor="#183c5a" />
      </linearGradient>
      <path id="tile" d="M72 79Q59 72 72 65l73-41q10-6 20 0l73 41q13 7 0 14l-73 41q-10 6-20 0Z" />
      <path id="edge" d="M65.5 72v13q0 4 6.5 7l73 41q10 6 20 0l73-41q6.5-3 6.5-7V72Z" />
      <pattern id="dots" width="12" height="12" patternUnits="userSpaceOnUse"><circle cx="4" cy="4" r=".72" fill="#88dae9" opacity=".38"/></pattern>
      <radialGradient id="glow"><stop stopColor="#27e2d3" stopOpacity=".4"/><stop offset="1" stopColor="#05859a" stopOpacity="0"/></radialGradient>
    </defs>
    <ellipse cx="155" cy="146" rx="160" ry="113" fill="url(#glow)" />
    <path d="M0 0H310V240H0z" fill="url(#dots)" />
    <g stroke="#499da8" opacity=".75" strokeLinejoin="round">
      <path d="m155 230-137-77 137-77 137 77Z" strokeDasharray="3 4" />
      <path d="M9 77h32l49 27m90-46 48-27h34l30-17M7 212l42-25h36l26-15m108-36 37 21h40M37 9l54 31M248 88h39l27-16M222 183l68 38"/>
    </g>
    {[[41,77],[229,31],[49,187],[256,157],[287,88],[262,205]].map(([cx, cy]) =>
      <g key={cx}><circle cx={cx} cy={cy} r={6} fill="#4bf7d5" opacity=".18" /><circle cx={cx} cy={cy} r={2.5} fill="#6ff4de" /></g>)}
    {[72, 36, 0].map(offset => <g key={offset} transform={'translate(0 ' + offset + ')'}>
      <use href="#edge" fill={offset ? 'url(#side)' : 'url(#front)'} stroke={offset ? '#427798' : '#35f2d7'} />
      <use href="#tile" fill={offset ? 'url(#blue)' : 'url(#face)'} stroke={offset ? '#6192ab' : '#9affe7'} strokeWidth="1.2" />
      {offset > 0 && <path d="m79 90 8 4.5m5 2.5 4 2m6 3.5 4 2" stroke="#61f2d5" strokeWidth="2.6" strokeLinecap="round" />}
      <path d="m184 115 44-25" stroke={offset ? '#3e668a' : '#34e1c4'} strokeLinecap="round" strokeWidth="2.6"/>
    </g>)}
    <g transform="matrix(1 .56 -1 .56 155 33)" fill="#092443">
      <path d="M7 10q0-6 6-6h25l8 8v13q0 5-5 5h-6v4q0 5-5 5h-7v9H9q-2 0-2-3zm12 29h4v-7q0-6 6-6h6v-2h7v-5h-9q-14 0-14 14Z" fillRule="evenodd"/>
      <path d="M62 23v35q0 6-6 6H32l-9-9v-8h8v-5h9q9 0 9-9V21h10q3 0 3 2Z" fill="#fff9ed" />
    </g>
  </svg>
}
