# Public surface

Tenant operations have an MCP tool and a CLI command backed by the same REST handler, except for the CLI-only and MCP-only operations listed below. `npm run surface` writes this file; `npm run surface:check` checks client names and declared MCP REST routes against the contract and rejects stale output.

Naming: an operation `Group_op` is the tool `tumpel_<noun>_<verb>` and the command
`tumpel <noun> <verb>`, where the verb is `op` in kebab-case and the noun comes from the group:
Identity `(none)`, Devices `devices`, Members `member`, Invitations `invitation`, EnrolmentTokens `host`, Hosts `host`, HarnessCatalog `harness`, Releases `release`, Personas `persona`, Crews `crew`, SecretSets `secret-set`, GitHubConnections `github`, Sessions `session`, SessionStatuses `session`, SessionViews `session`, WakeTriggers `session`, SmartSubscriptions `session`, Turns `turn`, Transcripts `transcript`, Snapshots `snapshot`, Prebuilds `prebuild`, PrebuildTemplates `prebuild-template`, PrebuildConfigurations `prebuild-configuration`, PrebuildConfigurationSecretSets `prebuild-secret-set`, PrebuildSettingsOperations `prebuild-settings`, DeploymentLimitsOperations `deployment-limits`, Connections `connection`, GitHubActionsConnections `github-actions`, CircleCIConnections `circleci`, CircleCIProjects `circleci project`, NamespaceConnections `namespace`, TenantConfigs `config`, OAuthGrants `oauth-grant`, ClaudeSetups `claude-setup`, OpenRouterConnections `openrouter`, MistralConnections `mistral`, Connectors `connector`, Events `events`, StaticConnectors `connector`, OAuthConnectors `connector`, Subscriptions `subscription`, SubscriptionSettingsOperations `subscription-settings`, Triggers `trigger`, Arbiters `arbiter`, Rulings `ruling`.
`EnrolmentTokens_mint`, `_list` and `_revoke` take the verbs `mint-token`, `list-tokens` and `revoke-token`,
`Turns_getFailure` and `Prebuilds_getFailure` the verb `failure`, `PrebuildSettingsOperations_update` the verb `set`,
`StaticConnectors_create` and `OAuthConnectors_create`
the verbs `create-static` and `create-oauth`,
`Sessions_listCredentialHandovers` the verb `handovers` and `Sessions_listStopFailures` the verb
`stop-failures`. `Releases_current` needs no sign-in over REST and is listed because a signed-in
principal reads it too. The CLI's `transcript read` takes a turnId and reads that turn's lines of its
session; `session get` also prints the session's stop failures.

`Sessions_start` and `tumpel_session_start` accept an optional `spineItem`. It must be an HTTPS URI with no user info and at most 2,048 bytes. The harness receives it as `RECALL_SPINE_ITEM` on every turn in the session.

Persona reads list every bound set in `secretSetIds`. The legacy `secretSetId` gives the first set by name. A persona with several sets requires `secretSetIds` when changing the list. Tenant config accepts `secretSetNames` and accepts the legacy `secretSetName` for one-set personas.

`tumpel_secret_set_create` and `_update` take key names and `valueFrom.env` names only and write
nothing: the server cannot read your environment, so they return the config entry for
`tumpel config apply`, which writes the values.

