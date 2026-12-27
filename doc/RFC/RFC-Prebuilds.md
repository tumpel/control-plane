| Status | Author              | Date       | Reviewers | Related                                                        |
| ------ | ------------------- | ---------- | --------- | -------------------------------------------------------------- |
| Draft  | Matthijs van Henten | 2026-12-21 |           | Tenets 1 and 4 in `doc/adr/000-tenets.md`, tumpel/protocol#257 |

## Status

Draft.

## Context

Prebuilds are a build optimization and a cost optimization for Tumpel. By storing a common layer for all agents, we reduce the time spent on downloading dependencies and the cost of storing live snapshots. This RFC describes the prebuild feature and its failure modes. It takes inspiration and lessons learned from existing systems such as GitHub's caching and AWS CodeBuild.

## Problem statement

Every agent session downloads and installs its repository's dependencies from scratch. That costs minutes per session. Every session snapshot also stores the same dependencies again: snapshots average about 160 MB, and the dev bucket holds 157 GB.

Prebuilds don't help today. They only build when a person starts one, so after each release a stored prebuild no longer matches the new image, and sessions fall back to a full install.

## Business requirements

- **BR-1. Reuse dependencies.** As a developer, I want to reuse dependencies across sessions, so my sessions start faster and cost less.
- **BR-2. Hear about breakage.** As a developer, I need to hear at session start that a repository's prebuild is broken, so the fix lands before more sessions pay for it.
- **BR-3. See the state.** As a tenant member, I want to see whether a repository has a prebuild and whether it works, so I know what my session starts from.
- **BR-4. Always a way in.** As an Owner, I want to be able to start sessions without a prebuild, so a failing prebuild never blocks creating new changes, for example to fix a prebuild.
- **BR-5. Survive releases.** As a developer, I count on a prebuild to outlive new releases, so I don't rebuild after every release.
- **BR-6. Choose what builds.** As a tenant Owner, I want to choose which repositories get prebuilds, from which branch and with which secrets, so builds use the right code and credentials.
- **BR-7. Fresh without effort.** As an Owner, I need prebuilds to rebuild when the dependencies or base image change, so nobody starts them by hand.
- **BR-8. Stay in control.** As an Owner, I expect to pause, rebuild or remove prebuilds, so I control builds and storage.
- **BR-9. Act on a refusal.** As an agent, I want a refusal to name the reason and the way out, so I can retry without the prebuild.
- **BR-10. Ride out host faults.** As a developer, I expect sessions to keep starting when a host fails mid-build, so I keep working.

## Proposal

An Owner onboards a repository once, in a wizard on the dashboard. From then on, every session on that repository starts with its dependencies already installed, as long as they are unchanged. A prebuild is that stored, ready-made starting point.

The Owner picks the branch that prebuilds come from. They attach the secret sets the install needs, such as a registry token. When the Owner turns the two build settings on, prebuilds stay fresh by themselves. A merge that changes the dependencies starts a new build. So does a Tumpel release that ships a new base image. An Owner can also rebuild them now, pause them or delete them.

When a session's dependencies differ from the prebuild, the agent reads that in its first prompt. It installs them when its work needs them. That work stays in the session.

Each repository shows one status that says whether its prebuild works. While the prebuild is broken, Tumpel refuses a new session. The refusal says why, and tells the developer to start without the prebuild.

When a host fails during a build, sessions keep starting and Tumpel builds again.

The work touches the dashboard, session start, the merge and release triggers, and the prebuild contract in tumpel/protocol.

## Functional requirements

### Onboarding

- **FR-1. One configuration.** A repository has one prebuild configuration or none. Onboarding it twice is refused, and the refusal returns the existing configuration.
- **FR-2. Default branch.** An Owner who onboards a repository gets its default branch as the proposed build branch.
- **FR-3. Branch choice.** An Owner can choose another build branch, at onboarding or later.
- **FR-4. Onboarding check.** Onboarding refuses a branch that cannot build, and names the problem.
- **FR-5. Wizard fix.** When the branch has no devcontainer config or no cache key, the wizard proposes a pull request that adds it to that branch.
- **FR-6. First build.** Onboarding starts the first build at once.

### Builds

- **FR-7. Build secrets.** Every build of a repository receives the secret sets that the Owner attached to its configuration.
- **FR-8. No persona.** Builds, prebuilds and configurations belong to the repository. None of them names a persona.
- **FR-9. Eligible repositories.** Only an onboarded repository whose build branch has a working devcontainer config with a cache key gets prebuilds.
- **FR-10. Build sources.** Prebuilds come only from builds that onboarding, a merge, an Owner's activate or a new base image starts.
- **FR-11. Automatic builds.** With automatic builds on, a merge into the build branch that changes the key files starts a build.
- **FR-12. Failed key.** A merge whose key files match the last build that failed by itself starts nothing.
- **FR-13. Automatic builds off.** With automatic builds off, merges start no builds.
- **FR-14. Base image rebuilds.** With base image rebuilds on, each new base image starts a build.

