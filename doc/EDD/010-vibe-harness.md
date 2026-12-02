# EDD-010: Mistral Vibe harness

Status: proposed

This EDD adds Mistral Vibe, the `vibe` coding CLI, as a harness. A Mistral account becomes a credential lane beside Anthropic, OpenAi and Google. It reuses the harness catalog, the Claude setup flow and the secret set rules of [ADR-002](../adr/002-multi-harness-provider-keys.md). Every fact about Vibe comes from mistral-vibe 3.2.0 (PyPI, released 2026-12-01; source at github.com/mistralai/mistral-vibe, commit 4f1f29b) and docs.mistral.ai/vibe/code/cli.

## Summary

The catalog gets one entry for the existing `MistralAgent` harness value, pinned to mistral-vibe 3.2.0. The entry accepts one credential: a Mistral API key, delivered as `MISTRAL_API_KEY`. A person gets it into a secret set in one of two ways. A setup box runs Vibe's browser sign-in, which mints a key on the person's account after they approve on a phone. Or the person pastes a key from the Mistral console. Both write the member `MISTRAL_API_KEY`. The setup drives `vibe-acp`'s delegated sign-in, which returns the sign-in URL and reports completion. It binds no localhost port and takes no pasted code. Turns run `vibe -p` on the existing `PromptOnStdin` guest protocol. Setups and turns on this harness place only on hosts whose guest reports the guest protocol version that adds the Vibe setup branch and turn output scrubbing.

## Findings

These findings drive the decisions. The appendix holds the source for each.

1. Browser sign-in returns an API key. Vibe POSTs a PKCE challenge to `https://console.mistral.ai/api/vibe/sign-in` and gets `process_id`, `sign_in_url`, `poll_url` and `expires_at`. It polls `poll_url` every 3 seconds until `completed`, `expired`, `denied` or `error`, then exchanges the token for an `api_key`. The gateway names Mistral's API-key creation error (code 9004), so the result is a console API key.
2. Vibe stores the key in the OS keyring. When no keyring exists, it writes `MISTRAL_API_KEY=...` to `~/.vibe/.env`, mode 0600. At startup it reads the shell environment first, then `~/.vibe/.env`, then the keyring.
3. `vibe-acp`, the Agent Client Protocol server in the same package, offers `browser-auth-delegated` when the client sets that meta flag. Its `start` action returns `attemptId`, `expiresAt` and `signInUrl`. Its `complete` action polls until the person approves, stores the key as in finding 2 and answers with `status` and `persistResult`. A denied or expired sign-in answers with a JSON-RPC error whose message is "Browser sign-in was denied.", "Browser sign-in expired." or "Browser sign-in timed out.".
4. `vibe -p` runs one task and exits. `-p` with no text reads the prompt from standard input. `--output streaming` prints one JSON object per message. `--continue` resumes the latest session of the terminal key and folder. Exit codes: 0 finished, 1 could not start, 2 model or runtime failure, 3 stopped early.
5. A resumed session keeps its last model and ignores `--model`, per the docs.
6. The built-in models are the aliases `mistral-large-4-0` (Mistral Large 4, the default) and `mistral-medium-3.5` (model `mistral-vibe-cli-latest`). Any other model needs a `[[models]]` entry in `config.toml`.
7. Vibe reads `~/.vibe/config.toml` and the user instructions at `~/.vibe/AGENTS.md`. `~/.vibe/.env` holds credentials only. Sessions are saved under `~/.vibe/logs/session`.
8. A key made under Code, Vibe CLI in the console works on the Free, paid and pay-as-you-go plans, per the docs. The kind tumpel stores it under does not change what Mistral bills.
9. On Linux, `uv tool install` puts the tool's venv under `UV_TOOL_DIR`, symlinks the console scripts into `UV_TOOL_BIN_DIR` and writes each script with an absolute shebang to the venv's interpreter, which links to the managed Python under `UV_PYTHON_INSTALL_DIR`.

## Decisions

