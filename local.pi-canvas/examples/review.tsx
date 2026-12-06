import { Stack, Row, Grid, H1, H2, Table, Text, Code, Pill, Stat, Button, useCanvasState } from '@codex-canvas/sdk';
// Hypothetical review findings, not unresolved bugs in this project.
const findings = [
  { id: 'r1', level: 'P1', title: 'Failed build replaces a working canvas', file: 'publish.ts', detail: 'Publishing should finish compiling before switching the successful-build reference. A failed compile saves only the source and diagnostics.', fix: 'if (result.ok) { activeBuild = result.build; }' },
  { id: 'r2', level: 'P1', title: 'Concurrent edits overwrite a newer revision', file: 'store.ts', detail: 'An update should carry baseRevision. When revisions differ, read the newer source first and then merge the change.', fix: 'assert(baseRevision === current.sourceRevision);' },
  { id: 'r3', level: 'P2', title: 'Different canvases share filter state', file: 'state.ts', detail: 'Isolate state by workspace and canvas identity. The filter saves local state only and sends no messages.', fix: 'const key = workspaceId + ":" + canvasId;' },
  { id: 'r4', level: 'P2', title: 'Error message lacks a suggested action', file: 'editor.tsx', detail: 'Show the specific error and a recovery path so the user can fix it and resubmit.', fix: 'showError({ message, action: "Fix and publish again" });' },
];
export default function Review() {
  const [severity, setSeverity] = useCanvasState('reviewSeverity', 'All');
  const [selected, setSelected] = useCanvasState('finding', 'r1');
  const visible = severity === 'All' ? findings : findings.filter(item => item.level === severity);
  const finding = visible.find(item => item.id === selected) ?? visible[0]!;
  return <Stack gap={20} style={{ padding: 24, maxWidth: 960, margin: '0 auto' }}>
    <Row gap={12}><H1>Publish flow · code review</H1><Pill size="sm">Demo case</Pill></Row>
    <Text tone="secondary">Fix the issues that can cause overwrites and data loss first, then address state isolation and error messaging.</Text>
    <Grid columns={3} gap={16}><Stat label="Findings" value={findings.length} /><Stat label="P1 · fix first" value={findings.filter(item => item.level === 'P1').length} /><Stat label="P2 · follow-up" value={findings.filter(item => item.level === 'P2').length} /></Grid>
    <Row gap={8}>{['All', 'P1', 'P2'].map(level => <Pill key={level} active={severity === level} onClick={() => setSeverity(level)}>{level}</Pill>)}</Row>
    <Table framed headers={['Severity', 'Finding · click to view', 'File']} rows={visible.map(item => [<Pill size="sm" tone={item.level === 'P1' ? 'warning' : 'neutral'}>{item.level}</Pill>, <Button variant="ghost" onClick={() => setSelected(item.id)}>{item.title}</Button>, item.file])} />
    <div data-canvas-part="finding"><Stack gap={10}><H2>{finding.title}</H2><Text tone="secondary">{finding.detail}</Text><Code>{finding.fix}</Code></Stack></div>
    <Text tone="tertiary" size="small">Fictional findings and pseudocode, showing only how review content is organized; they do not mean this project still has these defects. Select an item in Design mode to request a change.</Text>
  </Stack>;
}