### Sessions

- **FR-15. Start from the prebuild.** A session on an Active repository starts from the newest prebuild.
- **FR-16. Skip the install.** When the key files of a session match the prebuild's, the session skips the install.
- **FR-17. Install on demand.** If any key file changed, the agent starts without waiting for an install. Its first prompt says that the dependencies differ and what to run. The agent runs the install when its work needs it, with the session's own secrets.
- **FR-18. Sessions keep their work.** Nothing a session installs ends up in a prebuild.
- **FR-19. Checkout branch.** The branch a session checks out never picks its prebuild and never changes the status.
- **FR-20. Refused session.** A developer who starts a session while the status is Failing or Failed gets a refusal that names the reason.
- **FR-21. No-prebuild flag.** The no-prebuild flag always starts a session, on the plain base image, on any repository and in every status, Failing and Failed included.
- **FR-22. Plain start.** A session on a repository with no configuration, or with a Pending or Inactive one, boots the plain base image.
- **FR-23. Lost base image.** A session whose prebuild sits on a base image that is no longer stored fails to start and says why.

### Status and control

- **FR-24. Five statuses.** Anyone in the tenant sees one of five statuses for a configuration: Pending, Active, Inactive, Failing or Failed.
- **FR-25. Failing.** A build that fails by itself, or a session that finds its base image gone, moves the status to Failing with the reason.
- **FR-26. Failure run.** Every build failing by itself counts towards a run of failures, including builds an Owner started.
- **FR-27. Failed.** The failure that brings the run to the tenant's failure limit moves the status to Failed. A Failed configuration starts no automatic builds.
- **FR-28. Reset.** A successful build or an Owner's activate resets the run.
- **FR-29. Owner sets status.** Only an Owner sets the status, and only to Active or Inactive.
- **FR-30. Activate builds.** Setting Active starts a build, even when the key files have not changed.
- **FR-31. Deactivate.** Setting Inactive stops the running build and starts no new ones.
- **FR-32. Kept prebuild.** Inactive keeps the newest prebuild, so the next activate uses it at once.

### Cleanup

- **FR-33. Latest only.** A new successful prebuild deletes every older prebuild of the repository.
- **FR-34. Offboarding.** Offboarding deletes the configuration and every prebuild it owns.

### Tenant limits

- **FR-35. Tenant limits.** An Owner can change the tenant's prebuild limits: the failures in a row that make a configuration Failed, the base images Tumpel keeps, and the secret sets one configuration can attach. Each limit has a built-in default, which applies until an Owner changes it.

### Host faults

- **FR-36. Status stays.** A host fault changes neither the status nor the failure run. Sessions on a Pending or Active repository keep starting.
- **FR-37. Build again.** Tumpel repeats that build by itself, whatever the two build settings say.
- **FR-38. Limited tries.** The wait grows with each fault. After a fixed number of tries, Tumpel stops and an Owner takes over.

## Non-functional requirements

- **NFR-1. Cheap merge checks.** Tumpel decides whether a merge needs a build without booting a box. A merge with unchanged key files costs no box time.
- **NFR-2. Named refusals.** Every refusal names its reason and carries a problem code, so a developer or an agent can act on it.

## Operational requirements

- **OR-1. Status lookup.** Looking up a repository by its URL returns its configuration and status, or an empty page. (BR-3)
- **OR-2. Failure detail.** A Failing configuration shows its reason and, when one exists, the failed key. (BR-2)
- **OR-3. Clean refusals.** A refused start leaves no session behind. (BR-2)
- **OR-4. Clean offboarding.** Offboarding stops any running build and deletes the failure records. (BR-8)
- **OR-5. Fault detail.** A build that a host fault ended shows when Tumpel tries again, or what to repair after the last try. (BR-10)

## Out of scope

Arm64 layers, until the release carries Arm64 base images.

## Design

A repository's configuration owns its prebuilds. A repository has one configuration, because its status is a fact about the repository. The branch only says where builds come from. That one status says whether the cache works, and every build, session start and refusal reads it.

```mermaid
stateDiagram-v2
  [*] --> Pending: onboard, first build starts
  Pending --> Pending: host fault
  Pending --> Active: build succeeds, Owner activates
  Pending --> Failing: build fails by itself, config breaks
  Active --> Active: build succeeds, host fault, Owner activates
  Active --> Failing: build fails by itself, config breaks, base image gone
  Failing --> Active: build succeeds
  Failing --> Failing: host fault, build fails by itself below the failure limit
  Failing --> Failed: run reaches the failure limit
  Failing --> Active: Owner activates
  Failed --> Active: Owner activates
  Inactive --> Active: Owner activates
  Active --> Inactive: Owner deactivates
  Pending --> Inactive: Owner deactivates
  Failing --> Inactive: Owner deactivates
  Failed --> Inactive: Owner deactivates
  Active --> [*]: offboard
  Pending --> [*]: offboard
  Inactive --> [*]: offboard
  Failing --> [*]: offboard
  Failed --> [*]: offboard
```

