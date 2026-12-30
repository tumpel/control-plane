# 003. The host channel dials out and is defined before any backend

Status: accepted

The supervisor dials out from the host, with no inbound ports. It sends every message as its own signed request, and it keeps one connection open on which its orders arrive ([RFC Supervisor API](../RFC/RFC-Supervisor-API.md)). On Cloudflare, a stateless Worker takes the requests over HTTPS, and one Durable Object per host holds the connection, a WebSocket. The channel is defined first as a provider-agnostic interface modelled in TypeSpec/schema: the protocol, message types, auth, reconnect and ordering semantics. Cloudflare then plugs in as one backend. The backend stays swappable, for example for AWS Lambda with API Gateway WebSockets. Every other platform-specific piece follows the same two stages.
