import { Stack, Row, H1, Text, Pill, Button, useCanvasState, useHostTheme } from '@codex-canvas/sdk';

const nodes = [
  { id: 'server', x: 8, y: 72, name: 'mcp-server', sub: 'service entry + workbench entry', detail: 'The service entry depends on runtime; the workbench entry depends on host-bridge. They share one source package and are built separately for the two environments.' },
  { id: 'runtime', x: 330, y: 72, name: 'runtime', sub: 'TypeScript · esbuild · node:fs', detail: 'Compiling and file storage run only in the Node service. The build resolves the SDK / renderer and never executes the generated components in Node.' },
  { id: 'bridge', x: 330, y: 210, name: 'host-bridge', sub: 'MCP Apps · [OI] extensions', detail: 'The host bridge only reaches the trusted workbench and is never exposed to the generated Canvas. [OI] extensions depend on what the host actually provides.' },
  { id: 'generated', x: 8, y: 348, name: 'generated TSX', sub: 'the only allowed import: Canvas SDK', detail: 'Generated code gets components and hooks only through the SDK; it cannot import React package names, Node or third-party renderers directly.' },
  { id: 'sdk', x: 330, y: 348, name: 'sdk', sub: 'component contract · hooks · state', detail: 'The SDK exports renderer components and React hooks, and persists interaction state over a controlled message channel.' },
  { id: 'renderer', x: 652, y: 348, name: 'renderer', sub: 'cursor-canvas-web · Mantine', detail: 'Wraps third-party components, theming, mounting and Design mode. The PartSelection reference to runtime/contracts is type-only and is erased at compile time.' },
];

export default function Dependencies() {
  const t = useHostTheme();
  const [focus, select] = useCanvasState('dependencies.focus', 'sdk');
  const [showTypes, setShowTypes] = useCanvasState('dependencies.types', false);
  const active = nodes.find(n => n.id === focus) ?? nodes[4]!;
  return <Stack gap={16} style={{ padding: 24, maxWidth: 1000, margin: '0 auto' }}>
    <Row justify="space-between" wrap><H1>Dependencies have direction, boundaries stay stable</H1><Pill size="sm">Module dependency graph</Pill></Row>
    <Row justify="space-between" wrap gap={12}><Text tone="secondary">Arrows point from consumer to provider; third-party components are concentrated in renderer.</Text><Row gap={6}><Button variant={!showTypes ? 'primary' : 'ghost'} onClick={() => setShowTypes(false)}>Runtime dependencies</Button><Button variant={showTypes ? 'primary' : 'ghost'} onClick={() => setShowTypes(true)}>Include type references</Button></Row></Row>
    <div style={{ overflowX: 'auto' }} data-canvas-part="dependency-graph">
      <svg viewBox="0 0 940 436" role="group" aria-label="Project modules and dependency direction" style={{ width: '100%', minWidth: 700, display: 'block', fontFamily: 'inherit' }}>
        <defs><marker id="dep-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10Z" fill={t.text.secondary} /></marker></defs>
        <path d="M8 174H916M8 312H916" stroke={t.stroke.primary} strokeDasharray="3 5" />
        <text x={8} y={56} fill={t.text.tertiary} fontSize={11}>NODE SERVICE</text><text x={8} y={198} fill={t.text.tertiary} fontSize={11}>TRUSTED UI</text><text x={8} y={336} fill={t.text.tertiary} fontSize={11}>SANDBOX VIEW</text>
        {['M240 110H322', 'M240 120H277V248H322', 'M240 386H322', 'M562 386H644'].map(d => <path key={d} d={d} fill="none" stroke={t.text.secondary} markerEnd="url(#dep-arrow)" />)}
        <text x={276} y={235} textAnchor="middle" fill={t.text.tertiary} fontSize={10}>UI</text>
        <text x={276} y={374} textAnchor="middle" fill={t.text.secondary} fontSize={10}>import</text>
        <text x={606} y={374} textAnchor="middle" fill={t.text.secondary} fontSize={10}>export</text>
        {showTypes && <g>
          <path d="M884 386H915V28H446V64" fill="none" stroke={t.accent.primary} strokeDasharray="5 4" markerEnd="url(#dep-arrow)" />
          <text x={674} y={19} textAnchor="middle" fill={t.accent.primary} fontSize={11}>import type · PartSelection (erased at compile time)</text>
          <text x={670} y={52} textAnchor="middle" fill={t.text.tertiary} fontSize={10}>shell also references contracts types; omitted from this graph</text>
        </g>}
        <text x={658} y={110} fill={t.text.secondary} fontSize={14}>Compiling is not executing</text>
        <text x={658} y={132} fill={t.text.tertiary} fontSize={12}>Node builds the browser bundle and does not run user components.</text>
        <text x={658} y={246} fill={t.text.secondary} fontSize={14}>The bridge never enters the sandbox</text>
        <text x={658} y={268} fill={t.text.tertiary} fontSize={12}>The view holds no service token or host API.</text>
        {nodes.map(n => <g key={n.id} role="button" tabIndex={0} aria-label={n.name} aria-pressed={active.id === n.id} onClick={() => select(n.id)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(n.id); } }} style={{ cursor: 'pointer' }}>
          <rect x={n.x} y={n.y} width={232} height={76} rx={5} fill={active.id === n.id ? t.fill.secondary : t.bg.editor} stroke={active.id === n.id ? t.accent.primary : t.stroke.primary} />
          <text x={n.x + 15} y={n.y + 31} fill={t.text.primary} fontFamily="monospace" fontWeight={600} fontSize={15}>{n.name}</text>
          <text x={n.x + 15} y={n.y + 54} fill={t.text.secondary} fontSize={11}>{n.sub}</text>
        </g>)}
      </svg>
    </div>
    <div style={{ borderTop: `1px solid ${t.stroke.primary}`, paddingTop: 14 }}><Row gap={16} wrap><Text weight="medium" style={{ fontFamily: 'monospace' }}>{active.name}</Text><Text tone="secondary">{active.detail}</Text></Row></div>
    <Text size="small" tone="tertiary">Source: static imports and exports in packages/*/src · a selection of key dependencies, not the full npm dependency tree. Toggle type references to see cross-layer type sharing.</Text>
  </Stack>;
}