1. Harness name. The catalog entry uses the existing `Harness` value `MistralAgent`. Every generated client already decodes it, and no session has run it. The dashboard and the CLI show it as "Mistral Vibe". A new value `Vibe` buys a matching name and costs a second unused enum value.

2. Install recipe. The protocol adds `UvToolInstallRecipe`: `kind: "UvTool"`, `package`, `packageVersion`, `python` and one `wheels` item per architecture with `url` and `sha256`. The entry pins `mistral-vibe` 3.2.0, Python `3.14` and the `manylinux_2_28_x86_64` wheel only. The first release is amd64 only: the release workflow builds layers on `ubuntu-latest` with `BUILD_ARM64` false, and a layer build for arm64 stops on the missing wheel. An arm64 layer needs the aarch64 wheel and a native arm64 runner in the release workflow's layer job, as a follow-up.

   tumpel/deploy builds the layer at its final path. In a user and mount namespace (`unshare --user --map-root-user --mount`) it mounts a tmpfs on `/opt` and binds the staging tree at `/opt/harness/MistralAgent/3.2.0`. It checks the wheel digest and runs `uv tool install --python 3.14 <wheel>` with `UV_TOOL_DIR=<root>/tools`, `UV_TOOL_BIN_DIR=<root>/bin`, `UV_PYTHON_INSTALL_DIR=<root>/python`, `UV_PYTHON_PREFERENCE=only-managed`, `UV_LINK_MODE=copy`, `UV_COMPILE_BYTECODE=1` and a cache under the work directory. The venv, the `vibe` and `vibe-acp` symlinks, their shebangs and the managed Python 3.14 then name paths under the final mount. Bytecode is compiled at build time because the mount is read-only. After packing, the build deletes the staging tree, mounts the squashfs read-only at the same path with `squashfuse` in a fresh namespace, and runs `vibe --version` and a `vibe-acp` `initialize`. A failure stops the build.

3. Persona files. `personaFilePaths` is `.vibe/config.toml` and `.vibe/AGENTS.md`. A persona never writes `.vibe/.env`.

4. Credential. `credentialChoice` is `CatalogOrder`, with one credential:

   | Provider | Kind | Member | Variable | Model support | Cost basis |
   | -------- | ---- | ------ | -------- | ------------- | ---------- |
   | Mistral | ApiKey | `MISTRAL_API_KEY` | `MISTRAL_API_KEY` | Listed: `mistral-large-4-0`, `mistral-medium-3.5` | NotReported |

   The sign-in key is an API key (finding 1) with no expiry Vibe reports. Storing it as a SubscriptionToken would need an `expiresAt` that the shared credential check enforces, and a guessed date can disable a working key. The setup and the pasted lane write the same member, so the dashboard's pasted chooser offers only "API key" for Mistral, as `catalogKinds` derives it from this entry. E7 checks for a real key lifetime. A SubscriptionToken lane comes back only when E7 finds one Vibe or the console exposes. Both lanes read NotReported, because Vibe calls its cost "indicative only" and `PromptOnStdin` reads no usage.

5. Turns. tumpel/deploy adds `MistralAgent` to `HARNESS_RUNS`: protocol `PromptOnStdin`, binary `vibe`, flags `-p --output streaming --auto-approve --trust`. Fixed variables: `VIBE_ENABLE_UPDATE_CHECKS=false`, `VIBE_TERMINAL_KEY=tumpel` and `PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring`. `PromptOnStdin` adds `--model` and, from the second turn, `--continue`, in the working directory `/root/workspace`. A turn ends Completed on exit 0 and HarnessExited otherwise. `goals` is false, because Vibe has no goals in `-p`. `compactTranscript` is false.

6. Turn output scrubbing. The guest replaces every value of the turn's credential variables with `[credential]` in each stdout line before it forwards the line, and in the stderr tail and every failure detail before it sends them. Failure details keep their existing bounds. It matches values, so it covers every harness alike. It ships in the same guest protocol version as decision 9.

