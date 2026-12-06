# PI Canvas

PI Canvas 0.1.5 presents local interactive React canvases in PI-Desktop's **right work panel**. Open PI Canvas in the work-panel view menu after installing. No detached panel is declared or opened. The public host SDK cannot reveal/focus this view; tool selection returns opened=false and an existing visible view adopts it when safe.

The workbench supports source versions, persistent JSON state, themes, Design mode context copying and host-authorized project TSX/JSX import. Generated files import only @codex-canvas/sdk. Failed source retains the successful publication; failed candidate rendering retains the active iframe. canvas_status reports iframe readiness, not screenshots or focus.

The trusted backend has Node access to its private data and packaged assets. External project reads use host permissions. Generated React runs only in script-only sandbox iframes, without same-origin access or networking. The default package does not read chats, edit drafts or send messages. Clipboard copying is explicit. No desktop.control grant is requested; optional sending requires a separately authorized build and user action. Back up the library before uninstalling; no automatic migration is performed.

0.1.2 has real native-view and user layout evidence. 0.1.5 release checks and marketplace status are tracked in the source repository; do not assume GitHub publication is marketplace approval.

Source: https://github.com/payAgain/pi-canvas

[SDK](docs/SDK.md) · [Skill](skills/pi-canvas.md). MIT; upstream notices are preserved in docs/ and vendor/.
