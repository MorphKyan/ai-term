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

## Iterations 11–30

These milestones build on the subsequent takeover/state-stream fix already present on the branch.

| Iteration | Outcome                      | Acceptance                                                               |
| --------- | ---------------------------- | ------------------------------------------------------------------------ |
| 11        | Typed SFTP paths             | Type a directory and click Open without losing the draft                 |
| 12        | Directory-scoped search      | Navigating successfully clears the previous directory's filter           |
| 13        | Signed-out SFTP state        | Login affordance without edit-status requests while signed out           |
| 14        | Single-flight polling        | Slow edit-status calls do not overlap or survive panel unmount           |
| 15        | Single-flight file actions   | Duplicate handlers cannot enqueue another operation while one is running |
| 16        | Separate status errors       | Edit-status failures do not overwrite file-action feedback               |
| 17        | Readable file errors         | Unexpected HTML does not appear in file error messages                   |
| 18        | First-run empty state        | Unconfigured workspace directs the user to Add asset                     |
| 19        | Escape dismisses dialogs     | Config still prompts before discarding changes                           |
| 20        | Restore launcher focus       | Closing the modal returns focus to its opener                            |
| 21        | Preserved snapshots          | A malformed event does not erase the last usable view                    |
| 22        | Silent stream recovery       | No initial snapshot offers a retry after 8 seconds                       |
| 23        | Partial snapshot orientation | Assets remain visible without corresponding session rows                 |
| 24        | Hidden selections            | Users can see which selections are excluded from the batch               |
| 25        | Accessible current item      | Viewed asset is distinct from batch selection                            |
| 26        | Modal tab loop               | Tab and Shift+Tab stay inside the active dialog                          |
| 27        | Searchable operation history | Filter results locally by command or identifier                          |
| 28        | Copy operation ID            | Copy only the explicit identifier on user action                         |
| 29        | Reduced-motion terminal      | Initial cursor blink respects the system preference                      |
| 30        | Filter feedback              | SFTP shows the number of matches alongside directory totals              |

File and recovery exercises use mock responses or a local synthetic fixture. No production portal, account, terminal lease rules, or command execution pipeline is changed by this batch.