7. Setup flow. `ClaudeSetupHarness` gains `MistralAgent`, and `ClaudeSetupMember` gains `MISTRAL_API_KEY`. `SETUP_CREDENTIALS.MistralAgent` is the ApiKey `MISTRAL_API_KEY` for Mistral. Each entry gets two fields. `takesCode` is false for Codex and Mistral Vibe and decides whether a code is accepted and whether Stored completes from AwaitingCode. `noCodeRefusal` holds the refusal copy: Codex keeps "open its signInUrl and enter its userCode there", and Mistral Vibe gets "open its signInUrl and approve the sign-in there; the setup finishes by itself". The AwaitingCode timeout copy splits the same way. The code deadline is the shorter of `claudeSetupCodeBudgetSeconds` and `VIBE_SIGN_IN_SECONDS`, a constant set from the attempt lifetime E2 records, as Gemini's 300 seconds is. The URL frame carries no deadline.

   An ApiKey has no expiry, so the write and Completed contract changes. A Mistral Vibe `ClaudeSetupTokenWrite` must omit `expiresAt`, and one that carries it is refused and fails the setup TokenNotStored. The Stored path writes the member with no expiry and leaves `claude_setups.expires_at` NULL. `ClaudeSetupCompleted.expiresAt` becomes optional, absent when the member is an ApiKey. The dashboard and the CLI release that read a Completed without `expiresAt` ship before the control plane serves one.

8. Replacing a credential. The setup reuses the existing conflict rule. A start fails 409 OtherCredential, and the token write fails TokenNotStored, when the set holds a Mistral credential under another name. A set that holds a pasted `MISTRAL_API_KEY` holds the same member, so the write replaces it in the transaction that completes the setup, as `replaceCredentialMember` does today.

9. Guest. A `MistralAgent` image starts `vibe-acp` from beside the harness binary, with the image environment and `PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring`. It sends `initialize` with the client meta flag `browser-auth-delegated` and reads replies by request id until the matching one arrives. It sends `authenticate` with action `start` and sends `GuestClaudeSetupUrl` with `signInUrl` and no user code. It sends `complete` with the `attemptId` and waits. On `status` completed with `persistResult` completed, it reads `MISTRAL_API_KEY` from `~/.vibe/.env`, POSTs it as a `ClaudeSetupTokenWrite` without `expiresAt`, unlinks the file and sends `GuestClaudeSetupStored`. An unlink failure after a successful POST still sends Stored, because the secret set already holds the key. A POST error unlinks the file and sends `GuestClaudeSetupFailed` TokenNotStored.

   Failures map to the guest enum, with fixed text in place of Mistral's answer:

   | Vibe answer | Guest reason | Setup reason | Detail |
   | ----------- | ------------ | ------------ | ------ |
   | `start` fails or no `signInUrl` | UrlNotPrinted | SetupUrlMissing | Mistral Vibe did not start a sign-in. |
   | "Browser sign-in was denied." | CodeRejected | CodeRejected | The sign-in was denied on the Mistral page. |
   | "Browser sign-in expired." or "timed out." | MintTimedOut | SetupTimedOut | The sign-in expired before it was approved. |
   | Any other error, `persistResult` other than completed, or `vibe-acp` exits | ClaudeCodeExited | ClaudeCodeExited | Mistral Vibe ended the sign-in with an error. |

   In every case the host ends the box. `machine.stop` removes the box directory. The overlay drive lives in the setup's session directory, which today stays until `remove_leftovers` runs at the next supervisor start. The supervisor change removes that directory after `end_box` for every setup, so a key file that failed to unlink leaves the host with the box.

10. Host rollout. The supervisor fills `ChannelHello.guest_protocol` with `GuestProtocol::OLDEST` and `GuestProtocol::VERSION`, which the control plane already stores in `host_guest_protocols`. Setup placement and session placement read that range through `protocolsOf`, as `hostReads` does, beside `listHostRecords`. A `MistralAgent` setup or turn places only on a host whose reported `guestProtocolVersion` is at least the version that adds decisions 6 and 9. A host that reports nothing counts as too old. When no host qualifies, the start fails NoHostOnline, and the detail names each host whose supervisor is too old. A box runs the guest from its own host's guest drive (`/opt/tumpel/guest/tumpel-guest`), and the layered base carries no guest, so a box always speaks its host's guest protocol. The bump leaves `GuestProtocol::OLDEST` unchanged, so whole images built for an older guest keep booting.

