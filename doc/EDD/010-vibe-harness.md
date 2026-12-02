# EDD-010: Mistral Vibe harness

Status: proposed

This EDD adds Mistral Vibe, the `vibe` coding CLI, as a harness. A Mistral plan becomes a credential lane beside Anthropic, OpenAi and Google. It reuses the harness catalog, the Claude setup flow and the secret set rules of [ADR-002](../adr/002-multi-harness-provider-keys.md). Every fact about Vibe comes from mistral-vibe 3.2.0 (PyPI, released 2026-12-01; source at github.com/mistralai/mistral-vibe, commit 4f1f29b) and docs.mistral.ai/vibe/code/cli.

## Summary

The catalog gets one entry for the existing `MistralAgent` harness value, pinned to mistral-vibe 3.2.0. The entry accepts two credentials, both delivered as `MISTRAL_API_KEY`. The first is a key minted by Vibe's browser sign-in inside a setup box, which spends the person's Vibe plan. The second is an API key the person pastes. Vibe's sign-in creates a sign-in process on `console.mistral.ai`, prints its URL and polls it. It binds no localhost port and asks for no pasted code, so a setup completes once the person approves on a phone, as a Codex setup does. Turns run `vibe -p` on the existing `PromptOnStdin` guest protocol, on every supervisor. Only the setup box adds a guest branch.

## Findings

These findings drive the decisions. The appendix holds the source for each.

1. Browser sign-in returns an API key. Vibe POSTs a PKCE challenge to `https://console.mistral.ai/api/vibe/sign-in` and gets `process_id`, `sign_in_url`, `poll_url` and `expires_at`. It opens the URL and polls `poll_url` every 3 seconds until `completed`, `expired`, `denied` or `error`. It then exchanges the token for an `api_key`.
2. The sign-in binds no port. When no browser opens, the TUI logs the failure and keeps polling. After 4 seconds it shows "If your browser did not open, copy this URL".
3. Vibe stores the key in the OS keyring. When no keyring exists, it writes `MISTRAL_API_KEY=...` to `~/.vibe/.env`, mode 0600. At startup it reads the shell environment first, then `~/.vibe/.env`, then the keyring.
4. `vibe-acp`, the Agent Client Protocol server in the same package, offers the method `browser-auth-delegated`. Its `start` action returns `attemptId`, `expiresAt` and `signInUrl`. Its `complete` action polls until the person approves, then stores the key as in finding 3.
5. `vibe -p` runs one task and exits. `-p` with no text reads the prompt from standard input. `--output streaming` prints one JSON object per message. `--continue` resumes the last session. Exit codes: 0 finished, 1 could not start, 2 model or runtime failure, 3 stopped early.
6. A resumed session keeps its last model and ignores `--model`.
7. The built-in models are the aliases `mistral-large-4-0` (Mistral Large 4, the default) and `mistral-medium-3.5` (model `mistral-vibe-cli-latest`). Any other model needs a `[[models]]` entry in `config.toml`.
8. Vibe reads `~/.vibe/config.toml` and the user instructions at `~/.vibe/AGENTS.md`. `~/.vibe/.env` holds credentials only.
9. PyPI ships a `manylinux_2_28` wheel for x86_64 and for aarch64, each about 80 MB with the bundled Rust TUI.

## Decisions

1. Harness name. The catalog entry uses the existing `Harness` value `MistralAgent`. Every generated client already decodes it, and no session has run it. The dashboard and the CLI show it as "Mistral Vibe". A new value `Vibe` buys a matching name and costs a second unused enum value.

2. Install recipe. The protocol adds `UvToolInstallRecipe`: `kind: "UvTool"`, `package`, `packageVersion`, `python` and one `wheels` item per architecture with `url` and `sha256`. The entry pins `mistral-vibe`, 3.2.0, Python `3.14` and the two `manylinux_2_28` wheels. tumpel/deploy checks the wheel digest. It then runs `uv tool install --python 3.14 <wheel>` with `UV_TOOL_DIR`, `UV_TOOL_BIN_DIR` and `UV_PYTHON_INSTALL_DIR` under the layer root `/opt/harness/MistralAgent/3.2.0`, so the layer carries its own Python 3.14. The base image keeps Python 3.15. The binary is `vibe`, and `vibe-acp` sits beside it.

