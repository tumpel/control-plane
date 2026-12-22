| Field     | Value                                                                                                                                                                                                                            |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status    | Draft                                                                                                                                                                                                                            |
| Author    | Matthijs van Henten                                                                                                                                                                                                              |
| Date      | 2026-12-21                                                                                                                                                                                                                       |
| Reviewers | Matthijs van Henten                                                                                                                                                                                                              |
| Related   | [Tenets](../adr/000-tenets.md), [RFC Session Lifecycle](RFC-Session-Lifecycle.md), [RFC Prebuilds](RFC-Prebuilds.md), [Data modeling](../../rules/data-modeling.md), [Client compatibility](../../rules/client-compatibility.md) |

## Status

Draft, for review by Matthijs van Henten.

## Context

Tumpel ships from six repositories. Protocol holds the TypeSpec contract. Supervisor runs on hosts. The CLI runs on people's machines. Control plane is the Cloudflare Worker, and dashboard is the web app. Deploy puts one version of each on dev.

Protocol, supervisor and CLI publish a release candidate for each merge to main. Dashboard publishes a stable version for each merge. Control plane publishes a bundle when a person pushes a tag.

When a component's workflow completes, the control plane tells deploy. Deploy then pins the newest releases and the newest passing commits, and tags the next release candidate. Its release workflow deploys that candidate to dev and publishes `current.json`. Hosts read `current.json` to update their supervisor.

## Problem statement

People plan each breaking change's rollout by hand, and agents spend turns polling for releases. On 2026-12-21, the spec for the prebuilds breaking change worked out its release order step by step. Its point of no return was a migration that drops tables. The Session Lifecycle and Prebuilds RFCs both change contracts, and neither states a release order.

The supervisor release for the lifecycle contract took eight minutes from merge to publish: its `release` run ran from 19:30:59 to 19:38:46 UTC that day and published `v0.3.0-rc.133`. A waiting agent found it by polling.

Version numbers do not match what shipped. Deploy has tagged 330 candidates of 0.2.50 and no stable 0.2.50. Protocol candidates of 2.0.0 reach rc.53, its newest stable release is 0.20.1, and its `package.json` says 0.20.1. Supervisor candidates of 0.3.0 reach rc.133 over a newest stable 0.2.0. Control plane has two hand-cut tags, `v0.1.0` and `v0.1.1`. Deploy pins control plane and dashboard by commit SHA, and supervisor and CLI by release version.

## Business requirements

- **BR-1 Safe breaking changes.** As an engineer who ships a breaking contract change, I want each component to reach dev in a known order, so no release lands before the release it needs.
- **BR-2 Versions that tell.** As a reader of a release, I want every version number to say whether it breaks something, so I know what an upgrade costs me.
- **BR-3 Quick recovery.** As the operator, I want a broken dev back on the last working release in one step, so work resumes while the fix is built.
- **BR-4 Woken on release.** As an agent that waits on a release, I want to be woken when it publishes or reaches dev, so I spend no turns checking.
- **BR-5 Planned rollouts.** As the author of a contract-changing RFC, I want its release order in the RFC, so the spec takes its rollout from there.

## Proposal

Every component versions the same way. A merge that changes what a component ships publishes a release candidate. Its number follows from the commit messages, and a breaking commit raises the major version. Promotion turns a candidate into a stable release. Deploy pins a version of every component, and its own candidate is the Tumpel release.

Breaking changes roll out in a fixed order: protocol, then supervisor and CLI, then control plane, then dashboard. Each step waits for the release before it, and deploy refuses a step that comes too early.

When a release breaks dev, CI puts back the last Tumpel release that worked. The fix follows as a new release.

Each published release is an event. Deploy hears about every component release from it, and agents wake on it.

Contract-changing RFCs state their release order in an appendix.

The work touches the release workflows of control plane and dashboard, the control plane's GitHub relay, and assembly and release in deploy. The cost: every component carries the same two workflows, and a person promotes a candidate to get a stable version.

## Functional requirements