## UX

The Vibe sign-in reuses the Claude setup surfaces as Codex uses them: `ClaudeSetupPanel`, `Status`, `Countdown`, `ProblemCard`, `ConnectSection` and the add-secret chooser. It adds no component. Every label reads "Mistral Vibe". `HARNESS_LABELS` in `catalog.ts` and `HARNESS_NAMES` in `fleet.ts` change from "Mistral agent" to "Mistral Vibe".

### Dashboard: start a sign-in

1. Entry. Secret sets, a set, Add a secret. The chooser gets a card after "Codex subscription": title "Mistral Vibe sign-in", detail "Sign in to Mistral to add a Mistral Vibe key." The first-run persona step stays Claude Code only, as it is for Codex.
2. Before the start. A `ConnectSection` labelled "Mistral Vibe sign-in", badge "Not connected", reuses `CodexSignIn` with its three lines per harness:
   - "Sign in with your Mistral account."
   - "A short-lived box on one of your hosts runs the Mistral Vibe sign-in."
   - "Your key is stored here as MISTRAL_API_KEY."
   - When the set holds `MISTRAL_API_KEY`: "Replaces the MISTRAL_API_KEY this set holds."
   - Button "Sign in to Mistral Vibe".
3. The panel then follows the state table below. `LABELS.MistralAgent` is section "Sign in to Mistral Vibe", saved "Mistral Vibe key saved", restart "Start a new sign-in".
4. Badge. A refused start shows "Not connected" and takes precedence over "Setting up", even though the flow stays active after the refusal. Otherwise the badge reads "Setting up" while the setup runs, "Connected" on Completed or when the set holds `MISTRAL_API_KEY`, and "Failed" on Failed.
5. The panel's dismiss button reads "Close", because it closes the panel only. The box stops by itself at its deadline.
6. Completed shows the existing Done button. The set lists `MISTRAL_API_KEY` as "API key", with no expiry.

### On the phone

1. The link opens `console.mistral.ai`. A person signed out of Mistral signs in there first.
2. The console asks them to approve the sign-in for Mistral Vibe. Approving mints an API key on their account. Denying ends the sign-in.
3. After the approval the person returns to the dashboard tab. E2 records the page text. When it names a terminal, the AwaitingCode line gains "Then come back to this page."
4. The key appears among the API keys in the Mistral console. Revoking it there makes the next turn fail (see Errors).
5. The dashboard learns of the approval through its existing read. `nextSetupReadIn` reads the setup every second while it is Starting or AwaitingCode.

### CLI

The CLI prints the setup as JSON and never waits, as it does for every setup today.

```text
$ tumpel claude-setup start <secretSetId> --harness MistralAgent
{ "claudeSetupId": "...", "harness": "MistralAgent", "status": { "state": "Starting", "urlDueAt": "..." } }
$ tumpel claude-setup get <claudeSetupId>
{ ..., "status": { "state": "AwaitingCode", "signInUrl": "https://console.mistral.ai/...", "codeDueAt": "..." } }
```

1. `--harness` takes the values of the generated `ClaudeSetupHarness` enum. Left out, the CLI sends no harness, and the API applies its ClaudeCode default, as today.
2. The person opens `signInUrl` and approves. A code sent anyway is refused with the Mistral Vibe `noCodeRefusal` of decision 7.
3. Running `get` again shows Completed with `memberName` `MISTRAL_API_KEY` and no `expiresAt`, or Failed with `reason` and `detail`.
4. Help text. `start`: "Start a box that runs a harness sign-in; read it with get until it shows the sign-in URL." `--harness`: "The harness to sign in to: ClaudeCode (the default), Codex, Gemini or MistralAgent."
5. MCP. `tumpel_claude_setup_start` gains: "With harness MistralAgent the box runs the pinned Mistral Vibe sign-in: give the person the signInUrl of AwaitingCode to open and approve, with no code to submit, and the box stores the key as the ApiKey MISTRAL_API_KEY."