3. Persona files. `personaFilePaths` is `.vibe/config.toml` and `.vibe/AGENTS.md`. A persona never writes `.vibe/.env`.

4. Credentials. `credentialChoice` is `CatalogOrder`. A secret set holds one credential per provider, so the two lanes never meet in one set.

   | Order | Provider | Kind | Member | Variable | Model support | Cost basis |
   | ----- | -------- | ---- | ------ | -------- | ------------- | ---------- |
   | 1 | Mistral | SubscriptionToken | `MISTRAL_VIBE_KEY` | `MISTRAL_API_KEY` | Listed: `mistral-large-4-0`, `mistral-medium-3.5` | NotReported |
   | 2 | Mistral | ApiKey | `MISTRAL_API_KEY` | `MISTRAL_API_KEY` | ProviderChecked | NotReported |

   The guest sets `MISTRAL_API_KEY` in the turn environment, and Vibe prefers it over `.env` and the keyring. The sign-in key is a SubscriptionToken because it spends the plan's Vibe allowance. Its `expiresAt` is one year after the setup, as for Claude Code, until experiment E7 finds the real lifetime. Both lanes read NotReported, because Vibe calls its cost "indicative only" and `PromptOnStdin` reads no usage.

5. Turns. tumpel/deploy adds `MistralAgent` to `HARNESS_RUNS`: protocol `PromptOnStdin`, binary `vibe`, flags `-p --output streaming --auto-approve --trust`. Fixed variables: `VIBE_ENABLE_UPDATE_CHECKS=false`, `VIBE_TERMINAL_KEY=tumpel`, which keeps `--continue` on one session, and `PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring`. `PromptOnStdin` adds `--model` and, from the second turn, `--continue`. A turn ends Completed on exit 0 and HarnessExited otherwise. `goals` is false, because Vibe has no goals in `-p`. `compactTranscript` is false.

6. Setup flow. `ClaudeSetupHarness` gains `MistralAgent`, and `ClaudeSetupMember` gains `MISTRAL_VIBE_KEY`. The setup takes no code. It completes from AwaitingCode on Stored, as Codex does. The control plane replaces each `harness === "Codex"` test with a `takesCode` field on `SETUP_CREDENTIALS`. The dashboard does the same. The code deadline is the shorter of `claudeSetupCodeBudgetSeconds` and the sign-in process lifetime that E1 measures.

7. Guest. A `MistralAgent` image starts `vibe-acp` from beside the harness binary, with the image environment and `PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring`. It sends `initialize` with the client meta flag `browser-auth-delegated`. It then sends `authenticate` with action `start`, and sends `GuestClaudeSetupUrl` with `signInUrl` and no user code. It sends `complete` with the `attemptId` and waits. On success the guest reads `MISTRAL_API_KEY` from `~/.vibe/.env` and POSTs it as a `ClaudeSetupTokenWrite`. It then deletes the file and sends `GuestClaudeSetupStored`. A `denied` answer fails the setup CodeRejected. `expired` fails it SetupTimedOut. Any other error fails it ClaudeCodeExited with the message. When E2 fails, the fallback runs the `vibe` wizard on the pseudo-terminal with `BROWSER` set to a guest script that writes the URL to `/run/tumpel/sign-in-url`, and waits for `~/.vibe/.env` the way the Gemini branch waits for `oauth_creds.json`.

8. Old hosts. An older guest runs `claude setup-token` for a harness it does not know. The control plane places a `MistralAgent` setup only on a host whose `guestProtocol` range reaches the version that adds the branch. Otherwise the start fails NoHostOnline, and the detail names the supervisor update. Turns run on every host, because `PromptOnStdin` already exists.

## Per-task model routing

The goal is to send a task to the lane that fits it: front-end work to a Mistral builder on the plan's Vibe allowance, heavier tasks to Claude Code on Opus. Routing uses the persona and model that every session start already names. Tumpel adds no router.

