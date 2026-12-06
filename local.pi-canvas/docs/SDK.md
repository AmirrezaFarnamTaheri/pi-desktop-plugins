# SDK 0.3: generation contract

A canvas is a TSX file that default-exports a React component and imports only from `@codex-canvas/sdk`.
Do not import React, Node, URL, third-party packages or local files; the automatic JSX runtime is provided by the compiler.

```tsx
import { Stack, H1, Text, Row, Button, useCanvasState, useHostTheme } from '@codex-canvas/sdk';

export default function Canvas() {
  const theme = useHostTheme();
  const [count, setCount] = useCanvasState('count', 0);
  return <Stack gap={24} style={{ padding:24, maxWidth:960, margin:'0 auto' }}>
    <H1>Exploration report</H1>
    <Text tone="secondary">One conclusion or task description.</Text>
    <Row gap={12}>
      <Text>Clicked {count} times</Text>
      <Button onClick={() => setCount(n => n + 1)}>Add one</Button>
    </Row>
    <Text size="small" style={{ color:theme.text.tertiary }}>The selection is saved with this canvas.</Text>
  </Stack>;
}
```

## Components

| Component | Props |
|---|---|
| `Page` (optional) | `title`, `subtitle?`, `children` |
| `Section` (optional) | `title`, `id?`, `children` |
| `H1` / `H2` / `H3` / `Code` | `children`, `style?` |
| `Text` | `tone?: primary / secondary / tertiary / quaternary`, `size?: body / small`, `weight?: normal / medium / semibold / bold`, `as?: p / span`, `italic?`, `truncate?`, `style?`, `children` |
| `Stack` / `Row` | `gap?`, `children`, `style?`; Row also supports `justify`, `align`, `wrap` |
| `Grid` | `columns: number / CSS grid-template-columns`, `gap?`, `align?`, `style?`, `children` |
| `Card` / `CardHeader` / `CardBody` | `children`, `style?`; Card supports `variant?: default / borderless`, `collapsible`, `defaultOpen`, `open`, `onOpenChange`; CardHeader supports `trailing` |
| `Stat` | `label`, `value`, `tone?: success / danger / warning / info`, `style?` |
| `Pill` | `children`, `active?`, `onClick?`, `size?: sm / md`, `leadingContent?`, `keyboardHint?`, `title?`, `style?`, `tone?: neutral / added / deleted / renamed / success / warning / info` |
| `Callout` | `title?`, `children`, `tone?: info / success / warning / danger / neutral` |
| `Table` | `headers: ReactNode[]`, `rows: ReactNode[][]`, `columnAlign?: (left / center / right)[]`, `rowTone?: (success / danger / warning / info / neutral)[]`, `framed?`, `striped?`, `stickyHeader?`, `style?`, `emptyMessage?` |
| `Button` | `children`, `onClick?`, `disabled?`, `variant?: primary / secondary / ghost` |
| `Select` | `value?`, `onChange?(value: string)`, `options: {value,label}[]` |
| `LineChart` / `BarChart` | `categories: string[]`, `series: {name,data:number[],tone?}[]`, `height?`, `valueSuffix?`, `style?`; LineChart supports `fill?`; BarChart supports `stacked?`, `horizontal?`, `normalized?` |
| `PieChart` | `data: {label,value,tone?}[]`, `size?`, `donut?` |
| `RelationshipGraph` | `nodes: {id,label,detail?}[]`, `edges: {from,to,label?}[]`, `selected?`, `onSelect?(id)` |
| `Link` | `href`, `children`, `style?`; a link to external material, rendered as a normal link |
| `Divider` / `Spacer` | layout separators and filler |

The complete types are defined by the pinned SDK and third-party dependency `.d.ts` files. The installed package's `vendor/types.json` holds a read-only snapshot of the declarations; the renderer interfaces in source live in `packages/renderer/src/components.tsx`.
`DiffView` / `DiffStats` are passed through, but the first-version review example focuses on a findings list.
Relationship graphs use an automatic grid layout and suit a small number of modules; the first version offers no dragging or complex graph layout.

## Visuals and theming

The default follows a compact Cursor Canvas composition: H1 24/30, H2 18/24, H3 16/22, body 14/20, small text 12/16; layout spacing is usually 8, 12, 16 or 24. Page no longer adds a brand eyebrow or oversized title. Prefer composing freely with Stack / Row / Grid; Page / Section are not required.

`useHostTheme()` returns values for the current light/dark mode:

- `kind`: `light` / `dark`.
- `bg`: `editor`, `chrome`, `elevated`.
- `text`: `primary`, `secondary`, `tertiary`, `quaternary`, `link`, `onAccent`.
- `stroke`: `primary`, `secondary`, `tertiary`.
- `fill`: `primary`, `secondary`, `tertiary`, `quaternary`.
- `accent`: `primary`, `control`, `controlHover`.
- `diff`: `insertedLine`, `removedLine`, `stripAdded`, `stripRemoved`.

Use tokens such as `theme.text.secondary` rather than hardcoding colors inside the canvas. This interface wraps a third-party implementation through the renderer; it does not include the native Cursor SDK's `spacing`, `radius` or IDE-action extensions. Spacing and corner radius use plain numbers. Persistent state still uses this project's `useCanvasState`, not a third-party localStorage hook.

The 1.1.0 workbench offers bright white, warm paper, teal mist, graphite black, midnight blue or follow-the-host. `kind` still returns `light` / `dark`, and the tokens return the actual colors of the current selection; standard components and custom SVG should use the same token set. The theme preference is stored in the canvas library and is not a state key of the generated view.

## Hooks and state

The SDK provides `useState`, `useEffect`, `useMemo`, `useCallback`, `useRef`, plus its own `useCanvasState<T>(key, initial)`.

- A `useCanvasState` value must be JSON: a string, finite number, boolean, null, array or plain object.
- A key is 1–80 characters of ASCII letters, digits, dot, hyphen or underscore. Prototype property keys are rejected.
- A single value is capped at 32 KB; whole-canvas state is capped at 128 KB.
- The default is used only when the key does not exist. A source update does not clear existing state; use a new key when changing the data type.
- State is written to disk through the trusted shell and does not rely on the generated iframe's localStorage.
- When multiple views conflict, the current key is re-read and replayed. Other keys are preserved; for the same key, the last successful commit wins.
- The shell reports persistence success or failure. Wait for "interaction state saved" before closing the window.

A plain `useState` is not preserved across reloads. The SDK does not expose host messaging or MCP calls.

## Runtime boundaries

Source is capped at 256 KB; static imports and re-exports may only target the SDK. Dynamic imports, require, direct eval / Function and triple-slash references return a policy diagnostic.
These constraints are not a standalone security sandbox. The execution boundary is a same-origin-less iframe, CSP and a restricted message protocol.

A view cannot reach the network, access Node, access the host or read a service token. The only view messages allowed are render status and state-key updates for this canvas.
An infinite loop in the browser can still block the current preview page; the first version has no CPU quota or separate render process. Do not treat it as a hosted execution platform for untrusted third parties.
