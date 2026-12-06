import { Stack, Row, Grid, H1, H2, Text, Pill, Card, CardHeader, CardBody, Table, Callout, useCanvasState } from '@codex-canvas/sdk';

// Illustrative decision model, not a vendor benchmark or measured score.
const contexts = {
  personal: { label: 'Personal tool', title: 'Single user, local machine: start with local files', reason: 'Fewer deployment steps and a data structure that is easy to inspect. Get import/export and backup right first, then evolve as collaboration needs appear.' },
  team: { label: 'Collaborative app', title: 'Multiple collaborators: evaluate a managed database first', reason: 'Clarify permissions, concurrent writes and recovery requirements first, then evaluate service configuration and cost. Both options need a backup strategy.' },
};

export default function Comparison() {
  const [context, setContext] = useCanvasState('comparisonContext', 'personal');
  const choice = contexts[context as keyof typeof contexts] ?? contexts.personal;
  return <Stack gap={20} style={{ padding: 24, maxWidth: 960, margin: '0 auto' }}>
    <Row gap={12} wrap><H1>Choosing a storage approach</H1><Pill size="sm">Decision example</Pill></Row>
    <Row justify="space-between" gap={12} wrap>
      <Text tone="secondary">Start from the usage scenario, then compare the operations and collaboration trade-offs.</Text>
      <Row gap={8}>{Object.entries(contexts).map(([key, value]) => <Pill key={key} active={context === key} onClick={() => setContext(key)}>{value.label}</Pill>)}</Row>
    </Row>
    <div data-canvas-part="recommendation"><Callout title={choice.title} tone="info">{choice.reason}</Callout></div>
    <Grid columns="repeat(auto-fit, minmax(min(100%, 260px), 1fr))" gap={16}>
      <Card><CardHeader trailing={<Pill size="sm">Option A</Pill>}>Local files</CardHeader><CardBody><Text weight="medium">Local first · data lives on this machine</Text><Text tone="secondary">Suits personal tools, prototypes and single-process apps. Concurrency, migration and backup are the application's responsibility.</Text></CardBody></Card>
      <Card><CardHeader trailing={<Pill size="sm">Option B</Pill>}>Managed database</CardHeader><CardBody><Text weight="medium">Service-based · built for shared data</Text><Text tone="secondary">Suits apps that need shared access. Permissions, connections, quotas and service configuration must be managed.</Text></CardBody></Card>
    </Grid>
    <Stack gap={12}>
      <H2>Key trade-offs</H2>
      <Table framed striped headers={['Factor', 'Local files', 'Managed database']} rows={[
        ['Getting started', 'The app reads and writes files', 'Provision an instance and connection'],
        ['Offline work', 'Can be designed fully offline', 'Usually needs a service connection'],
        ['Collaboration and concurrency', 'Design your own coordination', 'Use database capabilities and configure permissions'],
        ['Backup and recovery', 'Copy, verify and restore process', 'Evaluate the service backup policy and rehearse recovery'],
        ['Good starting point', 'Single user, local, simple structure', 'Shared, multi-user, clear query needs'],
      ]} />
    </Stack>
    <Text size="small" tone="tertiary">Illustrative model: compares two deployment approaches and is not a commitment about any product. Switching scenarios updates the recommendation and sends no AI request.</Text>
  </Stack>;
}
