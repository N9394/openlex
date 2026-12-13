# UI platform checklist — what emulation cannot prove (macOS + Windows)

The gated audit (`desktop/client/e2e/ui-audit.mjs`, quick mode in CI on
`macos-latest` and `windows-latest`) emulates the renderer's platform
branches in headless Chromium: it pins `navigator.platform` and the
user-agent, then asserts the `⌘K`/`Ctrl+K` hint on the chat page, the
Help page and in the Word pane (all read `navigator.platform` in
`ChatCommands.tsx` / `Help.tsx` / `add-in/taskpane.js`), and the Windows
`-webkit-app-region: drag` strip in `Layout.tsx`. That covers the
branches that read `navigator.platform`.

It cannot cover the packaged Electron shell or a real Office host.
Run these by hand on a packaged build (synthetic matters/documents only;
see also the general packaged-build checklist in PR #61, items 4, 7, 9):

| # | Check | Pass when |
|---|---|---|
| 1 | macOS title bar (`titleBarStyle: hiddenInset`) | Traffic lights do not overlap the sidebar toggle or content at 800 px wide; the window drags from the title-bar area; double-click zoom behaviour is sane |
| 2 | macOS Cmd-K | Cmd-K opens the palette in the packaged app (real accelerator/menu path, not just the page key handler); Esc closes it |
| 3 | Windows caption buttons | Minimize/maximize/close stay reachable and unclipped at 800 px; dragging the 32 px drag strip moves the window and does not select text |
| 4 | Windows Ctrl-K | Palette opens with Ctrl-K in the packaged app; Esc closes it |
| 5 | Real Word on macOS and Windows | Pane at ~320–500 px: answer table renders, redaction card dismisses, settings view scrolls fully (no clipped last line) |
| 6 | Real Outlook pane (if shipped to the tester) | Same width/Escape checks as the Word pane |
| 7 | OS fonts/rendering | EN and DE, light and dark: no clipped labels at 800/1024/1366/1920 on either OS (font metrics differ from Linux Chromium) |
| 8 | Native dialogs | File pickers and system dialogs open from the packaged app on both OSes and return to the window without losing the conversation |

Record: build version, OS + version, window size, and a screenshot per
failure. Anything emulation already asserts (24 px targets, Escape,
focus-visible ring, no sideways scroll) does not need re-checking by
hand unless it also fails visually.