1. Persona. An Owner creates a persona with `harness: MistralAgent` and a secret set whose Mistral credential is the setup's `MISTRAL_VIBE_KEY` (`tumpel_persona_create`). The persona fixes the harness and the secret set. Its `.vibe/AGENTS.md` carries the builder's instructions. Its `.vibe/config.toml` may set `active_model`.
2. Pick per session. A Foreman starts each crew session with `tumpel_session_start`, naming the persona and the model for that task. A front-end task names the Mistral persona and `mistral-medium-3.5`. Any other task names a Claude Code persona and `claude-opus-5-5`. Crew tags work the same on every harness.
3. Lane. A Mistral persona's secret set holds the sign-in key, so its turns spend the Vibe allowance (decision 4, confirmed by E7). A set holding a pasted `MISTRAL_API_KEY` spends API credit instead.
4. Models. `tumpel_harness_list` shows `mistral-large-4-0` and `mistral-medium-3.5` for the sign-in lane. A start naming another model fails ModelUnsupported before a box boots. Pick the model at session start, because a resumed Vibe session can keep its first model (E4).
5. Out of scope: picking a lane from the task text, falling back to another lane when the allowance runs out, budget tracking per lane, and a turn that switches harness mid-session.

## UX

The Vibe sign-in reuses the Claude setup surfaces as Codex uses them: `ClaudeSetupPanel`, `Status`, `Countdown`, `ProblemCard`, `ConnectSection` and the add-secret chooser. It adds no component. Every label reads "Mistral Vibe". `HARNESS_LABELS` in `catalog.ts` and `HARNESS_NAMES` in `fleet.ts` change from "Mistral agent" to "Mistral Vibe".

### Dashboard: start a sign-in

1. Entry. Secret sets, a set, Add a secret. The chooser gets a fifth card after "Codex subscription": title "Mistral Vibe subscription", detail "Sign in to Mistral to connect Mistral Vibe." The first-run persona step stays Claude Code only, as it is for Codex. "The setup wizard" in Changes per repository means this chooser.
2. Before the start. A `ConnectSection` labelled "Mistral Vibe subscription", badge "Not connected", reuses `CodexSignIn` with its three lines per harness:
   - "Sign in with your Mistral account."
   - "A short-lived box on one of your hosts runs the Mistral Vibe sign-in."
   - "Your key is stored here as MISTRAL_VIBE_KEY."
   - When the set holds `MISTRAL_API_KEY`, the existing line "Replaces MISTRAL_API_KEY." follows, because a set holds one Mistral credential.
   - Button "Sign in to Mistral Vibe".
3. The panel then follows the state table below. `LABELS.MistralAgent` is section "Sign in to Mistral Vibe", saved "Mistral Vibe key saved", restart "Start a new sign-in". The badge reads "Setting up" while the setup runs, "Connected" on Completed and "Failed" on Failed, as for Codex.
4. Completed shows the existing Done button, which returns to the secret set. The set lists `MISTRAL_VIBE_KEY` as "Subscription token" with its expiry. The expiry warning "Sessions on this set fail (CredentialExpired) until you replace the token." applies unchanged.

### On the phone

1. The link opens `console.mistral.ai`. A person signed out of Mistral signs in there with their Mistral account first.
2. The console then asks them to approve the sign-in for Mistral Vibe. Approving mints an API key for their account and their Vibe plan. Denying ends the sign-in.
3. After the approval the phone page has nothing left to do. The person returns to the dashboard tab. The page may say to go back to a terminal, because Vibe's own sign-in runs in one. E1 and E2 record the exact page text. When it names a terminal, the AwaitingCode line gains "Then come back to this page."
4. The key then appears among the API keys in the Mistral console. Revoking it there makes the next turn fail (see Errors).
5. The dashboard learns of the approval through its existing read. `nextSetupReadIn` reads the setup every second while it is Starting or AwaitingCode. The guest polls Mistral, stores the key and sends Stored, and the next read shows Completed. The person never presses a button.

### CLI

The CLI prints the setup as JSON and never waits, as it does for every setup today.