### Errors

`failureWording` picks the harness's wording table, as it does for Codex. Titles carry no reason name. The response keeps the reason.

| Reason | Title | Fix |
| ------ | ----- | --- |
| SetupUrlMissing | The setup box showed no sign-in link | Check that the host is Online and can fetch the Mistral Vibe image, then start a new sign-in. |
| CodeRejected | The sign-in was denied | Start a new sign-in and approve it on the Mistral page. The secret set is unchanged. |
| SetupTimedOut | The sign-in ran out of time | Start a new sign-in and approve it within the time shown. The secret set is unchanged. |
| ClaudeCodeExited | Mistral Vibe stopped the sign-in | Start a new sign-in. If it stops again, report it with the detail above. |
| TokenNotStored | The key was not stored | Start a new sign-in. The secret set is unchanged. |

Superseded, NoHostOnline and RateLimited keep the shared wording, which also covers any reason this table lacks.

1. A host too old. The start is refused NoHostOnline before a box boots. The detail reads "no host of your tenant can run the setup box: atlas runs a supervisor too old for Mistral Vibe". The fix reads "Let a host update its supervisor to the current release, then start the setup again." A session start on a Mistral Vibe persona gets the same detail.
2. Key refused in a turn. The turn fails HarnessExited with the scrubbed stderr tail as the detail. The fix reads "Mistral refused MISTRAL_API_KEY of this secret set. Replace it: sign in to Mistral Vibe again on that set, or paste a new key." When E6 finds a signal only credential failures give, CredentialRefused replaces HarnessExited (E6 names the guest change).

### Personas and secret sets

1. Persona form. The Harness select lists "Mistral Vibe". The files hint offers `.vibe/config.toml` and `.vibe/AGENTS.md`.
2. Pasted lane. The "API key or token" card. "For" lists Mistral, and "Type" offers only "API key", which fills `MISTRAL_API_KEY` from the catalog.
3. Harnesses screen. Mistral Vibe 3.2.0 appears with the credential "Mistral ApiKey".
4. Model choice. A start naming a model other than `mistral-large-4-0` or `mistral-medium-3.5` is refused ModelUnsupported before a box boots.

### State table

| Setup state | Badge | Element | Copy | Action |
| ----------- | ----- | ------- | ---- | ------ |
| Start pending | Setting up | `Status` Waiting | Starting a setup box. Placing a box on one of your hosts. | Close |
| Start refused | Not connected | `ProblemBlock` | The problem's title, detail and fix | Try again, Add a host on NoHostOnline |
| Starting | Setting up | `Status` Waiting and `Countdown` | The setup box is booting. The sign-in link shows here as soon as the box prints it. / The sign-in link shows within m:ss. | Close |
| AwaitingCode | Setting up | Text, link, `Countdown` | Open this link on your phone and approve. This page updates by itself. / the URL / Finish signing in within m:ss. | Close |
| Minting | Setting up | `Status` Waiting | Not reached: a Mistral Vibe setup completes from AwaitingCode. The shared Minting copy stays. | Close |
| Completed | Connected | `Status` Done | Mistral Vibe key saved. The secret set holds MISTRAL_API_KEY. | Done |
| Failed | Failed | `ProblemCard` | The Errors table row and the setup's detail | Start a new sign-in, Add a host on NoHostOnline |
| Countdown at zero | Setting up | Text and `CheckAgain` | This step ran out of time. Check again to see the setup. | Check again |
| Read failed | Unchanged | `ProblemBlock` | The existing read error copy | Check again |
| Unrecognised state | Unchanged | `Status` Waiting | The existing message that this version does not recognise the value and likely needs an update | Close |

## Changes per repository