### Status

The status tells everyone what a session gets. (FR-24 to FR-28)

- Pending: the repository waits for its first prebuild. Sessions boot the base image.
- Active: Tumpel builds, and sessions boot the newest prebuild.
- Inactive: Tumpel neither builds nor boots a prebuild. It keeps the newest one.
- Failing: a build failed by itself, the config broke or was removed, the cache key went missing, or a boot found the base image gone. Tumpel stores the reason and any failed key.
- Failed: the run of failures reached the tenant's failure limit. Automatic builds stop.

### Onboarding

An Owner gets a working configuration in one pass through the wizard. The wizard fills in the default branch, reads the devcontainer config there and lists the key files. For a config without a cache key, it opens a pull request with a template on that branch. The Owner merges it on GitHub and comes back. A config that names an image blocks onboarding until someone fixes it. The Owner then picks the secret sets and both build settings. Success of the first build makes the configuration Active. (FR-1 to FR-6)

### Cache key

The key decides whether the prebuild's dependencies match a session's checkout. Tumpel computes it as a digest of the files that `customizations.tumpel.prebuild.cacheKey.files` matches at one commit, plus the base image digest. A build reads its key at the head of the build branch, on the current release's base image. A session compares only the input digest of its checkout. Its base image part matches by construction, because the session boots on the prebuild's base image. Tumpel hashes the named files of a merge without a box. (FR-11, FR-12, FR-16, NFR-1)

### Base images

A prebuild keeps working across releases. A session boots the prebuild on the base image it was built on, so a new release blocks nothing. Tumpel keeps the newest base images up to the tenant's limit and removes older ones. When a prebuild's image is gone, the boot fails and names the missing image. That failed boot signals that the prebuild is out of date, and the status moves to Failing. (BR-5, FR-23, FR-25)

### Session start

A developer gets the fastest start the prebuild allows. The agent starts without waiting for an install, whether or not the checkout matches the prebuild. With an unchanged lockfile, the dependencies are already installed. When a pull request changes the lockfile, the box keeps the prebuild's dependencies. The agent's first prompt then says that they differ from the checkout's. It tells the agent to run the setup commands in the devcontainer config before it builds or tests. Only the agent knows whether its work needs them, so it runs them in its own turn. Tumpel saves nothing from that install. Every prebuild comes from a build with the configuration's secret sets. A session's install holds a persona's secrets and runs on an unmerged checkout. An Active repository without a successful prebuild boots the base image. A session without a prebuild reports why. A refusal carries the failed key when one exists, and its fix names the no-prebuild flag. Both a plain start and a start from an issue accept the flag, and the flag works in every status. (BR-4, FR-15 to FR-22)

### Builds

Builds run only when they can produce something new. Tumpel ignores merges while a configuration is Inactive or Failed. A merge that finds the config missing, the cache key missing or the config refused sets Failing with that reason. It boots no box. With automatic builds off, a Failing configuration waits for an Owner. A new base image rebuilds every Active, Pending or Failing configuration that has the rebuild setting on. Setting Active builds the branch head. When that config cannot build, the activate sets Failing without booting a box. The stored failed key stops a broken config from rebuilding on every merge. The failure limit stops a flaky build from running forever. (FR-10 to FR-14, FR-26 to FR-28, FR-30)

### Host faults

Tumpel waits one minute before the first rebuild. The wait doubles with each further fault or refused try. After ten tries, about 17 hours of waiting, Tumpel stops. This is the written plan tenet 1 asks for. Appendix F lists the faults and the rules. (BR-10, FR-36 to FR-38, OR-5)

### Tenant limits

Every tenant runs under three prebuild limits. Their built-in defaults are ten failures in a row before Failed, three kept base images, and 100 secret sets per configuration. An Owner changes them in the tenant's prebuild settings. Builds, base image cleanup and configuration writes read the tenant's current values. (FR-27, FR-35)

### When it breaks

Someone merges a config that a build refuses, and the status turns Failing. The next developer reads this refusal:

> This repository's prebuild is failing: the devcontainer config names an image. Fix the config, or start with no prebuild.

The refusal never blocks the fix. They use the no-prebuild flag, which starts a session in every status, then fix the config and merge. With automatic builds on, the new key starts a build. Otherwise an Owner sets Active. A successful build returns the configuration to Active. (BR-4, FR-20, FR-21, FR-25)

### Refusals

