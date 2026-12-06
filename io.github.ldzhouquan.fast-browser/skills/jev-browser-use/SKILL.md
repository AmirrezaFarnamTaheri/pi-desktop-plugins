---
name: jev-browser-use
description: Drive PI-Desktop's built-in work-panel browser with the fast-browser (JEV) tools: observe the page as a numbered element table, then click/type/select by index. Use for all UI navigation and interaction. CDP evaluate is only for page-script checks (cookies, URL, network).
---

# Jev Browser Use (JEV) — UI automation for PI-Desktop's built-in browser

## When to use this skill

Every **UI action** in the built-in browser (work-panel browser) goes through the Jev Browser Use (JEV) tools:
clicking menus/buttons/tabs, filling inputs, choosing dropdown options, scrolling, multi-step navigation, and reading visible page content.

Do **not** use CDP `evaluate` for any of that (CDP evaluate is only for running page scripts — see the boundary below).

## Tool inventory

| Tool | Purpose |
|---|---|
| `plugin_pi_fast_browser_jev_observe` | Injects the Jev DOM snapshot and returns a **numbered element table** (index, role, label, value, ops) plus a page text preview. Each call re-observes the current page. Element indices are stable while the page is unchanged. |
| `plugin_pi_fast_browser_jev_act` | Executes one action: `target` is an element index (`"3"`), a dropdown option (`"6:2"`), or a control command (`scroll_down`/`scroll_up`/`wait`). Pass `text` for text input. Returns the result plus the refreshed element table. |
| `plugin_pi_fast_browser_jev_run` | Fully automatic loop: navigate to a url → observe → Jev decides → execute, until done/blocked/error. Best for one-shot tasks with a clear goal. |
| `plugin_pi_fast_browser_jev_wait` | Waits for `jev_run` to reach a terminal state (done/blocked/error/canceled) or to time out. |
| `plugin_pi_fast_browser_jev_cancel` | Cancels a running `jev_run` loop. |

## Standard workflow (UI actions)

```
1. jev_observe(maxElements=60~100, includeText=true)
   → get the numbered element table and find the target element
2. jev_act(target="<index>", text="<if input is needed>")
   → click / type / select
3. Need a fresh element snapshot after the page changes → call jev_observe again (indices refresh)
```

Key points:
- **Clicking**: use the index returned by observe, e.g. `jev_act(target="5")`
- **Dropdown select**: `target="6:2"` (the 2nd option of the 6th element)
- **Input**: `jev_act(target="<textbox index>", text="content")`
- **Scrolling**: `jev_act(target="scroll_down")` / `"scroll_up"`
- **Waiting for render**: call `jev_act(target="wait")` first, or just re-run `jev_observe`; if the content is unchanged it is still loading, so observe once more
- Content area did not switch after a click: when the URL changed but the elements did not, observe again and wait for the render

## Boundary against CDP evaluate

| Scenario | Which to use |
|---|---|
| Clicking, typing, navigating, reading page UI | **JEV (this skill)** |
| Reading `document.cookie`, `location.href` | CDP `evaluate` |
| Running arbitrary page JS, checking console/network | CDP `evaluate` / `console` |
| Verifying login state (cookie + page UI) | JEV for the UI + CDP evaluate for the cookie |

Rule: **prefer JEV for UI interaction; use CDP evaluate only when you need to run page scripts.**
Most CDP methods (`Network.setCookies`, `Storage.getCookies`, `Browser.getVersion`) are disabled by the allowlist, so do not depend on them.

## Notes

- Every `jev_observe` re-observes the page; element indices are stable **only while the page is unchanged**, so you must observe again after acting.
- `jev_run` is an automatic loop, good for standalone tasks; for interactive step-by-step work use manual observe→act.
- Jev Browser Use drives PI-Desktop's work-panel browser, which is **a different browser** from the `Browser` skill (headless Playwright `Browse.ts`) — do not mix the two.