- FR-1. A merge to main that changes a shipped file of protocol, supervisor, CLI, control plane or dashboard publishes a release candidate.
- FR-2. Promotion publishes a candidate's commit as a stable release.
- FR-3. A breaking commit raises its component's major version, a feature the minor and a fix the patch.
- FR-4. Deploy pins every component by release version.
- FR-5. Each Tumpel release takes the largest version bump of the component releases it adds.
- FR-6. Deploy keeps a control plane off dev until the pinned supervisor speaks its oldest channel version.
- FR-7. Deploy holds back a dashboard whose protocol major the pinned control plane lacks.
- FR-8. Given the tag of an earlier Tumpel release, CI puts that release's pins back on dev as a new Tumpel release.
- FR-9. Deploy never pins a component release that a rollback removed.
- FR-10. A host runs the supervisor named in `current.json`, older or newer than its own.
- FR-11. Each published component release reaches deploy.
- FR-12. Each Tumpel release on dev is a published GitHub release of tumpel/deploy.
- FR-13. A trigger on a published release of any component or of deploy wakes the agent that armed it.
- FR-14. Each contract-changing RFC lists its release steps in order, with each step's gate and any point of no return.

## Non-functional requirements

- NFR-1. CI computes every version from the commit history. Nobody types a version or pushes a release tag.
- NFR-2. Published releases drive every step. No workflow or agent polls for a release.
- NFR-3. A tenant migration only adds tables and columns ([rule 13](../../rules/data-modeling.md)), so the last control plane runs after a rollback.
- NFR-4. Agents never deploy. CI deploys every release and every rollback.

## Operational requirements

- OR-1. CI deploys each Tumpel release to dev (BR-1).
- OR-2. The operator or the devbox janitor dispatches a rollback with the tag to restore (BR-3).
- OR-3. An agent or a person waiting on a step arms a trigger on its release event (BR-4).

## Out of scope

Promotion beyond dev, and staged hosts. The current workflows and their own designs cover them.

## Design

A release is the one thing each step waits for. A component release reaches deploy as an event. Deploy checks it against the other pins, and the Tumpel release it puts on dev is an event too.

```mermaid
flowchart LR
  M[Merge to main] --> C[Component release candidate]
  C -- release published --> R[Control plane relay]
  R -- component-released --> A{Deploy assembly gates}
  A -- refused --> X[Stays off dev]
  A -- passed --> T[Tumpel release on dev]
  T -- release published --> W[Waiting agent woken]
  T -- current.json --> H[Hosts update]
```

### Versions

Each component runs two workflows. On each push to main, `release.yml` uses convco to compute the next version from the conventional commits that touch shipped paths. It publishes a GitHub pre-release `vX.Y.Z-rc.N`, where N counts the commits since the last stable tag. `promote.yml` takes a candidate tag, rebuilds that commit, tags `vX.Y.Z` and publishes the stable release. Protocol, supervisor and CLI run both today. Control plane and dashboard adopt them in place of the hand-pushed tag and the direct stable bump. Every entry in deploy's `release-pins.json` is a release version. Deploy's own RC tag is the Tumpel release. (FR-1, FR-2, FR-4, NFR-1)

### Breaking changes

A breaking commit carries `!` or a `BREAKING CHANGE:` footer, and convco raises the major. The protocol's major rises when its contract breaks. A component's major rises when it drops support for something a released peer still uses, for example a control plane that raises its channel floor. A component that only adds support for the new contract rises a minor. Assembly compares each changed pin with its old value to pick the Tumpel release's bump. (FR-3, FR-5)

### Release order

A breaking contract change ships in four steps:

1. The protocol release.
2. The supervisor and CLI releases that speak the old and the new contract. They build against the protocol release they pin.
3. The control plane that needs them. Assembly refuses one whose `CHANNEL_PROTOCOL_OLDEST` exceeds the pinned supervisor's `CHANNEL_VERSION`. A floor raise ships only once the Tumpel release with the new supervisor is on dev and hosts have updated.
4. The dashboard. Assembly reads the protocol major it needs and refuses it when no pinned control plane serves that major.

Clients tolerate unknown values ([client compatibility](../../rules/client-compatibility.md)), so a client one step ahead keeps working. (BR-1, FR-6, FR-7)

### Point of no return

The point of no return is the first release that destroys data or state an older release needs. A migration that drops a table is one. Rule 13 keeps an ordinary release clear of one. A change that needs one names it in its release order. It ships the destructive step as its own release, after the release that stops using the data is proven on dev. (FR-14, NFR-3)

### Rollback