| When                              | Problem code                  |
| --------------------------------- | ----------------------------- |
| Onboarding a repository twice     | `PrebuildConfigurationExists` |
| No config on the branch           | `DevcontainerMissing`         |
| No cache key                      | `CacheKeyMissing`             |
| A config a build refuses          | `PrebuildConfigInvalid`       |
| A branch that does not exist      | `BranchNotFound`              |
| Session start while Failing       | `PrebuildFailing`             |
| Session start while Failed        | `PrebuildFailed`              |
| Setting the status as a non-Owner | `OwnerRequired`               |

Each refusal returns status 409, except `OwnerRequired`, which keeps its existing status. (NFR-2)

## Costs

A Failing status refuses every session on the repository that lacks the no-prebuild flag. That includes sessions that triggers start. The cost is interrupted work until someone starts again with the flag. Tumpel always accepts the flag, so a broken prebuild never stops a new change or its own fix. In return, nobody misses a broken prebuild.

On a long-lived branch with a changed lockfile, an agent that needs the dependencies pays the full install in every fresh box until a build covers the branch's key. An agent that ignores the notice in its prompt builds and tests against the prebuild's dependencies, and CI catches the difference before the merge.

With base image rebuilds off, a repository boots an older base image until a merge or an activate builds. Once the tenant's kept base images are all newer, three releases by default, its sessions fail and the configuration turns Failing.

Every kept base image costs storage for an image that only older prebuilds use. The default keeps three.

After a host fault, sessions pay for installs a fresh prebuild saves. Only the failed build shows the fault.

## FAQ

### Can a broken prebuild stop me from fixing it?

No. Start the session with the no-prebuild flag. It always starts, on the bare base image, in every status, including Failing and Failed.

### Why refuse a session instead of booting without the prebuild?

Tenet 1 says a failure fails once, loudly, with a reason. A broken prebuild stops work until someone fixes it or opts out through the no-prebuild flag.

### What happens if my build loses its host?

Sessions start as before, because the repository has nothing to fix. Tumpel tries up to ten more times. Then the failed build says what to repair before an Owner sets Active.

### What happens when my pull request changes the lockfile?

The agent reads in its first prompt that the dependencies differ. It installs them when its work needs them, with the session's own secrets, and Tumpel saves nothing. After the merge, automatic builds produce a new prebuild that replaces the old one.

### Why does setting Active build when the key already matches?

Setting Active is an explicit request for a build. Tenet 4 allows a prebuild only on a cache miss, and that rule governs automatic builds only.

### What happens to prebuilds after Tumpel releases a new base image?

When base image rebuilds are on, the release starts a build. With it off, sessions keep booting the old base image. Once Tumpel drops that image, three releases later by default, those boots fail and turn the configuration Failing.

### Can a tenant change the failure limit or the number of kept base images?

Yes. An Owner sets the failure limit, the kept base images and the secret set limit for the tenant. The built-in defaults apply until then.

### How does this compare with GitHub Actions caching?

It takes the Actions key, a hash of named files such as `hashFiles('**/package-lock.json')`, and its hit and miss behaviour. An Actions miss saves a new entry. A session miss saves nothing.

### Is this like Codespaces prebuilds?

Codespaces keeps a configuration per repository and branch, which an admin can disable. This RFC takes the configuration and that on and off control. Its builds start from events only.

## Appendices

### Appendix A: Data model drafts

The drafts follow the TypeSpec conventions of tumpel/protocol. The id is a UUID v5 of the canonical repository URL, so a client finds a repository's configuration from the URL alone.