```text
$ tumpel claude-setup start <secretSetId> --harness MistralAgent
{ "claudeSetupId": "...", "harness": "MistralAgent", "status": { "state": "Starting", "urlDueAt": "..." } }
$ tumpel claude-setup get <claudeSetupId>
{ ..., "status": { "state": "AwaitingCode", "signInUrl": "https://console.mistral.ai/...", "codeDueAt": "..." } }
```

1. The person opens `signInUrl` and approves. AwaitingCode carries no `userCode`, and `submit-code` has nothing to send. A code sent anyway is refused with the existing refusal for a setup that takes no code.
2. Running `get` again shows Completed with `memberName` `MISTRAL_VIBE_KEY` and `expiresAt`, or Failed with `reason` and `detail`.
3. A refused start prints the problem as `title: detail. fix` and exits non-zero, as today.
4. Help text. `start`: "Start a box that runs a harness sign-in; read it with get until it shows the sign-in URL." `--harness`: "The harness to sign in to: ClaudeCode (the default), Codex, Gemini or MistralAgent. The secret set gets CLAUDE_CODE_OAUTH_TOKEN, CODEX_AUTH_JSON, GEMINI_OAUTH_CREDS_JSON or MISTRAL_VIBE_KEY."
5. MCP. `tumpel_claude_setup_start` gains: "With harness MistralAgent the box runs the pinned Mistral Vibe sign-in: give the person the signInUrl of AwaitingCode to open and approve, with no code to submit, and the box stores the key as the SubscriptionToken MISTRAL_VIBE_KEY." `tumpel_claude_setup_get` names the member as "the member the harness writes" in place of `CLAUDE_CODE_OAUTH_TOKEN`, and lists `ClaudeCodeExited`.

### Errors

`failureWording` picks the harness's wording table, as it does for Codex. The Vibe table:

| Reason | Title | Fix |
| ------ | ----- | --- |
| SetupUrlMissing | The setup box showed no sign-in link (SetupUrlMissing) | Check that the host is Online and can fetch the Mistral Vibe image, then start a new sign-in. |
| CodeRejected | Mistral denied the sign-in (CodeRejected) | Start a new sign-in and choose to approve on the Mistral page. The secret set is unchanged. |
| SetupTimedOut | The sign-in ran out of time (SetupTimedOut) | Start a new sign-in and approve within the time shown. The secret set is unchanged. |
| ClaudeCodeExited | Mistral Vibe stopped before you signed in (ClaudeCodeExited) | Start a new sign-in. If it stops again, report it with the detail above. |
| TokenNotStored | The key was not stored (TokenNotStored) | Start a new sign-in. The secret set is unchanged. |

Superseded and NoHostOnline keep the shared wording. RateLimited never occurs for Vibe.

1. Expired sign-in. Mistral's `expired` and the code deadline both end SetupTimedOut. The countdown reads "Finish signing in within m:ss." and, at zero, the existing "This step ran out of time. Check again to see the setup."
2. Denied. `denied` ends CodeRejected with the row above. The detail repeats Mistral's answer.
3. A guest too old. The start is refused NoHostOnline, before a box boots. A new placement reason adds the host's line to the existing detail, as `NoConnectors` does: "no host of your tenant can run the setup box: atlas runs a supervisor too old to sign in to Mistral Vibe". The fix reads "Let a host update its supervisor to the current release, then start the setup again." The dashboard shows the existing `ProblemBlock` with "Try again" and "Add a host". `START_AGAIN` becomes "start the setup again", which fits every harness.
4. E1 and E2 outcomes.
   - E2 holds: the screens above.
   - E2 fails and the wizard fallback runs: the same screens and copy. The person cannot tell the two apart.
   - E1 finds a localhost listener: `takesCode` is true and AwaitingCode shows the existing `CodeForm`. Its lead becomes "Sign in and approve. Your browser then fails to open a page on localhost. Copy that page's full address and paste it below." The field label becomes "Address of the page that failed". This follows the pasted address of ADR-006. The phone flow then needs a copy of the address bar, so the no-code copy above does not apply.
