# AI Term product iterations

AI Term should make it easy to see which authorized session is active, what is currently happening, and what the next safe action is. Improve orientation and feedback before adding surface area.

This branch uses numbered, independently reviewable milestones rather than production releases. Only mark an iteration verified after its checks pass. Do not test against real assets or change authentication, host verification, lease semantics or command execution in this series.

| Iteration | Outcome                           | Acceptance                                                         |
| --------- | --------------------------------- | ------------------------------------------------------------------ |
| 01        | Engineering rules                 | One contributor checklist and lint boundaries                      |
| 02        | Reproducible installs             | npm registry URLs work with current npm and preserve integrity     |
| 03        | Reliable test teardown            | Local test artifacts clean up without transient directory races    |
| 04        | First-run and offline orientation | No endless loading screen on failed initial connection             |
| 05        | Asset selection                   | Keyboard-first search and explicit empty-state feedback            |
| 06        | Connection navigation             | One-click return to the current asset's default view               |
| 07        | File discovery                    | Filter the current directory locally without extra remote requests |
| 08        | File presentation                 | Predictable sorting and useful, consistent sizes                   |
| 09        | Action feedback                   | Clear messages when requests fail without a usable response        |
| 10        | Release readiness                 | Review and document the verified workflows and remaining limits    |
| 11        | Recoverable web errors            | Report malformed takeover results and resume a closed state stream |

## How to review this branch

- Try the first-run retry while the local service is unavailable, then start the service. The page should recover without a reload.
- If the state stream closes after the page loads, use **重新连接** in the header to restore updates and keep the current view.
- Press `/` outside an input or terminal to focus asset search; press Escape inside search to clear it.
- When viewing a named connection, use **返回默认连接** to switch back. Switching never connects, closes, or takes over a session.
- In the file panel, filter only the listed names; directories stay first and numbered names use natural order. Clearing the filter brings entries back without refreshing.
- With reduced motion enabled, buttons and switch controls do not animate. Tab navigation leaves a visible keyboard focus ring.

Run `npm ci` and `npm run verify` from Linux/WSL with Node 24, tmux, OpenSSH, flock and Chromium. The browser suite uses synthetic sessions and file fixtures. A green suite is not proof of compatibility with a real portal or deployment. No provider credentials or live connection are needed.
