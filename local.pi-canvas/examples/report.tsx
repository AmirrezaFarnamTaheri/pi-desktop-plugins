import { Stack, H1, H2, Text, Grid, Stat, LineChart, Table, Select, Row, Pill, useCanvasState, useHostTheme } from '@codex-canvas/sdk';

// Illustrative data only. Replace with cited source data for a real report.
const rows = [
  { team: 'Product', month: 'May', planned: 32, done: 29 }, { team: 'Product', month: 'June', planned: 38, done: 35 },
  { team: 'Product', month: 'July', planned: 42, done: 40 }, { team: 'Product', month: 'August', planned: 45, done: 44 },
  { team: 'Engineering', month: 'May', planned: 48, done: 40 }, { team: 'Engineering', month: 'June', planned: 55, done: 49 },
  { team: 'Engineering', month: 'July', planned: 60, done: 56 }, { team: 'Engineering', month: 'August', planned: 66, done: 64 },
];
const months = ['May', 'June', 'July', 'August'];
export default function Report() {
  const theme = useHostTheme();
  const [team, setTeam] = useCanvasState('team', 'All');
  const filtered = rows.filter(r => team === 'All' || r.team === team);
  const total = filtered.reduce((sum, r) => sum + r.done, 0);
  const planned = filtered.reduce((sum, r) => sum + r.planned, 0);
  const monthly = (field: 'done' | 'planned') => months.map(month => filtered.filter(r => r.month === month).reduce((sum, r) => sum + r[field], 0));
  return <Stack gap={24} style={{ padding:24, maxWidth:960, margin:'0 auto' }}>
    <Stack gap={8}>
      <Row gap={12} wrap><H1>Team delivery cadence</H1><Pill size="sm">Demo data</Pill></Row>
      <Text tone="secondary">From May to August, delivery volume kept growing and completed work moved steadily closer to plan.</Text>
    </Stack>
    <Row justify="space-between" wrap gap={12}>
      <Text tone="secondary" size="small">May–August 2026 · Unit: tasks</Text>
      <Row gap={8}><Text size="small">Team</Text><Select value={team} onChange={setTeam} options={['All', 'Product', 'Engineering'].map(value => ({ value, label:value === 'All' ? 'All teams' : value }))} /></Row>
    </Row>
    <Grid columns="repeat(auto-fit, minmax(min(100%, 160px), 1fr))" gap={20}>
      <Stat label="Tasks completed" value={`${total} tasks`} />
      <Stat label="Plan completion rate" value={`${Math.round(total / planned * 100)}%`} />
      <Stat label="Not yet completed" value={`${planned - total} tasks`} />
    </Grid>
    <Stack gap={12}>
      <H2>Monthly planned vs. completed</H2>
      <LineChart categories={months} height={260} valueSuffix=" tasks" series={[
        { name:'Completed', data:monthly('done'), tone:'info' },
        { name:'Planned', data:monthly('planned'), tone:'neutral' },
      ]} />
      <Text tone="tertiary" size="small">Source: built-in demo data, not real business metrics. Completion rate = completed ÷ planned.</Text>
    </Stack>
    <Stack gap={12}>
      <Row justify="space-between"><H2>Delivery detail</H2><Text size="small" tone="tertiary">{filtered.length} records</Text></Row>
      <Table framed striped headers={['Team', 'Month', 'Planned / tasks', 'Completed / tasks', 'Completion rate']} rows={filtered.map(r => [r.team, r.month, r.planned, r.done, `${Math.round(r.done / r.planned * 100)}%`])} columnAlign={['left', 'left', 'right', 'right', 'right']} />
    </Stack>
    <Text size="small" style={{ color:theme.text.tertiary }}>The filter updates the stats, trend and detail together; the selection is saved with this canvas.</Text>
  </Stack>;
}