5. Key refused in a turn. The session shows the existing `TurnFailureBlock`. When E6 finds a distinct exit code, the turn fails CredentialRefused and the detail reads "Mistral refused the key MISTRAL_VIBE_KEY of secret set <name>. Sign in to Mistral Vibe again on that set." Otherwise the turn fails HarnessExited with Vibe's last stderr line as the detail. The fix stays "Fix what the detail names, then send the next prompt to start a new turn." A new sign-in replaces the member, and the next prompt runs on the new key.

### Personas and secret sets

1. Persona form. The Harness select lists "Mistral Vibe". The files hint reads "Paths come from the catalog for Mistral Vibe 3.2.0." and offers `.vibe/config.toml` and `.vibe/AGENTS.md`. Switching a persona to another harness clears them through the existing dialog.
2. Sign-in lane. The "Mistral Vibe subscription" card above. Its key is a Subscription token with an expiry.
3. Pasted lane. The "API key or token" card. "For" lists Mistral, and "Type" offers only "API key", so the form picks it and fills `MISTRAL_API_KEY` from the catalog. A Mistral Subscription token comes only from the sign-in, because the person has no expiry to enter for it.
4. Harnesses screen. Mistral Vibe 3.2.0 appears with its credentials "Mistral SubscriptionToken, Mistral ApiKey", and pins like any harness.
5. Model choice. The Model field stays free text. On the sign-in key, a model other than `mistral-large-4-0` or `mistral-medium-3.5` is refused ModelUnsupported before a box boots, and the start form shows the problem. Its detail names the two models. A pasted API key takes any model Mistral serves.

### State table

| Setup state | Badge | Element | Copy | Action |
| ----------- | ----- | ------- | ---- | ------ |
| Start pending | Setting up | `Status` Waiting | Starting a setup box. Placing a box on one of your hosts. | Cancel |
| Start refused | Not connected | `ProblemBlock` | The problem's title, detail and fix | Try again, Add a host on NoHostOnline |
| Starting | Setting up | `Status` Waiting and `Countdown` | The setup box is booting. It runs the Mistral Vibe sign-in from your pinned Mistral Vibe 3.2.0. The sign-in link shows here as soon as the box prints it. / The sign-in link shows within m:ss. | Cancel |
| AwaitingCode, no code | Setting up | Text, link, `Countdown` | Open this link on your phone and approve. This page updates by itself. / the URL / Finish signing in within m:ss. | Cancel |
| AwaitingCode, code (E1 listener) | Setting up | `CodeForm` | Sign in and approve. Your browser then fails to open a page on localhost. Copy that page's full address and paste it below. | Send code, Cancel |
| Minting | | | Never shown: a Vibe setup completes from AwaitingCode. | |
| Completed | Connected | `Status` Done | Mistral Vibe key saved. The secret set holds MISTRAL_VIBE_KEY. It expires 2027-12-02. | Done |
| Failed | Failed | `ProblemCard` | The Errors table row and the setup's detail | Start a new sign-in, Add a host on NoHostOnline |
| Countdown at zero | Setting up | Text and `CheckAgain` | This step ran out of time. Check again to see the setup. | Check again |

## Changes per repository

1. tumpel/protocol: `UvToolInstallRecipe` in the `InstallRecipe` union (`models.tsp`). `MistralAgent` and `MISTRAL_VIBE_KEY` in `claude-setup.tsp`, with the setup docs. The Vibe branch in the `GuestClaudeSetupStart` doc and a guest protocol bump (`supervisor.tsp`). The start operation doc (`operations.tsp`). Regenerated Rust and npm output.
2. tumpel/control-plane: the catalog entry and `MISTRAL_VIBE_MODELS` (`harness-catalog.ts`). The `SETUP_CREDENTIALS` entry, `takesCode` and the code deadline (`claude-setup.ts`). The Stored path (`tenant-claude-setups.ts`). Setup placement by guest protocol. The MCP tool text (`mcp.ts`). ADR-002 and `rules/architecture.md` list Mistral Vibe as supported. No migration: `claude_setups.harness` and `secret_credentials` are text columns.
3. tumpel/supervisor: the `MistralAgent` branch in `tumpel-guest/src/setup.rs`, an ACP frame reader beside `setup_output.rs`, and a redaction test for a Mistral key.
4. tumpel/deploy: the `UvTool` install in `harness-recipes.mjs` and `harness-layer.mjs`, the `HARNESS_RUNS` entry in `guest-image-settings.mjs`, and `doc/guest-image.md`.
5. tumpel/cli: `--harness` on `tumpel claude-setup start`, which today always sends ClaudeCode.
6. tumpel/dashboard: the harness label in `catalog.ts` and `fleet.ts`. The `LABELS` entry and a no-code AwaitingCode view in `screens/claude-setup.tsx`: "Open this link on your phone and approve. This page updates by itself." The setup wizard lists Mistral Vibe beside Claude Code.

