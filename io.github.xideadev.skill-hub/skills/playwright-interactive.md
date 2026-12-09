---
name: playwright-interactive
description: "A browser QA procedure built on three independent signoff gates: functional correctness, viewport fit, and visual quality, plus a short exploratory pass that exposes fragile behavior. Use when verifying a local web interface before claiming it works, especially when screenshots, clipping, or layout fit are part of the claim."
---

# Browser QA against three independent gates

UI QA fails in a predictable way: the main flow works, the screenshot looks fine at a glance, and the claim ships with a clipped panel or an unchecked control. The procedure below is built to prevent that, and it works with whatever browser tooling is at hand — a driver, a CLI, or a driven window. The gates are what matter, not the harness.

## The three gates

Functional correctness, viewport fit, and visual quality must each pass on their own; one does not imply the others.

A passing flow says nothing about whether the interface fits the viewport. A screenshot with no obvious overflow says nothing about whether every control was exercised. An aesthetically finished screen says nothing about whether the state after interaction still reads correctly. Run all three, and report each one separately.

## 1. Build the QA inventory before touching the browser

- Build the inventory from three sources: the user's requested requirements, the user-visible features or behaviors you actually implemented, and the claims you expect to make in the final response.
- Anything that appears in any of those three sources must map to at least one QA check before signoff.
- List the user-visible claims you intend to sign off on.
- List every meaningful user-facing control, mode switch, or implemented interactive behavior.
- List the state changes or view changes each control or implemented behavior can cause.
- Use this as the shared coverage list for both functional QA and visual QA. Do not let visual coverage start from a different implicit list.
- For each claim or control-state pair, note the intended functional check, the specific state where the visual check must happen, and the evidence you expect to capture.
- If a requirement is visually central but subjective, convert it into an observable QA check instead of leaving it implicit.
- Add at least 2 exploratory or off-happy-path scenarios that could expose fragile behavior.

Update the inventory during QA. Any state, control, or claim discovered mid-run gets added and covered before signoff, rather than noted and skipped.

## 2. Functional QA with real input

- Use real user controls for signoff: keyboard, mouse, click, touch, or the equivalent input APIs of your tooling.
- Verify at least one end-to-end critical flow.
- Confirm the visible result of that flow, not just internal state.
- For realtime or animation-heavy apps, verify behavior under actual interaction timing.
- Work through the shared QA inventory rather than ad hoc spot checks.
- Cover every obvious visible control at least once before signoff, not only the main happy path.
- For reversible controls or stateful toggles in the inventory, test the full cycle: initial state, changed state, and return to the initial state.
- Scripted evaluation of page state may inspect or stage state, but it does not count as signoff input.

### The exploratory pass

After the scripted checks pass, do a short exploratory pass using normal input for 30-90 seconds instead of following only the intended path.

Click the wrong thing on purpose. Tab through the interface and watch where focus lands. Type into a field that was not meant to receive that kind of input. Resize nothing yet — just use the app the way an impatient person would. This is the cheapest way to find fragile behavior, because scripted checks only ever confirm the paths you already believed in.

If the exploratory pass reveals a new state, control, or claim, add it to the shared QA inventory and cover it before signoff. Mention in the final response what the pass covered.

## 3. Visual QA

- Treat visual QA as separate from functional QA.
- Restate the user-visible claims and verify each one explicitly; do not assume a functional pass proves a visual claim.
- A user-visible claim is not signed off until it has been inspected in the specific state where it is meant to be perceived.
- Inspect the initial viewport before scrolling.
- Confirm that the initial view visibly supports the interface's primary claims; if a core promised element is not clearly perceptible there, treat that as a bug.
- Inspect all required visible regions, not just the main interaction surface.
- Inspect the states and modes already enumerated in the shared QA inventory, including at least one meaningful post-interaction state when the task is interactive.
- If motion or transitions are part of the experience, inspect at least one in-transition state in addition to the settled endpoints.
- If labels, overlays, annotations, guides, or highlights are meant to track changing content, verify that relationship after the relevant state change.
- For dynamic or interaction-dependent visuals, inspect long enough to judge stability, layering, and readability; do not rely on a single screenshot for signoff.
- For interfaces that can become denser after loading or interaction, inspect the densest realistic state you can reach during QA, not only the empty, loading, or collapsed state.
- If the product has a defined minimum supported viewport or window size, run a separate visual QA pass there; otherwise, choose a smaller but still realistic size and inspect it explicitly.
- If any intended affordance is technically present but not clearly perceptible because of weak contrast, occlusion, clipping, or instability, treat that as a visual failure.
- Look for clipping, overflow, distortion, layout imbalance, inconsistent spacing, alignment problems, illegible text, weak contrast, broken layering, and awkward motion states.
- Judge aesthetic quality as well as correctness. The interface should feel intentional, coherent, and visually pleasing for the task.
- Prefer viewport screenshots for signoff. Use full-page captures only as secondary debugging artifacts, and capture a focused screenshot when a region needs closer inspection.
- If motion makes a screenshot ambiguous, wait briefly for the UI to settle, then capture the image you are actually evaluating.
- Before signoff, explicitly ask: what visible part of this interface have I not yet inspected closely?
- Before signoff, explicitly ask: what visible defect would most likely embarrass this result if the user looked closely?