```typespec
@doc("A repository's prebuild configuration: the identity of its prebuilds.")
model PrebuildConfiguration {
  @key @visibility(Lifecycle.Read) prebuildConfigurationId: EntityId;

  @doc("The repository as https://github.com/<owner>/<name> in lower case.")
  @visibility(Lifecycle.Read, Lifecycle.Create)
  repository: RepositoryUrl;

  @doc("The branch the configuration builds from.")
  branch: ShortText;

  @doc("Secret sets attached to the configuration and supplied to its setup turns.")
  secretSetIds: PrebuildSecretSetIds;

  @doc("Enables automatic builds on eligible merges to the configured branch.")
  automaticBuilds: boolean;

  @doc("Builds a new prebuild when a release brings a new base image.")
  rebuildOnBaseImageChange: boolean;

  @visibility(Lifecycle.Read) status: PrebuildConfigurationStatus;

  @doc("The Owner who onboarded the repository.")
  @visibility(Lifecycle.Read) principalId: EntityId;

  @visibility(Lifecycle.Read) onboardedAt: offsetDateTime;
  @visibility(Lifecycle.Read) createdAt: int64;
  @visibility(Lifecycle.Read) updatedAt: int64;
}

@doc("Bounded by the tenant's maxSecretSets setting.")
model PrebuildSecretSetIds is EntityId[];

model PrebuildConfigurationCreate {
  repository: RepositoryUrl;

  @doc("Left out, the repository's default branch at onboarding.")
  branch?: ShortText;

  secretSetIds: PrebuildSecretSetIds;
  automaticBuilds: boolean;
  rebuildOnBaseImageChange: boolean;
}

model PrebuildConfigurationPatch {
  branch?: ShortText;
  secretSetIds?: PrebuildSecretSetIds;
  automaticBuilds?: boolean;
  rebuildOnBaseImageChange?: boolean;
}

model PrebuildConfigurationPath {
  @path prebuildConfigurationId: EntityId;
}

model PrebuildConfigurationListQuery is ListQuery<TimestampListOrder> {
  @doc("Keep only the configuration of this repository: an empty page or one item.")
  @query repository?: RepositoryUrl;
}

model PrebuildConfigurationPage is ListPage<PrebuildConfiguration>;

enum PrebuildConfigurationState {
  Pending: "Pending",
  Active: "Active",
  Inactive: "Inactive",
  Failing: "Failing",
  Failed: "Failed",
}

@doc("A repository's key: the input digest of the named files and the base image digest.")
model PrebuildKey {
  inputDigest: Sha256Digest;
  guestImageDigest: Sha256Digest;
}

model PrebuildConfigurationPending {
  state: PrebuildConfigurationState.Pending;

  @doc("The newest build: running, or ended by a host fault.")
  prebuildId: EntityId;
}

model PrebuildConfigurationActive {
  state: PrebuildConfigurationState.Active;

  @doc("The newest successful prebuild, when one exists.")
  prebuildId: EntityId | null;
}

model PrebuildConfigurationInactive {
  state: PrebuildConfigurationState.Inactive;

  @doc("The kept prebuild, when one exists.")
  prebuildId: EntityId | null;
}

enum PrebuildFailingReason {
  BuildFailed: "BuildFailed",
  ConfigInvalid: "ConfigInvalid",
  ConfigRemoved: "ConfigRemoved",
  CacheKeyMissing: "CacheKeyMissing",
  BaseImageGone: "BaseImageGone",
}

model PrebuildConfigurationFailing {
  state: PrebuildConfigurationState.Failing;
  reason: PrebuildFailingReason;
  detail: Detail;

  @doc("The key of the last build that failed by itself, when a key is available.")
  failedKey: PrebuildKey | null;

  @doc("Builds in a row that failed by themselves, below the tenant's failure limit.")
  @minValue(0) failedBuilds: int32;
}

model PrebuildConfigurationFailed {
  state: PrebuildConfigurationState.Failed;
  detail: Detail;
  failedKey: PrebuildKey;

  @doc("Builds in a row that failed by themselves: the tenant's failure limit when the run reached it.")
  failedBuilds: int32;
}

@discriminated(#{ envelope: "none", discriminatorPropertyName: "state" })
union PrebuildConfigurationStatus {
  Pending: PrebuildConfigurationPending,
  Active: PrebuildConfigurationActive,
  Inactive: PrebuildConfigurationInactive,
  Failing: PrebuildConfigurationFailing,
  Failed: PrebuildConfigurationFailed,
}

enum PrebuildConfigurationStatusChoice {
  Active: "Active",
  Inactive: "Inactive",
}

model PrebuildConfigurationStatusSet {
  status: PrebuildConfigurationStatusChoice;
}

@doc("A tenant's prebuild limits. Each one reads its built-in default until an Owner changes it.")
model PrebuildSettings {
  @doc("Builds in a row that fail by themselves before a configuration is Failed.")
  @minValue(1) failureLimit: int32 = 10;

  @doc("Newest base images Tumpel keeps for the tenant's prebuilds.")
  @minValue(1) keptBaseImages: int32 = 3;

  @doc("Secret sets one configuration can attach.")
  @minValue(0) maxSecretSets: int32 = 100;
}

model PrebuildSettingsPatch {
  @minValue(1) failureLimit?: int32;
  @minValue(1) keptBaseImages?: int32;
  @minValue(0) maxSecretSets?: int32;
}
```

The Prebuild draft shows changed fields only. Its build log, start time, config source and status stay as they are.

```typespec
model Prebuild {
  prebuildConfigurationId: EntityId;
  branch: ShortText;
  headSha: ShortText;
  key: PrebuildKey;
  startedBy: PrebuildStartedBy;
}

model PrebuildOnboarding {
  kind: "Onboarding";
  principalId: EntityId;
}

model PrebuildMerge {
  kind: "Merge";
  deliveryId: TriggerDeliveryId;
}

model PrebuildBaseImageRelease {
  kind: "BaseImageRelease";
  @minLength(1) releaseVersion: ShortText;
}

@discriminated(#{ envelope: "none", discriminatorPropertyName: "kind" })
union PrebuildStartedBy {
  Onboarding: PrebuildOnboarding,
  Person: PersonOrigin,
  Merge: PrebuildMerge,
  BaseImageRelease: PrebuildBaseImageRelease,
}
```

