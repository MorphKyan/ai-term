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
