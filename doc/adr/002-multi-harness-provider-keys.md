# 002. Provider keys follow personas, secret sets and dispatch credentials

Status: accepted

Tumpel is multi-harness and not tied to a single model vendor. The supported harnesses are Claude Code, Codex, OpenCode, Pi.dev and Gemini CLI. The spec for Mistral Vibe lives in [control-plane#213](https://github.com/tumpel/control-plane/issues/213). Provider credentials follow personas, secret sets and per-session dispatch credentials. A persona names which secret sets a session may use, and a secret set holds the provider keys for one or more harnesses. At dispatch time each session receives its own short-lived credentials, so no standing provider key lives on a host. The model is generalised across harnesses, so adding one means mapping its provider keys onto existing secret sets rather than adding a new credential path.
