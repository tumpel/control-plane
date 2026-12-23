import { LimitedCallSchema } from "@tumpel/schemas";
import { boundedTo } from "./bounded-detail.ts";

const PATHS = [
  "/v1/hosts/enrol",
  "/v1/hosts/usage",
  "/v1/invitations/accept",
  "/v1/personas/file-uploads",
  "/v1/prebuilds/preview",
  "/v1/sessions/bulk-edit",
  "/v1/sessions/from-issue",
  "/v1/triggers/test",
  "/openrouter/callback/{state}",
  "/v1/arbiters/{arbiterId}",
  "/v1/claude-setups/{claudeSetupId}",
  "/v1/connector-webhooks/{tenantId}/{connectorId}",
  "/v1/connectors/{connectorId}",
  "/v1/crews/{crewId}",
  "/v1/devices/{deviceId}",
  "/v1/enrolment-tokens/{enrolmentTokenId}",
  "/v1/github-connection/installations/{installationId}",
  "/v1/github-connection/repositories/{owner}/{name}",
  "/v1/hosts/{hostId}",
  "/v1/invitations/{invitationId}",
  "/v1/members/{principalId}",
  "/v1/metrics/{metric}",
  "/v1/mistral-connection/sign-ins/{mistralSignInId}",
  "/v1/oauth-connectors/{connectorId}",
  "/v1/oauth-grants/{grantId}",
  "/v1/openrouter-connection/authorizations/{openRouterAuthorizationId}",
  "/v1/personas/{personaId}",
  "/v1/prebuild-configurations/{prebuildConfigurationId}/secret-sets/{secretSetId}",
  "/v1/prebuild-configurations/{prebuildConfigurationId}",
  "/v1/prebuild-templates/{prebuildTemplateId}/versions/{prebuildTemplateVersion}",
  "/v1/prebuilds/{prebuildId}",
  "/v1/push-subscriptions/{pushSubscriptionId}",
  "/v1/releases/cli/{architecture}",
  "/v1/releases/supervisor/{architecture}",
  "/v1/rulings/{rulingId}",
  "/v1/secret-sets/{secretSetId}/members/{name}",
  "/v1/secret-sets/{secretSetId}",
  "/v1/sessions/{sessionId}/wake-triggers/{wakeName}",
  "/v1/sessions/{sessionId}",
  "/v1/snapshots/{snapshotId}",
  "/v1/static-connectors/{connectorId}",
  "/v1/subscriptions/{subscriptionId}",
  "/v1/tools/{toolId}",
  "/v1/triggers/{triggerId}",
  "/v1/turns/{turnId}/connectors/{connectorId}",
  "/v1/turns/{turnId}/github-tokens/{owner}",
  "/v1/turns/{turnId}",
  "/v1/webhook-endpoints/{webhookEndpointId}",
].map((path) => ({ path, pattern: new RegExp(`^${path.replace(/\{\w+\}/g, "[^/]+")}(?=/|$)`) }));

export const callOf = (method: string, pathname: string): string => {
  const known = PATHS.find(({ pattern }) => pattern.test(pathname));
  const path = known === undefined ? pathname : pathname.replace(known.pattern, known.path);
  return boundedTo(LimitedCallSchema.shape.call.maxLength, `${method} ${path}`);
};
