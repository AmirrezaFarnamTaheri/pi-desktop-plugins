import { Stack, Row, H1, Text, Pill, useCanvasState, useHostTheme } from '@codex-canvas/sdk';

const calls = [
  { id: 'entry', x: 4, y: 154, name: 'CanvasService.call()', sub: 'op = publish', file: 'packages/mcp-server/src/service.ts', detail: 'Parses publishSchema and hands the title and source to store.publish; the canvas identity is bound after the call returns.' },
  { id: 'publish', x: 242, y: 154, name: 'CanvasStore.publish()', sub: 'validate input · assign revision', file: 'packages/runtime/src/store.ts', detail: 'Validates the title and source length first, then takes the cross-process write lock. Updating an existing canvas also checks baseRevision.' },
  { id: 'lock', x: 480, y: 154, name: 'lock(callback)', sub: 'the writes below run serially inside the lock', file: 'packages/runtime/src/store.ts', detail: 'The lock guards the whole publish; it is released in finally once the writes finish or an error is thrown.' },
  { id: 'source', x: 728, y: 12, name: 'writeFile()', sub: '1. save source/<r>.tsx', file: 'packages/runtime/src/store.ts', detail: 'This source attempt is saved before compiling, so a failed compile still leaves a readable, fixable sourceRevision.' },
  { id: 'compile', x: 728, y: 106, name: 'compile()', sub: '2. check and build', file: 'packages/runtime/src/compiler.ts', detail: 'Checks the import policy, then TypeScript types, then bundles with esbuild. Any failed pre-check returns diagnostics early.' },
  { id: 'build', x: 728, y: 200, name: 'atomicJson(build)', sub: '3. write the build only on success', file: 'packages/runtime/src/store.ts', detail: 'The bundle and CSS are saved only when compile returns a buildHash. A failure produces no publishable build.' },
  { id: 'manifest', x: 728, y: 294, name: 'atomicJson(manifest)', sub: '4. commit revisions and diagnostics', file: 'packages/runtime/src/store.ts', detail: 'Updates sourceRevision; on success it advances publishedRevision, and on failure it keeps the previous publishedRevision and buildHash. A new canvas also initializes state.json.' },
];

export default function CallGraph() {
  const t = useHostTheme();
  const [selection, select] = useCanvasState('callGraph.focus', 'compile');
  const selected = calls.find(c => c.id === selection) ?? calls[4]!;
  const accent = t.accent.primary;
  return <Stack gap={16} style={{ padding: 24, maxWidth: 1000, margin: '0 auto' }}>
    <Row justify="space-between" wrap><H1>What does one publish call?</H1><Pill size="sm">Call graph</Pill></Row>
    <Text tone="secondary">Trace the publish from the workbench entry down to the writes inside the lock. Select a function to see its call conditions and code location.</Text>
    <div style={{ overflowX: 'auto' }} data-canvas-part="call-tree">
      <svg viewBox="0 0 940 440" role="group" aria-label="Call graph of the publish path" style={{ width: '100%', minWidth: 700, display: 'block', fontFamily: 'inherit' }}>
        <defs>{[['normal', t.stroke.primary], ['active', accent]].map(([id, color]) => <marker key={id} id={`call-${id}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10Z" fill={color} /></marker>)}</defs>
        <text x={4} y={24} fontSize={11} fill={t.text.tertiary} letterSpacing={1}>ENTRY → PUBLISH → LOCK</text>
        <text x={4} y={47} fontSize={12} fill={t.text.secondary}>Arrows: caller → callee</text>
        {['M204 188H234', 'M442 188H472'].map(d => <path key={d} d={d} fill="none" stroke={accent} strokeWidth={1.5} markerEnd="url(#call-active)" />)}
        {calls.slice(3).map(c => <path key={c.id} d={`M680 188H703V${c.y + 34}H720`} fill="none" stroke={selected.id === c.id ? accent : t.stroke.primary} strokeWidth={selected.id === c.id ? 1.8 : 1} markerEnd={`url(#call-${selected.id === c.id ? 'active' : 'normal'})`} />)}
        {calls.map(c => <g key={c.id} role="button" tabIndex={0} aria-label={c.name + ' ' + c.sub} aria-pressed={selected.id === c.id} onClick={() => select(c.id)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(c.id); } }} style={{ cursor: 'pointer' }}>
          <rect x={c.x} y={c.y} width={200} height={68} rx={6} fill={selected.id === c.id ? t.fill.secondary : t.bg.editor} stroke={selected.id === c.id ? accent : t.stroke.primary} />
          <text x={c.x + 13} y={c.y + 27} fill={t.text.primary} fontFamily="monospace" fontSize={12}>{c.name}</text>
          <text x={c.x + 13} y={c.y + 49} fill={t.text.secondary} fontSize={11}>{c.sub}</text>
        </g>)}
        <path d="M8 277H647" stroke={t.stroke.primary} />
        <text x={8} y={303} fontSize={11} fill={t.text.tertiary}>inside compile() · any failing step returns diagnostics</text>
        {['AST import policy', 'TypeScript types', 'esbuild browser bundle'].map((label, i) => <g key={label}>
          <text x={8 + i * 222} y={341} fill={selected.id === 'compile' ? accent : t.text.secondary} fontSize={14}>{label}</text>
          {i < 2 && <path d={`M${146 + i * 222} 337H${209 + i * 222}`} stroke={t.stroke.primary} markerEnd="url(#call-normal)" />}
        </g>)}
        <rect x={4} y={390} width={924} height={38} rx={4} fill={t.fill.secondary} />
        <text x={18} y={414} fill={t.text.secondary} fontSize={12}>Key constraint: saving a source attempt is not the same as publishing a working canvas; a failed compile never overwrites the last usable build.</text>
      </svg>
    </div>
    <div style={{ borderTop: `1px solid ${t.stroke.primary}`, paddingTop: 14 }} data-canvas-part="function-detail">
      <Row gap={16} wrap><Text weight="medium" style={{ fontFamily: 'monospace' }}>{selected.name}</Text><Text tone="secondary">{selected.detail}</Text></Row>
      <Text size="small" tone="tertiary" style={{ marginTop: 6 }}>Source: {selected.file} · main path excerpt; file dedupe and conflict branches are omitted.</Text>
    </div>
  </Stack>;
}
