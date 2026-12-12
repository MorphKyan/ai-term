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

## Iterations 31–60

All numbered entries change product behavior. Browser tests use staged responses or synthetic local fixtures, never a real bastion.

| Iteration | Change and acceptance                                                                  |
| --------- | -------------------------------------------------------------------------------------- |
| 31        | Reload keeps the viewed connection, not its input lease.                               |
| 32        | Filter enabled and disabled assets; disabled ones cannot join a batch.                 |
| 33        | Optional name ordering puts numeric suffix 2 before 10.                                |
| 34        | Clear all batch selections, even those hidden by filters.                              |
| 35        | Reveal the current asset without changing its selected connection.                     |
| 36        | Pin assets and filter to favorites; persist only favorite names in the browser.        |
| 37        | Running-only filtering selects the connection with the running operation.              |
| 38        | Canceling close does not send a request or end the Shell.                              |
| 39        | Late close responses cannot override a later asset selection.                          |
| 40        | Disabled assets explain how to re-enable new connections.                              |
| 41        | Operation status and text filters work together.                                       |
| 42        | Load more history on demand without limiting what the search matches.                  |
| 43        | Finished operations show elapsed duration when timestamps are available.               |
| 44        | Wrap long output without altering the underlying text.                                 |
| 45        | Copy only the output already loaded and shown on explicit click.                       |
| 46        | Keep independent command drafts in memory for each connection; reload clears them.     |
| 47        | Clear the current draft without affecting other connections.                           |
| 48        | Refresh an operation by ID without re-executing its command.                           |
| 49        | A failed poll preserves the last known state and offers a read-only refresh.           |
| 50        | A shorter status snapshot cannot overwrite already loaded pages.                       |
| 51        | SFTP breadcrumbs jump directly to an ancestor.                                         |
| 52        | Resolve relative paths starting at the confirmed directory.                            |
| 53        | Sort files by size or modification time without querying the remote again.             |
| 54        | Filter by file type and name without hiding directory totals.                          |
| 55        | Copy the confirmed directory even if the location field contains an unsubmitted draft. |
| 56        | Refuse to save HTML or other unexpected payloads as a successful file download.        |
| 57        | Report a confirmed upload separately from a failed listing refresh.                    |
| 58        | Require an explicit Edit gesture before opening a remote file in a local editor.       |
| 59        | Pause status queries while the SFTP panel is collapsed; editing itself continues.      |
| 60        | Reject malformed file/status data without erasing usable state.                        |

No new packages, authentication flow changes, command execution changes, or deployment.

## Iterations 61–90

| Iteration | Behavior to verify                                                                              |
| --------- | ----------------------------------------------------------------------------------------------- |
| 61        | Explicitly set whether an asset accepts new connections in its editor.                          |
| 62        | Block deleting a configured bastion while assets reference it and name those assets.            |
| 63        | Undo a pending asset deletion without losing its unsaved edits.                                 |
| 64        | Restore the opened config in place without saving or closing.                                   |
| 65        | Detect a duplicate asset name while typing.                                                     |
| 66        | Cancel from the form while keeping the unsaved-changes guard.                                   |
| 67        | Move focus to the safe choice when the discard prompt opens.                                    |
| 68        | Explain that a newly saved port takes effect only after restart.                                |
| 69        | Report a confirmed settings save independently of a failed status refresh.                      |
| 70        | Block saving over an external config change received during editing.                            |
| 71        | Submit one UI action even if activation repeats before redraw.                                  |
| 72        | Dismiss the result without touching draft, history, or command execution.                       |
| 73        | Reject invalid operation results without discarding usable output.                              |
| 74        | Abort a result’s outstanding poll when it is dismissed.                                         |
| 75        | Preserve loaded pages when a manual refresh returns a shorter snapshot.                         |
| 76        | Highlight the history entry that owns the displayed result.                                     |
| 77        | Filter completed operations by nonzero exit code.                                               |
| 78        | Ignore invalid terminal frames while accepting subsequent valid output.                         |
| 79        | Back off fast terminal disconnect loops; reset after a stable connection.                       |
| 80        | Adjust terminal font size without reopening its socket.                                         |
| 81        | Preview the upload destination and confirm before any file is sent.                             |
| 82        | Upload a group sequentially; stop and report partial success at the first unconfirmed transfer. |
| 83        | Return to the last successfully visited remote directory.                                       |
| 84        | Refresh SFTP edit status without an overlapping stale poll.                                     |
| 85        | Show the last known edit count in the collapsed SFTP panel.                                     |
| 86        | Warn before stopping an edit that may have unsynced changes.                                    |
| 87        | Stop queued transfers when the authorized panel is left; never replay automatically.            |
| 88        | Resume the last directory after regaining portal access.                                        |
| 89        | Copy a complete file path without opening or downloading it.                                    |
| 90        | Render large directories incrementally while searching every loaded entry.                      |

All route and terminal checks use configured test fixtures or synthetic browser responses. No real portal or deployment is required.