## Secret handling

1. The minted key lives in the setup box's memory and in `~/.vibe/.env` on its throwaway overlay. The guest deletes the file after the POST, and the host discards the box.
2. The key never appears in a response, a log, the MCP output or a failure detail. The guest's `redacted` covers Mistral keys.
3. A turn gets the key only as `MISTRAL_API_KEY` in the harness environment. E8 checks that Vibe writes no copy of it to disk.
4. The fail keyring backend keeps Vibe from probing D-Bus and from storing the key where the guest cannot read it.

## Test plan

1. control-plane unit: `advance` for `MistralAgent` refuses a code, completes from AwaitingCode on Stored and caps the deadline. The catalog entry parses. The setup offer carries the harness.
2. control-plane scenarios: a session start on `MistralAgent` with each lane. ModelUnsupported for an unlisted model on the sign-in key. A setup refused on a host with an old guest. A Stored write that seals `MISTRAL_VIBE_KEY` as a SubscriptionToken.
3. supervisor: the ACP reader parses the recorded `vibe-acp` output that E2 captures. Redaction drops a key. The branch runs against a real `vibe-acp` only in the live test.
4. deploy: the recipe test builds the `UvTool` install entry for amd64 and arm64 and refuses a wheel with the wrong digest.
5. cli and dashboard: argument parsing for `--harness`, and a story for the no-code AwaitingCode view.
6. Live, after merge: a phone approval stores the key, and a two-turn session on `mistral-medium-3.5` keeps its context across turns.

## Open questions

Run each experiment in a Linux VM with no display, no `xdg-open` and no D-Bus, as a box has. Set up once:

```sh
export UV_TOOL_DIR=/tmp/vibe/tools UV_TOOL_BIN_DIR=/tmp/vibe/bin UV_PYTHON_INSTALL_DIR=/tmp/vibe/python
uv tool install --python 3.14 mistral-vibe==3.2.0
/tmp/vibe/bin/vibe --version && ls /tmp/vibe/bin
mkdir -p /tmp/h
BOX="env -i HOME=/tmp/h PATH=/tmp/vibe/bin:/usr/bin:/bin TERM=xterm-256color PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring"
```

1. E1, headless TUI sign-in and port binding. This settles the key unknown from source. The run confirms it.

   ```sh
   printf '#!/bin/sh\nprintf "%%s\\n" "$1" >> /tmp/url.txt\n' > /tmp/rec.sh && chmod +x /tmp/rec.sh
   $BOX BROWSER=/tmp/rec.sh script -q -c vibe /tmp/tui.log   # pick Launch browser
   ss -ltnp                                                  # in a second shell, while it waits
   cat /tmp/url.txt; cat /tmp/h/.vibe/.env
   ```

   A URL in `/tmp/url.txt`, no new listener and a key after the phone approval confirm decision 7's fallback. A listener on 127.0.0.1 means the sign-in needs the redirect pasted back, as ADR-006 does. The setup then takes a code, and `takesCode` is true. Record `expires_at` minus the start time. It sets the code deadline of decision 6.