Both session start models accept the flag, and a session reads back how its box started.

```typespec
model SessionStart is Create<SessionBase> {
  @doc("Boot the bare base image and skip the prebuild in every status; false when left out.")
  noPrebuild?: boolean;
}

model SessionStartFromIssue {
  @doc("Boot the bare base image and skip the prebuild in every status; false when left out.")
  noPrebuild?: boolean;
}

@doc("The box booted the newest prebuild and the checkout's key matched, so the install was skipped.")
model SessionPrebuildHit {
  layer: "Hit";
  prebuildId: EntityId;
  layerDigest: Sha256Digest;
}

@doc("The box booted the newest prebuild and the checkout's key missed, so the installed dependencies differ from the checkout's. The agent installs the checkout's when its work needs them.")
model SessionPrebuildMiss {
  layer: "Miss";
  prebuildId: EntityId;
  layerDigest: Sha256Digest;
  inputDigest: Sha256Digest;
}

model SessionPrebuildLayerAbsent {
  layer: "None";
  reason: PrebuildLayerAbsence;
  detail: Detail;
}

@discriminated(#{ envelope: "none", discriminatorPropertyName: "layer" })
union SessionPrebuildLayer {
  Hit: SessionPrebuildHit,
  Miss: SessionPrebuildMiss,
  None: SessionPrebuildLayerAbsent,
}

enum PrebuildLayerAbsence {
  NotOnboarded: "NotOnboarded",
  Pending: "Pending",
  Inactive: "Inactive",
  NoPrebuildYet: "NoPrebuildYet",
  NoPrebuildRequested: "NoPrebuildRequested",
}
```

The operations:

```typespec
@route("/prebuild-configurations")
interface PrebuildConfigurations {
  @doc("Onboards a repository and starts its first build, for an Owner. Refused PrebuildConfigurationExists, DevcontainerMissing, CacheKeyMissing, PrebuildConfigInvalid, BranchNotFound, RepositoryTreeTruncated, RepositoryUnreadable, NotFound for a secret set, and OwnerRequired.")
  @post create(@body body: PrebuildConfigurationCreate): PrebuildConfiguration | ProblemResponse;

  @doc("Lists configurations, newest first. `repository` answers discovery with an empty page or one configuration.")
  @get list(...PrebuildConfigurationListQuery): PrebuildConfigurationPage | ProblemResponse;

  @route("/{prebuildConfigurationId}")
  @get get(...PrebuildConfigurationPath): PrebuildConfiguration | ProblemResponse;

  @doc("Changes the branch, the secret sets or either build setting, for an Owner.")
  @route("/{prebuildConfigurationId}")
  @patch(#{ implicitOptionality: false })
  update(...PrebuildConfigurationPath, @body body: PrebuildConfigurationPatch): PrebuildConfiguration | ProblemResponse;

  @doc("Sets Active, which resets the failure count and builds, or Inactive, which stops builds and use. For an Owner.")
  @route("/{prebuildConfigurationId}/status")
  @put setStatus(...PrebuildConfigurationPath, @body body: PrebuildConfigurationStatusSet): PrebuildConfiguration | ProblemResponse;

  @doc("Offboards the repository and deletes every prebuild artifact it owns, for an Owner.")
  @route("/{prebuildConfigurationId}")
  @delete delete(...PrebuildConfigurationPath): NoContentResponse | ProblemResponse;
}

@route("/prebuild-settings")
interface PrebuildSettingsOperations {
  @doc("Reads the tenant's prebuild limits.")
  @get get(): PrebuildSettings | ProblemResponse;

  @doc("Changes the tenant's prebuild limits, for an Owner.")
  @patch(#{ implicitOptionality: false })
  update(@body body: PrebuildSettingsPatch): PrebuildSettings | ProblemResponse;
}

enum ProblemCode {
  PrebuildConfigurationExists: "PrebuildConfigurationExists",
  BranchNotFound: "BranchNotFound",
  PrebuildFailing: "PrebuildFailing",
  PrebuildFailed: "PrebuildFailed",
}
```

### Appendix B: Sequence diagrams of the main flows

#### Onboarding

```mermaid
sequenceDiagram
  participant P as Owner
  participant D as Dashboard wizard
  participant W as Worker
  participant G as GitHub
  participant T as Tenant Durable Object
  participant H as Host
  P->>D: pick repository and branch
  D->>W: preview config on branch
  W->>G: read config and tree
  W-->>D: CacheKeyMissing
  D->>W: offer to add config on branch
  W->>G: open pull request on branch
  P->>G: merge pull request
  P->>D: pick secret sets and settings
  D->>W: create configuration
  W->>G: read config and tree
  W->>T: store configuration, start first build
  T->>H: setup turn with secret sets
  W-->>D: configuration (Pending)
  H-->>T: layer stored
  T->>T: set Active
```

