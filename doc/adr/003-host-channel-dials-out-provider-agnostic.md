# 003. The host channel dials out and is defined before any backend

Status: accepted

The supervisor dials out from the host, with no inbound ports. It sends every message as a signed request of its own, and keeps one connection open on which its orders arrive ([RFC System Design](../RFC/RFC-System-Design.md)). The first implementation uses HTTPS requests to a stateless Worker, and a WebSocket held by a Durable Object per host. The channel is defined first as a provider-agnostic interface modelled in TypeSpec/schema: the protocol, message types, auth, reconnect and ordering semantics. Cloudflare then plugs in as one backend. The backend stays swappable, for example for AWS Lambda with API Gateway WebSockets. Every other platform-specific piece follows the same two stages.
