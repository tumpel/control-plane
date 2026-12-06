import type { Fetch } from "../src/github.ts";

export const served =
  (documents: Record<string, { status: number; body: unknown }>): Fetch =>
  async (url) => {
    const document = documents[url];
    if (document === undefined) return new Response("not found", { status: 404 });
    return Response.json(document.body, { status: document.status });
  };

export const RESOURCE = {
  status: 200,
  body: { resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] },
};

export const SERVER = {
  issuer: "https://auth.example.com",
  authorization_endpoint: "https://auth.example.com/authorize",
  token_endpoint: "https://auth.example.com/token",
  registration_endpoint: "https://auth.example.com/register",
  code_challenge_methods_supported: ["S256"],
  scopes_supported: ["read", "offline_access"],
};