Onboarding refuses before it stores anything when the config fails the check. A host fault keeps the configuration Pending while Tumpel builds again.

#### Session start

```mermaid
sequenceDiagram
  participant C as Client
  participant W as Worker
  participant T as Tenant Durable Object
  participant H as Host
  C->>W: start session
  W->>T: read configuration
  alt Failing or Failed, no flag
    T-->>W: status and reason
    W-->>C: 409 PrebuildFailing or PrebuildFailed
  else noPrebuild flag
    T->>H: boot bare base image
  else none, Pending, Inactive, or Active with no prebuild
    T->>H: boot base image
  else Active with a prebuild
    T->>H: boot newest prebuild on its base image
    alt base image gone
      H-->>T: boot fails
      T->>T: set Failing
    else checkout key matches
      H-->>T: install skipped
    else checkout key misses
      H-->>T: no install, first prompt says dependencies differ
    end
  end
```

A refused start stores no session.

#### A merge to the build branch

```mermaid
sequenceDiagram
  participant G as GitHub
  participant W as Worker
  participant T as Tenant Durable Object
  participant H as Host
  G->>W: merge to configured branch
  W->>T: read configuration
  alt Inactive or Failed
    W-->>G: nothing starts
  else
    W->>G: read config and named files
    W->>W: compute key
    alt same as newest or failed key
      W-->>G: nothing starts
    else config broken or key missing
      W->>T: set Failing with reason
    else new key
      W->>T: start build
      T->>H: setup turn with secret sets
      alt build succeeds
        H-->>T: layer stored
        T->>T: set Active, delete older layers
      else host fault
        H-->>T: failure
        T->>T: keep status, build again after a wait
      else build fails by itself, run below the failure limit
        H-->>T: failure
        T->>T: store failed key, set Failing
      else build fails by itself, run reaches the failure limit
        H-->>T: failure
        T->>T: store failed key, set Failed
      end
    end
  end
```

When the rebuild setting is on, a base image release starts the same build from "start build". To rebuild after a host fault, Tumpel enters this flow again at "read config and named files".

#### Manual control

```mermaid
sequenceDiagram
  participant P as Owner
  participant W as Worker
  participant T as Tenant Durable Object
  participant H as Host
  P->>W: set status Active
  W->>T: reset count, set Active, start build
  T->>H: setup turn with secret sets
  alt build succeeds
    H-->>T: layer stored
    T->>T: stay Active, delete older layers
  else host fault
    H-->>T: failure
    T->>T: stay Active, build again after a wait
  else build fails by itself
    H-->>T: failure
    T->>T: store failed key, set Failing
  end
  P->>W: set status Inactive
  W->>T: set Inactive
  T->>H: stop any running prebuild
```

#### Offboarding

```mermaid
sequenceDiagram
  participant P as Owner
  participant W as Worker
  participant T as Tenant Durable Object
  participant H as Host
  P->>W: offboard
  W->>T: delete configuration
  T->>H: stop any running prebuild
  T->>T: delete prebuilds, layers, failure records
  W-->>P: 204
```

### Appendix C: Changes to the merged contract (protocol#257)

The merged contract changes in these places. Tumpel drops every prebuild repository, prebuild and layer stored under the merged contract. It deletes a layer only once no session needs it: no turn that boots from the layer is in flight, and every session that booted from it has its own snapshot. Until then the layer stays, so those sessions keep their work.

