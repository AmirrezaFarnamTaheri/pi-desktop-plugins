import { Stack, Row, Grid, H1, H2, Text, Pill, Stat, useCanvasState, useHostTheme } from '@codex-canvas/sdk';

// Illustrative schedule. It is not the Codex Canvas project's delivery plan.
const tasks = [
  { id: 'research', title: 'Requirements and interaction', start: 0, span: 2, state: 'Done', owner: 'Product', detail: 'Define the user path, then complete low-fidelity interaction and a scope review.', outcome: 'requirement list · interaction prototype' },
  { id: 'foundation', title: 'Foundations', start: 1, span: 3, state: 'Done', owner: 'Engineering', detail: 'Build the data model, core interfaces and component conventions.', outcome: 'interface contracts · base components' },
  { id: 'experience', title: 'Core experience', start: 3, span: 3, state: 'In progress', owner: 'Engineering', detail: 'Complete the key pages and interactions, logging experience issues as you build.', outcome: 'usable internal test build' },
  { id: 'validation', title: 'Validation and feedback', start: 5, span: 2, state: 'Not started', owner: 'Quality', detail: 'Run usage-scenario acceptance, follow up on feedback and document known limits.', outcome: 'acceptance record · issue list' },
  { id: 'release', title: 'Docs and release', start: 6, span: 2, state: 'Not started', owner: 'Maintainers', detail: 'Prepare docs, examples and the release package for the first release.', outcome: 'user guide · release notes' },
];

export default function Roadmap() {
  const theme = useHostTheme();
  const [filter, setFilter] = useCanvasState('roadmapFilter', 'All');
  const [selected, setSelected] = useCanvasState('roadmapTask', 'experience');
  const visible = filter === 'All' ? tasks : tasks.filter(task => task.state === filter);
  const chosen = visible.find(task => task.id === selected) ?? visible[0];
  return <Stack gap={24} style={{ padding: 24, maxWidth: 960, margin: '0 auto' }}>
    <Row gap={12}><H1>From idea to delivery</H1><Pill size="sm">Sample schedule · 8 weeks</Pill></Row>
    <Text tone="secondary">Phases, timing and deliverables in one view. Click a bar to see the scope of work.</Text>
    <Grid columns={3} gap={16}><Stat label="Work phases" value={tasks.length} /><Stat label="Done" value={tasks.filter(task => task.state === 'Done').length} /><Stat label="In progress" value={tasks.filter(task => task.state === 'In progress').length} /></Grid>
    <Row gap={8} wrap>{['All', 'Done', 'In progress', 'Not started'].map(state => <Pill key={state} active={filter === state} onClick={() => setFilter(state)}>{state}</Pill>)}</Row>
    <div style={{ overflowX: 'auto' }} data-canvas-part="timeline">
      <div style={{ minWidth: 580 }}>
        <div style={{ display: 'grid', gridTemplateColumns: '140px repeat(8, 1fr)', marginBottom: 10, color: theme.text.tertiary, fontSize: 12 }}><span>Work phase</span>{Array.from({ length: 8 }, (_, week) => <span key={week} style={{ textAlign: 'center' }}>W{week + 1}</span>)}</div>
        {visible.map(task => <div key={task.id} style={{ display: 'grid', gridTemplateColumns: '140px repeat(8, 1fr)', alignItems: 'center', minHeight: 45, borderTop: `1px solid ${theme.stroke.tertiary}` }}>
          <Text size="small" weight="medium">{task.title}</Text>
          <button onClick={() => setSelected(task.id)} aria-pressed={chosen?.id === task.id} style={{ gridColumn: `${task.start + 2} / span ${task.span}`, padding: '7px 10px', margin: '5px 3px', borderRadius: 5, cursor: 'pointer', fontSize: 12, textAlign: 'left', border: `1px solid ${chosen?.id === task.id ? theme.accent.primary : theme.stroke.primary}`, color: chosen?.id === task.id ? theme.text.onAccent : theme.text.secondary, background: chosen?.id === task.id ? theme.accent.primary : theme.fill.secondary }}>{task.state} · {task.owner}</button>
        </div>)}
      </div>
    </div>
    {chosen && <Stack gap={8}><H2>{chosen.title}</H2><Text tone="secondary">{chosen.detail}</Text><Text size="small">Deliverables: {chosen.outcome}</Text></Stack>}
    <Text tone="tertiary" size="small">Fictional project schedule, used to demonstrate the timeline, filtering and phase selection; it is not a release date for this plugin. Bars are not draggable.</Text>
  </Stack>;
}