1. tumpel/protocol: `UvToolInstallRecipe` (`models.tsp`). `MistralAgent` and `MISTRAL_API_KEY` in `claude-setup.tsp`, optional `ClaudeSetupCompleted.expiresAt`, and the setup docs. The Vibe branch in the `GuestClaudeSetupStart` doc, turn output scrubbing in the guest docs and a guest protocol bump with `OLDEST` unchanged (`supervisor.tsp`). The start operation doc (`operations.tsp`).
2. tumpel/control-plane: the catalog entry (`harness-catalog.ts`). `SETUP_CREDENTIALS` with `takesCode`, `noCodeRefusal` and `VIBE_SIGN_IN_SECONDS` (`claude-setup.ts`). The ApiKey Stored path (`tenant-claude-setups.ts`). Guest protocol placement for setups and `MistralAgent` sessions. The MCP tool text (`mcp.ts`). ADR-002 and `rules/architecture.md` list Mistral Vibe. No migration.
3. tumpel/supervisor: `ChannelHello.guest_protocol` (`tumpel-channel`). The `MistralAgent` branch and an ACP reply reader in `tumpel-guest/src/setup.rs`. Turn output scrubbing in `tumpel-guest/src/harness.rs`. Removal of the setup's session directory after `end_box`.
4. tumpel/deploy: the `UvTool` install and the mounted-layer check in `harness-recipes.mjs` and `harness-layer.mjs`, the `HARNESS_RUNS` entry in `guest-image-settings.mjs`, and `doc/guest-image.md`.
5. tumpel/cli: `--harness` on `tumpel claude-setup start`, and a Completed without `expiresAt`.
6. tumpel/dashboard: the labels, the chooser card, the no-code AwaitingCode view, the badge precedence, "Close", and a Completed without `expiresAt`.

## Secret handling

1. In a setup box the key lives in `vibe-acp`'s memory, the guest's memory and `~/.vibe/.env` on the box's overlay until the guest unlinks it. Decision 9 covers POST errors, unlink failures and the session directory.
2. The key never appears in a response, a log, the MCP output or a failure detail. Setup details come from the fixed table of decision 9. Turn output and details pass the scrubbing of decision 6.
3. A turn gets the key only as `MISTRAL_API_KEY` in the harness environment. E8 checks that the overlay a snapshot carries holds no copy. A copy found there blocks the release until a fix removes it.
4. The fail keyring backend keeps Vibe from probing D-Bus and from storing the key where the guest cannot read it.

## Test plan

1. control-plane unit: `advance` for `MistralAgent` refuses a code with its own copy, completes from AwaitingCode on Stored and caps the deadline at `VIBE_SIGN_IN_SECONDS`. Codex keeps its device-code refusal.
2. control-plane scenarios: a setup that completes with no code and writes `MISTRAL_API_KEY` as an ApiKey with no expiry, replacing a pasted one. A write with `expiresAt` refused. A start refused 409 when the set holds another Mistral member. A session start on `MistralAgent` that selects `MISTRAL_API_KEY`, and ModelUnsupported for an unlisted model. A setup and a session refused NoHostOnline on a host that reports an old guest and on one that reports none.
3. supervisor: the ACP reader on the replies E2 records, with the key and URL redacted. The answer-to-reason mapping. Scrubbing of a dispatched value from stdout, the stderr tail and a detail. `ChannelHello` carries the range.
4. deploy: the mounted-layer check of decision 2 runs in every layer build. A wheel with the wrong digest stops the build.
5. cli and dashboard: `--harness` left out sends no harness. A Completed without `expiresAt` renders. The refused-start badge.
6. Live, after merge: a phone approval stores the key, and a two-turn session on `mistral-medium-3.5` keeps its context.

## Open questions

Run each experiment in a Linux VM with no display, no `xdg-open` and no D-Bus, as a box has. Keep keys and sign-in URLs in protected state, print only presence checks, and redact them from any capture kept. Set up once:

```sh
X=$(mktemp -d) && chmod 700 "$X"
export UV_TOOL_DIR=$X/vibe/tools UV_TOOL_BIN_DIR=$X/vibe/bin UV_PYTHON_INSTALL_DIR=$X/vibe/python
uv tool install --python 3.14 mistral-vibe==3.2.0
"$X/vibe/bin/vibe" --version
home() { rm -rf "$X/$1" && mkdir -m 700 "$X/$1"; }   # a fresh HOME per experiment
run() { h=$1; shift; env -i HOME="$X/$h" PATH="$X/vibe/bin:/usr/bin:/bin" TERM=xterm-256color \
  PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring VIBE_ENABLE_UPDATE_CHECKS=false VIBE_TERMINAL_KEY=tumpel "$@"; }
present() { test -s "$1" && echo "present: $(basename "$1")" || echo "missing: $(basename "$1")"; }
```

1. E2, delegated sign-in over ACP. This confirms decision 9's frames and sets `VIBE_SIGN_IN_SECONDS`.

   ```sh
   home e2; coproc ACP { run e2 vibe-acp 2>"$X/e2.err"; }
   send() { printf '%s\n' "$1" >&"${ACP[1]}"; }
   reply() { local line; while IFS= read -r -t "$2" line <&"${ACP[0]}"; do
       [ "$(jq -r '.id // empty' <<<"$line")" = "$1" ] && { printf '%s\n' "$line" > "$X/r$1.json"; return 0; }; done
     echo "no reply $1 within $2 s"; return 1; }
   send '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"_meta":{"browser-auth-delegated":true}}}}'
   reply 1 30 && jq '[.result.authMethods[].id]' "$X/r1.json"
   send '{"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":"browser-auth-delegated","action":"start"}}'
   reply 2 30 && date -u +%FT%TZ && jq -e '.result._meta["browser-auth-delegated"] | (.attemptId|length>0) and (.signInUrl|length>0) and .expiresAt' "$X/r2.json" \
     && jq -r '.result._meta["browser-auth-delegated"].expiresAt' "$X/r2.json"
   jq -r '.result._meta["browser-auth-delegated"].signInUrl' "$X/r2.json" | qrencode -t ansiutf8   # the approver scans it; nothing is kept
   A=$(jq -r '.result._meta["browser-auth-delegated"].attemptId' "$X/r2.json")
   send "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"authenticate\",\"params\":{\"methodId\":\"browser-auth-delegated\",\"action\":\"complete\",\"attemptId\":\"$A\"}}"
   reply 3 900 && jq '.result._meta["browser-auth-delegated"] | {status, persistResult}, .error.message' "$X/r3.json"
   grep -c '^MISTRAL_API_KEY=' "$X/e2/.vibe/.env"
   ```

   Run it three times: approve, deny, and let it expire. Approval must answer `status` and `persistResult` completed, and the count must be 1. Denial and expiry must answer the errors of finding 3. `expiresAt` minus the printed start time sets `VIBE_SIGN_IN_SECONDS`. When `initialize` lacks the method or the replies differ, the design returns to the architect. E1, the TUI wizard, runs only then, to evaluate it as the setup path.

2. E3, a turn with only the injected key. Copy the E2 key into protected state, then start from a fresh home with no `.env` and no auth-mechanism file.

   ```sh
   sed -n 's/^MISTRAL_API_KEY=//p' "$X/e2/.vibe/.env" > "$X/key" && chmod 600 "$X/key" && present "$X/key"
   home e3 && mkdir -p "$X/e3/workspace" && cd "$X/e3/workspace"
   printf 'Reply with the word ok.' | run e3 MISTRAL_API_KEY="$(cat "$X/key")" vibe -p --output streaming --auto-approve --trust --model mistral-medium-3.5 > "$X/e3.out" 2> "$X/e3.err"; echo "exit $?"
   jq -s 'map(select(.role == "assistant" and (.content | tostring | length > 0))) | length' "$X/e3.out"
   ```

   Exit 0 and at least one assistant message confirm decision 5. The key reaches `env` through `$(cat ...)`, so it stays out of shell history.