2. E2, delegated sign-in over ACP. This decides between decision 7 and its fallback.

   ```sh
   mkfifo /tmp/in; $BOX vibe-acp < /tmp/in | tee /tmp/acp.out &
   exec 3>/tmp/in
   echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"_meta":{"browser-auth-delegated":true}}}}' >&3
   echo '{"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":"browser-auth-delegated","action":"start"}}' >&3
   A=$(jq -r 'select(.id==2).result._meta["browser-auth-delegated"].attemptId' /tmp/acp.out)
   echo "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"authenticate\",\"params\":{\"methodId\":\"browser-auth-delegated\",\"action\":\"complete\",\"attemptId\":\"$A\"}}" >&3
   ```

   When `initialize` lists `browser-auth-delegated`, `start` returns `signInUrl` and `complete` answers `completed` after the approval, decision 7 stands. When the flag or the arguments sit elsewhere, the guest frames follow the captured shape. When the method is missing, the guest uses the fallback.

3. E3, the minted key works headless. `printf 'Reply with ok' | $BOX MISTRAL_API_KEY=<key> vibe -p --output streaming --auto-approve --trust --model mistral-medium-3.5; echo $?`. Exit 0 confirms decision 5. Repeat with `--continue` and the prompt `What did I ask before?`. A reply that names the first prompt confirms the resume.

4. E4, model change on resume. Run the second turn of E3 with `--model mistral-large-4-0 --continue --output-dir /tmp/out`, then read the model in `/tmp/out/export.json`. If Vibe keeps `mistral-medium-3.5`, a turn that changes the model silently runs the old one. Tumpel then refuses a model change on a `MistralAgent` session with a plain reason.

5. E5, models outside the built-ins. Run E3 with `--model devstral-medium-latest`, once with the sign-in key and once with a console API key. If the sign-in key refuses it, the Listed support of decision 4 stands. If both accept it, the sign-in lane becomes ProviderChecked.

6. E6, a refused key. Revoke the key in the console and run E3. Record the exit code and stderr. A distinct exit code lets the guest end the turn CredentialRefused, as Gemini's status 41 does. Exit 2 keeps HarnessExited.

7. E7, key lifetime and spend. Read the key in the console after E1, and run `/whoami` in `vibe`. When the key shows an expiry, the Stored path writes that expiry. Confirm that usage lands on the Vibe allowance and not on the API allowance. If it lands on the API allowance, the sign-in key becomes an ApiKey, and the setup writes `MISTRAL_API_KEY`.

8. E8, no key on disk in a turn. After E3, `grep -rlF "<key>" /tmp/h/.vibe` with `.env` removed beforehand must find nothing. A hit means the guest deletes that file at the end of each turn.

9. E9, arm64 layer. Run the setup steps on an arm64 host with the aarch64 wheel. `uv tool install` takes no target platform, so an amd64 builder cannot build the arm64 layer. tumpel/deploy then builds it on an arm64 runner.

10. Usage and cost. `vibe -p --output-dir` writes token usage and cost to `export.json`. Reading it needs a Vibe guest protocol. This EDD leaves both lanes NotReported. A follow-up decides whether the turn metrics justify that protocol.

## Appendix: sources

- Install, keys and storage: docs.mistral.ai/vibe/code/cli (install and start), /vibe/code/cli/api-keys-profiles.
- Programmatic mode, exit codes and resume: /vibe/code/cli/work-with-cli.
- Config keys, `VIBE_HOME`, `VIBE_<KEY>` and `VIBE_TERMINAL_KEY`: /vibe/code/cli/configuration-reference.
- Sign-in protocol: `vibe/setup/auth/browser_sign_in.py`, `http_browser_sign_in_gateway.py`, `vibe/cli-rust/src/setup/auth/sign_in_flow.rs`.
- Opener and `BROWSER`: `vibe/cli-rust/src/external_url.rs`. URL help after 4 seconds: `vibe/cli-rust/src/setup/wizard/sign_in.rs`.
- Key storage: `vibe/setup/auth/api_key_persistence.py`.
- Delegated sign-in: `vibe/acp/auth.py`, `vibe/acp/agent.py`.
- Built-in models: `vibe/core/config/vibe_schema.py`. Mistral's model overview lists Codestral and Devstral 2 as deprecated, with retirement on 2026-12-31 and 2026-07-31.
- Wheels: pypi.org/project/mistral-vibe/3.2.0.