## 4. Viewport fit

Do not assume a screenshot is acceptable just because the main widget is visible. Before signoff, explicitly verify that the intended initial view matches the product requirement, using both screenshot review and numeric checks.

- Define the intended initial view before signoff. For scrollable pages, this is the above-the-fold experience. For app-like shells, games, editors, dashboards, or tools, this is the full interactive surface plus the controls and status needed to use it.
- Use screenshots as the primary evidence for fit. Numeric checks support the screenshots; they do not overrule visible clipping.
- Signoff fails if any required visible region is clipped, cut off, obscured, or pushed outside the viewport in the intended initial view, even if page-level scroll metrics appear acceptable.
- Scrolling is acceptable when the product is designed to scroll and the initial view still communicates the core experience and exposes the primary call to action or required starting context.
- For fixed-shell interfaces, scrolling is not an acceptable workaround if it is needed to reach part of the primary interactive surface or essential controls.
- Check region bounds, not just document bounds. Verify that each required visible region fits within the viewport in the startup state.
- If the product launches in a window, check the as-launched size, placement, and initial layout before any manual resize or repositioning.
- Passing viewport-fit checks only proves that the intended initial view is visible without unintended clipping or scrolling. It does not prove that the interface is visually correct or aesthetically successful.

### How scroll metrics lie

Page-level scroll reporting answers one narrow question: can the document itself scroll. It cannot see inside a fixed-height shell, an internal pane, or a hidden-overflow container, so required UI can be clipped while every document-level number looks clean.

- Do not rely on document scroll metrics alone. Fixed-height shells, internal panes, and hidden-overflow containers can clip required UI while page-level scroll checks still look clean.
- `scrollWidth` against `clientWidth` and `scrollHeight` against `clientHeight` only tell you whether the document overflows. A region clipped by an ancestor with `overflow: hidden` reports no document overflow at all.
- Augment the numeric check with bounding-rect checks for the required visible regions in the specific UI when clipping is a realistic failure mode; document-level metrics alone are not sufficient for fixed shells.
- Compare each region's rectangle against the viewport rectangle, and against the bounds of every scrolling or clipping ancestor, not only against the document.
- If screenshot review and numeric checks disagree at any point, investigate the discrepancy before signoff. Visible clipping in a screenshot is a failure to resolve, not something metrics can overrule.

What to look for when a region is clipped: content cut off mid-line or mid-control, an affordance half outside its container, a status bar or primary action pushed below the fold in a shell that was not meant to scroll, text overlapped by a sticky header or footer, and any region that only becomes fully visible after scrolling in a fixed-height layout.

## 5. Signoff

- The functional path passed with normal user input.
- Coverage is explicit against the shared QA inventory: note which requirements, implemented features, controls, states, and claims were exercised, and call out any intentional exclusions.
- The visual QA pass covered the whole relevant interface.
- Each user-visible claim has a matching visual check and a reviewed screenshot from the state, viewport, and window size where that claim matters.
- The viewport-fit checks passed for the intended initial view and for any required minimum supported viewport or window size.
- If the product launches in a window, the as-launched size, placement, and initial layout were checked before any manual resize or repositioning.
- The interface is not just functional; it is visually coherent and not aesthetically weak for the task.
- Functional correctness, viewport fit, and visual quality must each pass on their own; one does not imply the others.
- A short exploratory pass was completed for interactive products, and the response mentions what that pass covered.
- If screenshot review and numeric checks disagreed at any point, the discrepancy was investigated before signoff; visible clipping in screenshots is a failure to resolve, not something metrics can overrule.
- Include a brief negative confirmation of the main defect classes you checked for and did not find.