1. `PrebuildRepository` becomes `PrebuildConfiguration`, and `/prebuild-repositories` becomes `/prebuild-configurations`. It adds `branch`, `status`, `automaticBuilds` and `rebuildOnBaseImageChange`. `primeOnPush` goes. The list query's `search` becomes an exact `repository` filter.
2. `create` refuses a branch with no config, no cache key or a config a build refuses, and starts the first build. `update` accepts `branch`.
3. `delete` deletes every prebuild, layer and failure record of the repository, instead of keeping prebuilds readable.
4. A new `setStatus` operation sets Active or Inactive for an Owner. `Prebuilds.start` goes, since setting Active is the manual build, and it builds even when the key matches.
5. The key drops the config file as a mandatory input. `PrebuildCacheKey`'s description, `Prebuild.inputDigest` and the preview's `keyFiles` cover only the files `cacheKey.files` matches. `Prebuild` carries the two-part `key`.
6. `PrebuildStartedBy` drops `SessionMiss`, renames `Push` to `Merge`, and adds `Onboarding` and `BaseImageRelease`. A tenant operation for a released base image returns, and starts builds for configurations with the rebuild setting on.
7. The preview and the template pull request take a branch, so onboarding checks and fixes the branch it builds from.
8. The prebuild contract uses the configuration's secret sets and names no persona. The `personaId` fields go.
9. `SessionStart` and `SessionStartFromIssue` gain `noPrebuild`.
10. `SessionPrebuildLayer` adds `Hit` and `Miss`. `PrebuildLayerAbsence` drops `NoCacheKey`, `ConfigInvalid` and `PrebuildRunning`, and adds `Pending`, `Inactive`, `NoPrebuildYet` and `NoPrebuildRequested`. `FullImageBoot` goes.
11. `SessionCacheInput` goes. The Worker no longer reads a key at the default branch for a session. The box compares its checkout's input digest with the newest prebuild's, and the session reads back the result.
12. A boot of a prebuild whose base image is gone fails the turn with a reason that names it, and moves the configuration to Failing with `BaseImageGone`.
13. `PrimePrebuildInput` runs only with automatic builds on. It uses the two-part key, skips a match with the newest prebuild's key or the stored failed key, and skips Inactive and Failed.
14. `ProblemCode` adds `PrebuildConfigurationExists` in place of `PrebuildRepositoryExists`, plus `BranchNotFound`, `PrebuildFailing` and `PrebuildFailed`. `PrebuildStartRefused` carries `Merge` or `BaseImageRelease` as `startedBy`.
15. The tenant API onboarding operations follow the rename. They add `setPrebuildConfigurationStatus`. `DeleteSecretSetResult` keeps `SecretSetOnboarded`, which lists configurations.
16. A new `PrebuildSettings` holds the tenant's failure limit, kept base images and secret set limit, with defaults of 10, 3 and 100. `PrebuildSecretSetIds` drops its `@maxItems(100)`, and the failure counts drop their fixed bounds.

### Appendix D: Alternatives and why they lost

| Alternative                                              | Why not                                                                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| A configuration per branch                               | It splits the status across branches and makes discovery harder.                              |
| A silent fallback to a bare box when the prebuild breaks | Tenet 1 asks for a loud failure. The two failed remit builds slowed sessions with no message. |
| Saving a session's install as a prebuild                 | That install holds a persona's secrets and runs on an unmerged checkout.                      |
| Retrying a failed key on every merge                     | A broken config then rebuilds on every merge.                                                 |
| Unlimited retries of a failing build                     | A flaky build then runs forever.                                                              |

### Appendix E: Terms used in this RFC

- Prebuild: a stored layer with a repository's dependencies installed, which sessions start from.
- Base image: the image every box boots. A Tumpel release can ship a new one.
- Box: the environment that runs a session's agent.
- Devcontainer config: the repository's devcontainer file. It lists the key files.
- Key files: the files the cache key covers, such as a lockfile.
- Cache key: a digest of the key files and the base image.
- Build branch: the branch every build reads.
- Setup turn: the turn in a build that runs the install.
- Secret set: a named group of secrets that the install can use.
- Owner: the tenant role that onboards repositories and sets their prebuild status.
- No-prebuild flag: a session start choice that skips the prebuild.
- Host fault: a build failure that the host, its storage or the network causes.
- Failed key: the cache key of the build that last failed by itself.
- Failure limit: the run of builds failing by themselves at which a configuration becomes Failed.

### Appendix F: Host faults and what follows

Tumpel sorts every failed build by its cause.

| What went wrong                                                         | Cause        |
| ----------------------------------------------------------------------- | ------------ |
| Tumpel evicts the box because its host runs short of memory             | Host fault   |
| The host returns without the box, or a person revokes the host          | Host fault   |
| No host takes the build, or the host cannot boot its box                | Host fault   |
| The box stalls before its first output, or its connection drops         | Host fault   |
| Storage or the network fails, also during the clone                     | Host fault   |
| The host cannot store the finished layer                                | Host fault   |
| The install fails, or runs out of its box's memory, disk or time        | Build itself |
| GitHub refuses the clone, or a credential is refused                    | Build itself |
| The build needs an image that is missing, or a tool its host cannot run | Build itself |
| The layer is too large, or the box cannot pack it                       | Build itself |
| A person cancels the build                                              | Build itself |

These rules hold for the tries that follow a host fault:

- Every try reads the newest commit on the build branch. A config that broke in the meantime sets Failing.
- A try counts even when it cannot start: no host can build it, a deploy holds back new sessions, or Tumpel cannot read the repository.
- A newer build request, from a merge, a base image or an Owner, ends the wait. Setting Inactive cancels the rebuild.
- An activate or a successful build starts the count again.
- After the last try, the status stays. Later merges and base images still start builds, with a new count.
- While a host is offline, its build stays open. The fault counts once the host returns without the box or a person revokes it.