3. E4, model change on resume. In the E3 workspace, run a fresh first turn with `--model mistral-medium-3.5`, then `--continue --model mistral-large-4-0 --output-dir "$X/e4"`, with the same `VIBE_TERMINAL_KEY` and folder. Read the effective model and each message's model from `$X/e4/export.json`. If Vibe keeps `mistral-medium-3.5`, a turn send that changes the model of a `MistralAgent` session is refused beside the ModelUnsupported check, with a plain reason.

4. E5, models outside the built-ins. In a fresh home, write `.vibe/config.toml` with a `[[models]]` entry `name = "mistral-medium-latest"`, `provider = "mistral"`, `alias = "medium-latest"`. Run E3 with `--model medium-latest`, first with a key made in the console as the control, then with the E2 key. Record the exit code and whether the error came from Vibe (exit 1, before any request) or from Mistral (exit 2). When both keys reach the model, the credential becomes ProviderChecked. Otherwise Listed stays.

5. E6, a refused key. Make a disposable console key. Run E3 three times: with the key revoked, with `MISTRAL_API_KEY=invalid`, and with a valid key and an alias whose `name` Mistral does not serve. Record each exit code and the stderr tail, redacted. Only a signal that both credential runs give and the third does not justifies CredentialRefused. That needs a guest protocol that reads it, as `GeminiStreamJson` reads status 41, shipped behind the guest version gate of decision 10.

6. E7, key lifetime. After E2, open the key in the console's API keys and record any expiry, and run `/whoami` in `vibe` with that key. Confirm that the turns of E3 count against the Vibe allowance. An expiry that Vibe or the console exposes reopens the SubscriptionToken lane, with that expiry written by the Stored path.

7. E8, nothing a snapshot carries holds the key. Use a disposable key. In a box on the new layer, run one turn that succeeds and one that fails (E6's alias), each capturing stdout and stderr to files. Then search the whole overlay upper directory, including `~/.vibe/logs/session` and `~/.vibe/logs/vibe.log`, and both captures, printing counts only:

   ```sh
   grep -rlF -f "$X/key" /overlay/upper "$X"/e8.out "$X"/e8.err | wc -l
   ```

   A count of 0 passes. Any hit blocks the release until the guest or a Vibe setting keeps the key out.

## Follow-ups

1. Usage and cost. `vibe -p --output-dir` writes token usage and cost to `export.json`. Reading it needs a Vibe guest protocol, so both lanes stay NotReported.
2. arm64 layers, per decision 2.

## Appendix: sources

- Install, keys and storage: docs.mistral.ai/vibe/code/cli (install and start), /vibe/code/cli/api-keys-profiles.
- Programmatic mode, exit codes and resume: /vibe/code/cli/work-with-cli.
- Config keys, `VIBE_HOME`, `VIBE_<KEY>`, `VIBE_TERMINAL_KEY` and session logging: /vibe/code/cli/configuration-reference.
- Sign-in protocol: `vibe/setup/auth/browser_sign_in.py`, `http_browser_sign_in_gateway.py` (`API_KEYS_CREATE_UNAUTHORIZED_ERROR_CODE`).
- Key storage: `vibe/setup/auth/api_key_persistence.py`.
- Delegated sign-in and its errors: `vibe/acp/auth.py`, `vibe/acp/agent.py`.
- Built-in models: `vibe/core/config/vibe_schema.py`.
- Wheels: pypi.org/project/mistral-vibe/3.2.0.
- Tumpel: `tumpel-channel/src/lib.rs` (`guest_protocol: None`), `hosts.ts` (`listHostRecords`, `protocolsOf`), `tumpel-supervisor/src/lifecycle.rs` (`mismatch`, `end_box`), `firecracker.rs` (`stop`, `remove_leftovers`), tumpel/supervisor `npm-scripts/guest-drive.mjs`, tumpel/deploy `npm-scripts/harness-layer.mjs` and `.github/workflows/release.yml`.
