import { Stack, Row, H1, Text, Pill, useCanvasState, useHostTheme } from '@codex-canvas/sdk';

// A source-derived runtime view, not a deployment or network topology.
const modules = [
  { id: 'mcp', name: 'CanvasService', detail: 'Validates session and canvas identity, then dispatches publish, read, status and feedback requests.', path: 'packages/mcp-server/src/service.ts' },
  { id: 'runtime', name: 'Compiler', detail: 'Checks imports and types, then emits browser JS / CSS. Node never executes the generated React module.', path: 'packages/runtime/src/compiler.ts' },
  { id: 'store', name: 'CanvasStore', detail: 'Stores source attempts, successful builds and interaction state; a failed compile keeps the last good version.', path: 'packages/runtime/src/store.ts' },
  { id: 'shell', name: 'Trusted workbench', detail: 'Manages candidate iframes, compile diagnostics and Design mode. Ordinary interaction sends no AI messages.', path: 'packages/mcp-server/src/ui/' },
  { id: 'bridge', name: 'HostBridge', detail: 'Adapts MCP Apps and the browser fallback; only an explicit user action requests host messaging capability.', path: 'packages/host-bridge/src/index.ts' },
  { id: 'view', name: 'Generated canvas', detail: 'Runs inside a sandbox iframe and imports only the Canvas SDK. No Node, service token or host bridge.', path: 'packages/sdk/src/index.tsx → packages/renderer/src/' },
];

export default function Architecture() {
  const t = useHostTheme();
  const [selected, select] = useCanvasState('selectedModule', 'runtime');
  const active = modules.find(m => m.id === selected) ?? modules[1]!;
  const ink = t.stroke.primary;
  function block(id: string, x: number, y: number, w: number, title: string, subtitle: string) {
    const chosen = active.id === id;
    return <g role="button" tabIndex={0} aria-label={title} aria-pressed={chosen} onClick={() => select(id)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(id); } }} style={{ cursor: 'pointer' }}>
      <rect x={x} y={y} width={w} height={62} rx={6} fill={chosen ? t.fill.secondary : t.bg.editor} stroke={chosen ? t.accent.primary : ink} />
      <text x={x + 16} y={y + 25} fill={t.text.primary} fontSize={15} fontWeight={600}>{title}</text>
      <text x={x + 16} y={y + 45} fill={t.text.secondary} fontSize={11}>{subtitle}</text>
    </g>;
  }
  return <Stack gap={16} style={{ padding: 24, maxWidth: 1000, margin: '0 auto' }}>
    <Row justify="space-between" wrap><H1>One TSX, three runtime boundaries</H1><Pill size="sm">System architecture</Pill></Row>
    <Text tone="secondary">The service compiles and stores, the workbench coordinates interaction, and the isolated view runs the generated code.</Text>
    <div style={{ overflowX: 'auto' }} data-canvas-part="runtime-architecture">
      <svg viewBox="0 0 960 376" role="group" aria-label="Codex Canvas runtime boundaries and data flow" style={{ display: 'block', width: '100%', minWidth: 700, fontFamily: 'inherit' }}>
        <defs><marker id="arch-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10Z" fill={ink} /></marker></defs>
        {[{ x: 0, w: 280, title: 'LOCAL SERVICE', sub: 'Node · trusted service' }, { x: 350, w: 260, title: 'WORKBENCH', sub: 'Browser · trusted shell' }, { x: 680, w: 280, title: 'CANVAS', sub: 'Browser · isolated execution' }].map(zone => <g key={zone.title}>
          <text x={zone.x + 16} y={20} fill={t.text.tertiary} fontSize={11} letterSpacing={1.4}>{zone.title}</text>
          <rect x={zone.x + 1} y={36} width={zone.w - 2} height={320} rx={8} fill={t.bg.editor} stroke={ink} strokeDasharray={zone.title === 'CANVAS' ? '5 4' : undefined} />
          <text x={zone.x + 16} y={62} fill={t.text.secondary} fontSize={12}>{zone.sub}</text>
        </g>)}
        {block('mcp', 16, 82, 248, 'CanvasService', 'MCP / HTTP · session and canvas binding')}
        {block('runtime', 16, 176, 248, 'Compiler', 'import policy → TypeScript → esbuild')}
        {block('store', 16, 270, 248, 'CanvasStore', 'source/ · builds/ · state.json')}
        {['M140 144V168', 'M140 238V262'].map(d => <path key={d} d={d} fill="none" stroke={ink} markerEnd="url(#arch-arrow)" />)}
        {block('bridge', 366, 82, 228, 'HostBridge', 'MCP Apps / browser fallback')}
        {block('shell', 366, 176, 228, 'Trusted workbench', 'version · diagnostics · selection · state')}
        <path d="M480 144V168" fill="none" stroke={ink} markerEnd="url(#arch-arrow)" />
        <path d="M270 112H358" fill="none" stroke={ink} markerStart="url(#arch-arrow)" markerEnd="url(#arch-arrow)" />
        <text x={314} y={100} textAnchor="middle" fill={t.text.secondary} fontSize={10}>tool calls</text>
        <path d="M264 207H358" fill="none" stroke={ink} markerEnd="url(#arch-arrow)" />
        <text x={315} y={195} textAnchor="middle" fill={t.text.secondary} fontSize={10}>JS / CSS¹</text>
        {block('view', 696, 114, 248, 'Generated canvas', 'React · user-generated TSX / JSX')}
        <path d="M594 206H640V145H688" fill="none" stroke={ink} markerEnd="url(#arch-arrow)" />
        <text x={642} y={128} textAnchor="middle" fill={t.text.secondary} fontSize={10}>render</text>
        <path d="M820 176V203" fill="none" stroke={ink} markerEnd="url(#arch-arrow)" />
        <text x={820} y={224} textAnchor="middle" fill={t.text.primary} fontSize={14} fontFamily="monospace">@codex-canvas/sdk</text>
        <path d="M820 234V250" fill="none" stroke={ink} markerEnd="url(#arch-arrow)" />
        <text x={820} y={272} textAnchor="middle" fill={t.text.secondary} fontSize={13}>Renderer · components / theme / selection</text>
        <path d="M696 302H480V246" fill="none" stroke={ink} strokeDasharray="4 4" markerEnd="url(#arch-arrow)" />
        <text x={566} y={291} textAnchor="middle" fill={t.text.secondary} fontSize={10}>state / selection · postMessage</text>
        <text x={820} y={329} textAnchor="middle" fill={t.text.tertiary} fontSize={11}>sandbox: allow-scripts</text>
        <text x={480} y={338} textAnchor="middle" fill={t.text.tertiary} fontSize={11}>host messages are only sent on explicit user action</text>
      </svg>
    </div>
    <div style={{ borderTop: `1px solid ${t.stroke.primary}`, paddingTop: 14 }} data-canvas-part="module-detail">
      <Row gap={16} wrap><Text weight="medium">{active.name}</Text><Text tone="secondary">{active.detail}</Text></Row>
      <Text size="small" tone="tertiary" style={{ marginTop: 6, fontFamily: 'monospace' }}>{active.path}</Text>
    </div>
    <Text size="small" tone="tertiary">Source view · click a module to see its responsibility. ¹ Builds are delivered through store and service reads; arrows show logical data flow, not direct access permission.</Text>
  </Stack>;
}