`tumpel_secret_set_set_member` returns the `tumpel secret-set set-member` command that writes one member; see [Set one value at a time](config.md#set-one-value-at-a-time).

| Operation                                | MCP tool                                     | CLI command                                  |
| ---------------------------------------- | -------------------------------------------- | -------------------------------------------- |
| `Arbiters_create`                        | `tumpel_arbiter_create`                      | `(none)`                                     |
| `Arbiters_delete`                        | `tumpel_arbiter_delete`                      | `(none)`                                     |
| `Arbiters_get`                           | `tumpel_arbiter_get`                         | `(none)`                                     |
| `Arbiters_list`                          | `tumpel_arbiter_list`                        | `(none)`                                     |
| `Arbiters_rule`                          | `tumpel_arbiter_rule`                        | `(none)`                                     |
| `Arbiters_update`                        | `tumpel_arbiter_update`                      | `(none)`                                     |
| `ClaudeSetups_get`                       | `tumpel_claude_setup_get`                    | `tumpel claude-setup get`                    |
| `ClaudeSetups_list`                      | `tumpel_claude_setup_list`                   | `tumpel claude-setup list`                   |
| `ClaudeSetups_start`                     | `tumpel_claude_setup_start`                  | `tumpel claude-setup start`                  |
| `ClaudeSetups_submitCode`                | `(none)`                                     | `tumpel claude-setup submit-code`            |
| `Connections_list`                       | `tumpel_connection_list`                     | `tumpel connection list`                     |
| `Connectors_clearCredential`             | `tumpel_connector_clear_credential`          | `tumpel connector clear-credential`          |
| `Connectors_delete`                      | `tumpel_connector_delete`                    | `tumpel connector delete`                    |
| `Connectors_get`                         | `tumpel_connector_get`                       | `tumpel connector get`                       |
| `Connectors_list`                        | `tumpel_connector_list`                      | `tumpel connector list`                      |
| `Connectors_update`                      | `tumpel_connector_update`                    | `tumpel connector update`                    |
| `Crews_create`                           | `tumpel_crew_create`                         | `(none)`                                     |
| `Crews_delete`                           | `tumpel_crew_delete`                         | `(none)`                                     |
| `Crews_get`                              | `tumpel_crew_get`                            | `(none)`                                     |
| `Crews_list`                             | `tumpel_crew_list`                           | `(none)`                                     |
| `Crews_update`                           | `tumpel_crew_update`                         | `(none)`                                     |
| `DeploymentLimitsOperations_get`         | `tumpel_deployment_limits_get`               | `(none)`                                     |
| `DeploymentLimitsOperations_update`      | `tumpel_deployment_limits_set`               | `(none)`                                     |
| `Devices_list`                           | `tumpel_devices_list`                        | `tumpel devices list`                        |
| `Devices_revoke`                         | `tumpel_devices_revoke`                      | `tumpel devices revoke`                      |
| `EnrolmentTokens_list`                   | `tumpel_host_list_tokens`                    | `tumpel host list-tokens`                    |
| `EnrolmentTokens_mint`                   | `tumpel_host_mint_token`                     | `tumpel host mint-token`                     |
| `EnrolmentTokens_revoke`                 | `tumpel_host_revoke_token`                   | `tumpel host revoke-token`                   |
| `Events_list`                            | `tumpel_events_list`                         | `tumpel events wait`                         |
| `GitHubConnections_delete`               | `tumpel_github_delete`                       | `tumpel github delete`                       |
| `GitHubConnections_get`                  | `tumpel_github_get`                          | `tumpel github get`                          |
| `GitHubConnections_list`                 | `tumpel_github_list`                         | `tumpel github list`                         |
| `GitHubConnections_listIssues`           | `tumpel_github_list_issues`                  | `tumpel github list-issues`                  |
| `GitHubConnections_listRepositories`     | `tumpel_github_list_repositories`            | `tumpel github list-repositories`            |
| `GitHubConnections_start`                | `tumpel_github_start`                        | `tumpel github start`                        |
| `HarnessCatalog_list`                    | `tumpel_harness_list`                        | `tumpel harness list`                        |
| `Hosts_get`                              | `tumpel_host_get`                            | `tumpel host get`                            |
| `Hosts_list`                             | `tumpel_host_list`                           | `tumpel host list`                           |
| `Hosts_listUsage`                        | `tumpel_host_list_usage`                     | `tumpel host list-usage`                     |
| `Hosts_patch`                            | `tumpel_host_patch`                          | `(none)`                                     |
| `Hosts_patchLabels`                      | `tumpel_host_patch_labels`                   | `tumpel host patch-labels`                   |
| `Hosts_remove`                           | `tumpel_host_remove`                         | `(none)`                                     |
| `Hosts_revoke`                           | `tumpel_host_revoke`                         | `tumpel host revoke`                         |
| `Hosts_setLabels`                        | `tumpel_host_set_labels`                     | `tumpel host set-labels`                     |
| `Identity_listTenants`                   | `tumpel_tenants`                             | `tumpel tenants`                             |
| `Identity_whoami`                        | `tumpel_whoami`                              | `tumpel whoami`                              |
| `Invitations_create`                     | `tumpel_invitation_create`                   | `tumpel invitation create`                   |
| `Invitations_list`                       | `tumpel_invitation_list`                     | `tumpel invitation list`                     |
| `Invitations_revoke`                     | `tumpel_invitation_revoke`                   | `tumpel invitation revoke`                   |
| `Limits_get`                             | `tumpel_limits_get`                          | `tumpel limits get`                          |
| `Limits_set`                             | `tumpel_limits_set`                          | `tumpel limits set`                          |
| `Members_list`                           | `tumpel_member_list`                         | `tumpel member list`                         |
| `Members_remove`                         | `tumpel_member_remove`                       | `tumpel member remove`                       |
| `Metrics_catalog`                        | `tumpel_metrics_catalog`                     | `tumpel metrics catalog`                     |
| `Metrics_query`                          | `tumpel_metrics_query`                       | `tumpel metrics query`                       |
| `Metrics_turns`                          | `tumpel_metrics_turns`                       | `tumpel metrics turns`                       |
| `MistralConnections_getSignIn`           | `tumpel_mistral_get_sign_in`                 | `(none)`                                     |
| `MistralConnections_signIn`              | `tumpel_mistral_sign_in`                     | `(none)`                                     |
| `OAuthConnectors_authorize`              | `tumpel_connector_authorize`                 | `tumpel connector authorize`                 |
| `OAuthConnectors_create`                 | `tumpel_connector_create_oauth`              | `tumpel connector create-oauth`              |
| `OAuthGrants_list`                       | `tumpel_oauth_grant_list`                    | `tumpel oauth-grant list`                    |
| `OAuthGrants_revoke`                     | `tumpel_oauth_grant_revoke`                  | `tumpel oauth-grant revoke`                  |
| `OpenRouterConnections_authorize`        | `tumpel_openrouter_authorize`                | `tumpel openrouter authorize`                |
| `OpenRouterConnections_getAuthorization` | `tumpel_openrouter_get_authorization`        | `tumpel openrouter get-authorization`        |
| `Personas_create`                        | `tumpel_persona_create`                      | `tumpel persona create`                      |
| `Personas_delete`                        | `tumpel_persona_delete`                      | `tumpel persona delete`                      |
| `Personas_get`                           | `tumpel_persona_get`                         | `tumpel persona get`                         |
| `Personas_list`                          | `(none)`                                     | `tumpel persona list`                        |
| `Personas_listMetadata`                  | `tumpel_persona_list`                        | `(none)`                                     |
| `Personas_patch`                         | `tumpel_persona_patch`                       | `tumpel persona patch`                       |
| `Personas_patchFile`                     | `tumpel_persona_patch_file`                  | `tumpel persona patch-file`                  |
| `Personas_update`                        | `tumpel_persona_update`                      | `tumpel persona update`                      |
| `Personas_uploadFile`                    | `tumpel_persona_upload_file`                 | `tumpel persona upload-file`                 |
| `PrebuildConfigurations_create`          | `tumpel_prebuild_configuration_create`       | `(none)`                                     |
| `PrebuildConfigurations_delete`          | `tumpel_prebuild_configuration_delete`       | `(none)`                                     |
| `PrebuildConfigurations_get`             | `tumpel_prebuild_configuration_get`          | `(none)`                                     |
| `PrebuildConfigurations_list`            | `tumpel_prebuild_configuration_list`         | `(none)`                                     |
| `PrebuildConfigurations_setStatus`       | `tumpel_prebuild_configuration_set_status`   | `(none)`                                     |
| `PrebuildConfigurations_update`          | `tumpel_prebuild_configuration_update`       | `(none)`                                     |
| `PrebuildConfigurationSecretSets_attach` | `tumpel_prebuild_secret_set_attach`          | `(none)`                                     |
| `PrebuildConfigurationSecretSets_detach` | `tumpel_prebuild_secret_set_detach`          | `(none)`                                     |
| `Prebuilds_get`                          | `tumpel_prebuild_get`                        | `tumpel prebuild get`                        |
| `Prebuilds_getFailure`                   | `tumpel_prebuild_failure`                    | `tumpel prebuild failure`                    |
| `Prebuilds_list`                         | `tumpel_prebuild_list`                       | `tumpel prebuild list`                       |
| `Prebuilds_preview`                      | `tumpel_prebuild_preview`                    | `tumpel prebuild preview`                    |
| `PrebuildSettingsOperations_get`         | `tumpel_prebuild_settings_get`               | `(none)`                                     |
| `PrebuildSettingsOperations_update`      | `tumpel_prebuild_settings_set`               | `(none)`                                     |
| `PrebuildTemplates_get`                  | `tumpel_prebuild_template_get`               | `tumpel prebuild-template get`               |
| `PrebuildTemplates_getPullRequest`       | `tumpel_prebuild_template_get_pull_request`  | `tumpel prebuild-template get-pull-request`  |
| `PrebuildTemplates_list`                 | `tumpel_prebuild_template_list`              | `tumpel prebuild-template list`              |
| `PrebuildTemplates_openPullRequest`      | `tumpel_prebuild_template_open_pull_request` | `tumpel prebuild-template open-pull-request` |
| `Releases_current`                       | `tumpel_release_current`                     | `tumpel release current`                     |
| `Rulings_get`                            | `tumpel_ruling_get`                          | `(none)`                                     |
| `Rulings_list`                           | `tumpel_ruling_list`                         | `(none)`                                     |
| `Rulings_recordOutcome`                  | `tumpel_ruling_record_outcome`               | `(none)`                                     |
| `SecretSets_create`                      | `tumpel_secret_set_create`                   | `tumpel secret-set create`                   |
| `SecretSets_delete`                      | `tumpel_secret_set_delete`                   | `tumpel secret-set delete`                   |
| `SecretSets_get`                         | `tumpel_secret_set_get`                      | `tumpel secret-set get`                      |
| `SecretSets_list`                        | `tumpel_secret_set_list`                     | `tumpel secret-set list`                     |
| `SecretSets_patch`                       | `tumpel_secret_set_patch`                    | `tumpel secret-set patch`                    |
| `SecretSets_removeMember`                | `tumpel_secret_set_remove_member`            | `tumpel secret-set remove-member`            |
| `SecretSets_setMember`                   | `tumpel_secret_set_set_member`               | `tumpel secret-set set-member`               |
| `SecretSets_update`                      | `tumpel_secret_set_update`                   | `tumpel secret-set update`                   |
| `SessionLifecycle_get`                   | `tumpel_session_lifecycle_get`               | `(none)`                                     |
| `SessionLifecycle_set`                   | `tumpel_session_lifecycle_set`               | `(none)`                                     |
| `Sessions_archive`                       | `tumpel_session_archive`                     | `tumpel session archive`                     |
| `Sessions_bulkEdit`                      | `tumpel_session_bulk_edit`                   | `(none)`                                     |
| `Sessions_delete`                        | `tumpel_session_delete`                      | `tumpel session delete`                      |
| `Sessions_get`                           | `tumpel_session_get`                         | `tumpel session get`                         |
| `Sessions_list`                          | `tumpel_session_list`                        | `tumpel session list`                        |
| `Sessions_listCredentialHandovers`       | `tumpel_session_handovers`                   | `tumpel session handovers`                   |
| `Sessions_listStopFailures`              | `tumpel_session_stop_failures`               | `tumpel session stop-failures`               |
| `Sessions_patch`                         | `tumpel_session_patch`                       | `(none)`                                     |
| `Sessions_patchTags`                     | `tumpel_session_patch_tags`                  | `tumpel session patch-tags`                  |
| `Sessions_setTags`                       | `tumpel_session_set_tags`                    | `tumpel session set-tags`                    |
| `Sessions_start`                         | `tumpel_session_start`                       | `tumpel session start`                       |
| `Sessions_startFromIssue`                | `tumpel_session_start_from_issue`            | `tumpel session start-from-issue`            |
| `Sessions_stop`                          | `tumpel_session_stop`                        | `tumpel session stop`                        |
| `SessionStatuses_list`                   | `tumpel_session_statuses`                    | `(none)`                                     |
| `SessionViews_read`                      | `tumpel_session_view`                        | `(none)`                                     |
| `SmartSubscriptions_set`                 | `tumpel_session_set_smart_subscriptions`     | `(none)`                                     |
| `Snapshots_get`                          | `tumpel_snapshot_get`                        | `tumpel snapshot get`                        |
| `Snapshots_list`                         | `tumpel_snapshot_list`                       | `tumpel snapshot list`                       |
| `StaticConnectors_create`                | `tumpel_connector_create_static`             | `tumpel connector create-static`             |
| `StaticConnectors_setToken`              | `tumpel_connector_set_token`                 | `tumpel connector set-token`                 |
| `Subscriptions_complete`                 | `tumpel_subscription_complete`               | `tumpel subscription complete`               |
| `Subscriptions_create`                   | `tumpel_subscription_create`                 | `tumpel subscription create`                 |
| `Subscriptions_delete`                   | `tumpel_subscription_delete`                 | `tumpel subscription delete`                 |
| `Subscriptions_get`                      | `tumpel_subscription_get`                    | `tumpel subscription get`                    |
| `Subscriptions_list`                     | `tumpel_subscription_list`                   | `tumpel subscription list`                   |
| `Subscriptions_pause`                    | `tumpel_subscription_pause`                  | `tumpel subscription pause`                  |
| `Subscriptions_resume`                   | `tumpel_subscription_resume`                 | `tumpel subscription resume`                 |
| `SubscriptionSettingsOperations_get`     | `tumpel_subscription_settings_get`           | `(none)`                                     |
| `SubscriptionSettingsOperations_set`     | `tumpel_subscription_settings_set`           | `(none)`                                     |
| `TenantConfigs_apply`                    | `tumpel_config_apply`                        | `tumpel config apply`                        |
| `TenantConfigs_plan`                     | `tumpel_config_plan`                         | `tumpel config plan`                         |
| `Transcripts_read`                       | `tumpel_transcript_read`                     | `tumpel transcript read`                     |
| `Triggers_create`                        | `tumpel_trigger_create`                      | `tumpel trigger create`                      |
| `Triggers_delete`                        | `tumpel_trigger_delete`                      | `tumpel trigger delete`                      |
| `Triggers_get`                           | `tumpel_trigger_get`                         | `tumpel trigger get`                         |
| `Triggers_list`                          | `tumpel_trigger_list`                        | `tumpel trigger list`                        |
| `Triggers_pause`                         | `tumpel_trigger_pause`                       | `(none)`                                     |
| `Triggers_resume`                        | `tumpel_trigger_resume`                      | `(none)`                                     |
| `Triggers_test`                          | `tumpel_trigger_test`                        | `tumpel trigger test`                        |
| `Triggers_update`                        | `tumpel_trigger_update`                      | `tumpel trigger update`                      |
| `Turns_cancel`                           | `tumpel_turn_cancel`                         | `tumpel turn cancel`                         |
| `Turns_get`                              | `tumpel_turn_get`                            | `tumpel turn get`                            |
| `Turns_getFailure`                       | `tumpel_turn_failure`                        | `tumpel turn failure`                        |
| `Turns_list`                             | `tumpel_turn_list`                           | `tumpel turn list`                           |
| `Turns_listSteers`                       | `tumpel_turn_list_steers`                    | `tumpel turn list-steers`                    |
| `Turns_send`                             | `tumpel_turn_send`                           | `tumpel turn send`                           |
| `Turns_steer`                            | `tumpel_turn_steer`                          | `tumpel turn steer`                          |
| `WakeTriggers_set`                       | `tumpel_session_set_wake_triggers`           | `(none)`                                     |

CLI only: tenant operations with a CLI command and no MCP tool:

- `Personas_list`: the pinned CLI lists full personas through GET /v1/personas.
- `ClaudeSetups_submitCode`: takes the one-time Claude sign-in code, a secret value, which never passes through MCP; the dashboard and tumpel claude-setup submit-code --stdin take it.

MCP only: tenant operations with an MCP tool and no CLI command:

- `DeploymentLimitsOperations_get`: the pinned CLI has no tumpel deployment-limits get yet; it leaves this list when the CLI ships the command.
- `DeploymentLimitsOperations_update`: the pinned CLI has no tumpel deployment-limits set yet; it leaves this list when the CLI ships the command.
- `Crews_create`: the pinned CLI has no tumpel crew create yet; it leaves this list when the CLI ships the command.
- `Crews_list`: the pinned CLI has no tumpel crew list yet; it leaves this list when the CLI ships the command.
- `Crews_get`: the pinned CLI has no tumpel crew get yet; it leaves this list when the CLI ships the command.
- `Crews_update`: the pinned CLI has no tumpel crew update yet; it leaves this list when the CLI ships the command.
- `Crews_delete`: the pinned CLI has no tumpel crew delete yet; it leaves this list when the CLI ships the command.
- `Hosts_remove`: the pinned CLI has no tumpel host remove yet; it leaves this list when the CLI ships the command.
- `Hosts_patch`: the pinned CLI has no tumpel host patch yet; it leaves this list when the CLI ships the command.
- `Personas_listMetadata`: MCP lists persona and file metadata through GET /v2/personas; the pinned CLI keeps the full v1 list.
- `SessionStatuses_list`: the pinned CLI has no tumpel session statuses yet; it leaves this list when the CLI ships the command.
- `SessionViews_read`: the pinned CLI has no tumpel session view yet; it leaves this list when the CLI ships the command.
- `WakeTriggers_set`: the pinned CLI has no tumpel session set-wake-triggers yet; it leaves this list when the CLI ships the command.
- `SmartSubscriptions_set`: the pinned CLI has no tumpel session set-smart-subscriptions yet; it leaves this list when the CLI ships the command.
- `Triggers_pause`: the pinned CLI has no tumpel trigger pause yet; it leaves this list when the CLI ships the command.
- `Triggers_resume`: the pinned CLI has no tumpel trigger resume yet; it leaves this list when the CLI ships the command.
- `MistralConnections_signIn`: the pinned CLI has no tumpel mistral sign-in yet; it leaves this list when the CLI ships the command.
- `Arbiters_create`: the pinned CLI has no tumpel arbiter create yet; it leaves this list when the CLI ships the command.
- `Arbiters_list`: the pinned CLI has no tumpel arbiter list yet; it leaves this list when the CLI ships the command.
- `Arbiters_get`: the pinned CLI has no tumpel arbiter get yet; it leaves this list when the CLI ships the command.
- `Arbiters_update`: the pinned CLI has no tumpel arbiter update yet; it leaves this list when the CLI ships the command.
- `Arbiters_delete`: the pinned CLI has no tumpel arbiter delete yet; it leaves this list when the CLI ships the command.
- `Arbiters_rule`: the pinned CLI has no tumpel arbiter rule yet; it leaves this list when the CLI ships the command.
- `Rulings_list`: the pinned CLI has no tumpel ruling list yet; it leaves this list when the CLI ships the command.
- `Rulings_get`: the pinned CLI has no tumpel ruling get yet; it leaves this list when the CLI ships the command.
- `Rulings_recordOutcome`: the pinned CLI has no tumpel ruling record-outcome yet; it leaves this list when the CLI ships the command.
- `SessionLifecycle_get`: the pinned CLI has no tumpel session-lifecycle get yet; it leaves this list when the CLI ships the command.
- `SessionLifecycle_set`: the pinned CLI has no tumpel session-lifecycle set yet; it leaves this list when the CLI ships the command.
- `SubscriptionSettingsOperations_get`: the pinned CLI has no tumpel subscription-settings get yet; it leaves this list when the CLI ships the command.
- `SubscriptionSettingsOperations_set`: the pinned CLI has no tumpel subscription-settings set yet; it leaves this list when the CLI ships the command.
- `Sessions_patch`: the pinned CLI has no tumpel session patch yet; it leaves this list when the CLI ships the command.
- `Sessions_bulkEdit`: the pinned CLI has no tumpel session bulk-edit yet; it leaves this list when the CLI ships the command.
- `PrebuildConfigurations_create`: the pinned CLI has no tumpel prebuild-configuration create yet; it leaves this list when the CLI ships the command.
- `PrebuildConfigurations_list`: the pinned CLI has no tumpel prebuild-configuration list yet; it leaves this list when the CLI ships the command.
- `PrebuildConfigurations_get`: the pinned CLI has no tumpel prebuild-configuration get yet; it leaves this list when the CLI ships the command.
- `PrebuildConfigurations_update`: the pinned CLI has no tumpel prebuild-configuration update yet; it leaves this list when the CLI ships the command.
- `PrebuildConfigurations_setStatus`: the pinned CLI has no tumpel prebuild-configuration set-status yet; it leaves this list when the CLI ships the command.
- `PrebuildConfigurations_delete`: the pinned CLI has no tumpel prebuild-configuration delete yet; it leaves this list when the CLI ships the command.
- `PrebuildConfigurationSecretSets_attach`: the pinned CLI has no tumpel prebuild-secret-set attach yet; it leaves this list when the CLI ships the command.
- `PrebuildConfigurationSecretSets_detach`: the pinned CLI has no tumpel prebuild-secret-set detach yet; it leaves this list when the CLI ships the command.
- `PrebuildSettingsOperations_get`: the pinned CLI has no tumpel prebuild-settings get yet; it leaves this list when the CLI ships the command.
- `PrebuildSettingsOperations_update`: the pinned CLI has no tumpel prebuild-settings set yet; it leaves this list when the CLI ships the command.
- `MistralConnections_getSignIn`: the pinned CLI has no tumpel mistral get-sign-in yet; it leaves this list when the CLI ships the command.

Allowlist: operations that are not tenant operations, with no tool or command:

- `DeviceFlow_approve`: browser-only page behind the identity-aware proxy, signed in by its assertion.
- `DeviceFlow_deny`: browser-only page behind the identity-aware proxy, signed in by its assertion.
- `Invitations_accept`: browser-only page behind the identity-aware proxy, signed in by its assertion.
- `Tenants_signUp`: browser-only page behind the identity-aware proxy, signed in by its assertion.
- `WellKnown_jwks`: OAuth and OpenID discovery document a client reads before it signs in.
- `WellKnown_authorizationServer`: OAuth and OpenID discovery document a client reads before it signs in.
- `WellKnown_authorizationServerForMcp`: OAuth and OpenID discovery document a client reads before it signs in.
- `WellKnown_protectedResource`: OAuth and OpenID discovery document a client reads before it signs in.
- `WellKnown_protectedResourceForMcp`: OAuth and OpenID discovery document a client reads before it signs in.
- `WellKnown_openIdConfiguration`: OAuth and OpenID discovery document a client reads before it signs in.
- `OAuth_authorize`: OAuth wire a client signs in with before it holds a token.
- `OAuth_register`: OAuth wire a client signs in with before it holds a token.
- `OAuth_revoke`: OAuth wire a client signs in with before it holds a token.
- `OAuth_token`: OAuth wire a client signs in with before it holds a token.
- `DeviceFlow_start`: device-code wire the CLI signs in with before it holds a token.
- `DeviceFlow_token`: device-code wire the CLI signs in with before it holds a token.
- `health`: liveness probe of the control plane, no principal.
- `Hosts_enrol`: host channel: the supervisor trades its one-time enrolment token for the host's identity.
- `Releases_cli`: release download the installer and the supervisor fetch without sign-in.
- `Releases_supervisor`: release download the installer and the supervisor fetch without sign-in.
- `Releases_install`: install script a person pipes to sh before the CLI exists.
- `Releases_rollout`: stage-wide rollout the release workflow reads with the drainToken it wrote to the release bucket, never a principal.
- `ClaudeSetupBoxes_writeToken`: setup box wire, signed by the box's single-use token, never by a principal.
- `ConnectorTokens_fetch`: box wire of the guest forwarder, signed by the turn's connector token, never by a principal.
- `GitHubTokens_fetch`: box wire of the guest forwarder, signed by the turn's connector token, never by a principal.
- `ConnectorWebhookDeliveries_deliver`: webhook receiver of a connector, signed by the connector's HMAC secret, never by a principal.
- `WebhookEndpoints_create`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `WebhookEndpoints_delete`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `WebhookEndpoints_get`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `WebhookEndpoints_list`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `WebhookSigningKeys_get`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `PushKeys_get`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `PushSubscriptions_create`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `PushSubscriptions_delete`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `PushSubscriptions_list`: delivery channels, not tenant config; no MCP/CLI by ruling 2026-11-19.
- `Tools_create`: tool management of #236: served from task 4, CLI in task 7.
- `Tools_createVersion`: tool management of #236: served from task 4, CLI in task 7.
- `Tools_get`: tool management of #236: served from task 4, CLI in task 7.
- `Tools_list`: tool management of #236: served from task 4, CLI in task 7.
- `Tools_listVersions`: tool management of #236: served from task 4, CLI in task 7.
- `Tools_patch`: tool management of #236: served from task 4, CLI in task 7.