A deploy workflow restores dev. Its dispatch (OR-2) names the RC tag of the last good Tumpel release. The workflow commits that release's pins as a new RC and runs the release. The supersede check in `release.yml` passes, because the new commit descends from the broken one. (FR-8, NFR-4)

The workflow turns each component release it removed back into a draft. Assembly skips drafts. The fix, as that component's next release, supersedes them. Hosts follow `current.json` down as well as up. (FR-9, FR-10)

After a point of no return, dropped data and deleted objects stay gone. No release older than the destructive one runs on the new schema, so that release becomes the oldest rollback target. Giving it a release of its own keeps that target a working one.

### Release events

The control plane relays a component's published GitHub release (the `release` event with action `published`) to deploy as `component-released`. Every component goes through this one path, which replaces the mapping of workflow runs per repository in `github-handlers.ts`. Deploy publishes a GitHub release for each Tumpel RC once `current.json` is live. A Tumpel trigger on either `release` event wakes the agent or person that armed it. (FR-11 to FR-13, NFR-2)

### Release order in RFCs

A contract-changing RFC ends with an "Appendix: Release order" in the form shown below. The spec's Rollout section is built from it. `RFC-Template.md` adds this appendix. (BR-5, FR-14)

## FAQ

Why roll back and not repair dev in place?
: A rollback puts dev back on pins that already worked, with no new code. The fix comes later as its own release (Design, Rollback).

Why pin versions and not commits?
: A version says whether a change breaks. Deploy derives its own bump from the versions it pins (Design, Versions).

Does every merge publish a release?
: Every merge that touches shipped files publishes a candidate. A stable release needs a promotion (Design, Versions).

Why do rolled-back releases become drafts?
: Assembly passes over drafts, so the broken release stays off dev until its fix replaces it (Design, Rollback).

Can a rollback bring back a dropped table?
: No. The destructive release is the oldest rollback target, so it ships alone (Design, Point of no return).

Why does the dashboard ship last?
: It calls the control plane's API. Assembly holds it back until a control plane with its protocol major is pinned (Design, Release order).

How does an agent learn a release is on dev?
: It arms a trigger on deploy's published release. That release publishes when `current.json` goes live (Design, Release events).

## Appendix: Release order

A contract-changing RFC fills in this table. Each gate is a published release or a Tumpel release on dev.

| Step | Release                                      | Gate                                             |
| ---- | -------------------------------------------- | ------------------------------------------------ |
| 1    | Protocol with the new contract               | Merged                                           |
| 2    | Supervisor and CLI that speak both contracts | Protocol release published                       |
| 3    | Control plane that needs the new contract    | Tumpel release with the step 2 supervisor on dev |
| 4    | Dashboard                                    | Step 3 control plane pinned                      |

Below the table, the RFC names the release with no way back, if one exists. It says which data a rollback cannot restore after that release.

## Appendix: Rollout

1. Control plane and dashboard take on `release.yml` and `promote.yml`. Their first candidates publish before deploy pins them.
2. The relay forwards published releases from every component. The workflow run mapping goes once every component publishes releases.
3. Deploy switches the control plane and dashboard pins to versions, bumps its own version from the pins, and publishes a GitHub release per Tumpel RC.
4. Deploy adds the rollback workflow, and the supervisor follows `current.json` to an older version.
5. `RFC-Template.md` adds the release order appendix.

## Appendix: Terms used

| Term               | Meaning                                                                          |
| ------------------ | -------------------------------------------------------------------------------- |
| Release candidate  | A pre-release `vX.Y.Z-rc.N`, published for a merge to main.                      |
| Stable release     | A release `vX.Y.Z`, published by promoting a candidate.                          |
| Promotion          | Rebuilding a candidate's commit and publishing it as the stable release.         |
| Tumpel release     | A deploy RC tag: one set of component pins on dev.                               |
| Pin                | The release version of a component in `release-pins.json`.                       |
| Assembly           | Deploy's job that picks new pins and tags the next Tumpel release.               |
| `current.json`     | The release manifest in the release bucket that hosts read to update.            |
| Channel floor      | `CHANNEL_PROTOCOL_OLDEST`, the oldest channel version the control plane accepts. |
| Point of no return | The first release that destroys data an older release needs.                     |
| convco             | The tool that computes versions from conventional commits.                       |
