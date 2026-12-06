import { Stack, Row, Grid, H1, H2, Text, Pill, Stat, BarChart, PieChart, useCanvasState } from '@codex-canvas/sdk';

// Synthetic daily counts. Totals and conversion percentages are derived below.
const days = [
  { day: 'Mon', direct: 90, repo: 42, shared: 27, actions: 55 },
  { day: 'Tue', direct: 108, repo: 48, shared: 30, actions: 66 },
  { day: 'Wed', direct: 124, repo: 60, shared: 36, actions: 84 },
  { day: 'Thu', direct: 112, repo: 56, shared: 34, actions: 77 },
  { day: 'Fri', direct: 146, repo: 72, shared: 45, actions: 103 },
  { day: 'Sat', direct: 98, repo: 52, shared: 40, actions: 76 },
  { day: 'Sun', direct: 116, repo: 63, shared: 46, actions: 94 },
];

export default function Charts() {
  const [range, setRange] = useCanvasState('chartRange', 'week');
  const visible = range === 'recent' ? days.slice(-5) : days;
  const sum = (field: 'direct' | 'repo' | 'shared' | 'actions') => visible.reduce((total, day) => total + day[field], 0);
  const views = sum('direct') + sum('repo') + sum('shared');
  const channels = [{ label: 'Direct', value: sum('direct'), tone: 'info' as const }, { label: 'Repository', value: sum('repo'), tone: 'neutral' as const }, { label: 'Shared link', value: sum('shared'), tone: 'warning' as const }];
  return <Stack gap={24} style={{ padding: 24, maxWidth: 960, margin: '0 auto' }}>
    <Row justify="space-between" gap={12} wrap><Row gap={12}><H1>Product usage overview</H1><Pill size="sm">Demo data</Pill></Row><Row gap={8}>
      <Pill active={range === 'week'} onClick={() => setRange('week')}>All 7 days</Pill><Pill active={range === 'recent'} onClick={() => setRange('recent')}>Last 5 days</Pill>
    </Row></Row>
    <Text tone="secondary">One filter shows visit trend, meaningful actions and source mix at the same time.</Text>
    <Grid columns="repeat(auto-fit, minmax(min(100%, 180px), 1fr))" gap={16}>
      <Stat label="Visits" value={views.toLocaleString()} /><Stat label="Meaningful actions" value={sum('actions')} /><Stat label="Actions / visit" value={`${Math.round(sum('actions') / views * 100)}%`} />
    </Grid>
    <Grid columns="repeat(auto-fit, minmax(min(100%, 300px), 1fr))" gap={28}>
      <Stack gap={12}><H2>Visits and actions</H2><Text tone="tertiary" size="small">Daily count · unit: events</Text>
        <BarChart height={250} categories={visible.map(day => day.day)} valueSuffix=" events" series={[
          { name: 'Visits', data: visible.map(day => day.direct + day.repo + day.shared), tone: 'info' },
          { name: 'Meaningful actions', data: visible.map(day => day.actions), tone: 'neutral' },
        ]} />
      </Stack>
      <Stack gap={12}><H2>Where visits come from</H2><Text tone="tertiary" size="small">Source counts · matches total visits on the left</Text>
        <PieChart donut size={210} data={channels} />
        <Grid columns={3} gap={8}>{channels.map(channel => <Stack key={channel.label} gap={4}><Text size="small" tone="secondary">{channel.label}</Text><Text size="small" weight="medium">{channel.value} events · {Math.round(channel.value / views * 100)}%</Text></Stack>)}</Grid>
      </Stack>
    </Grid>
    <Text tone="tertiary" size="small">Source: built-in synthetic sample. Each meaningful action counts as one event and does not represent unique users or real product performance. Ratios are computed from the current filter.</Text>
  </Stack>;
}
