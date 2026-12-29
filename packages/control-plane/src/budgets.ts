export type Budget = { limit(options: { key: string }): Promise<{ success: boolean }> };

export const BUDGET_SECONDS = 60;

export const BUDGET_FIX =
  "Wait a minute, then send the same request again. When this comes back, look for a loop in what sends the requests";

export const CLIENT_NAMES = {
  SignIn: "Sign-in",
  Device: "Device",
  Session: "Session",
  Turn: "Turn",
  Webhook: "Webhook source",
  Host: "Host",
  Address: "Address",
};

const PLACES = {
  ControlPlaneApi: "at the control plane API",
  McpServer: "at the MCP server",
  Webhooks: "at the webhook URLs",
  SupervisorApi: "at the supervisor API",
  NoClient: "for requests without a valid sign-in",
};

export type BudgetClient = {
  endpoint: keyof typeof PLACES;
  tenantId?: string;
  clientKind: keyof typeof CLIENT_NAMES;
  clientId: string;
};

export type Refused = Omit<BudgetClient, "endpoint"> & { endpoint: BudgetClient["endpoint"] | "Tenant" };

export const addressOf = (request: Request): BudgetClient => ({
  endpoint: "NoClient",
  clientKind: "Address",
  clientId: String(request.headers.get("cf-connecting-ip")),
});

export const hasRoom = async (
  budget: Budget,
  { tenantId, clientKind, clientId }: Omit<BudgetClient, "endpoint">,
): Promise<boolean> => (await budget.limit({ key: `${tenantId} ${clientKind} ${clientId}` })).success;

export const passedBudget = ({ endpoint, tenantId, clientKind, clientId }: Refused): string => {
  const passed =
    endpoint === "Tenant"
      ? `Tenant ${tenantId} passed the limit of requests a minute that all its people and agents share`
      : `${CLIENT_NAMES[clientKind]} ${clientId} passed its budget of requests a minute ${PLACES[endpoint]}`;
  return `${passed}. Nothing of this request was written`;
};

export const logRefused = ({ endpoint, tenantId, clientKind, clientId }: Refused): void =>
  console.log(JSON.stringify({ message: "RequestRefused", endpoint, tenantId, clientKind, clientId }));
