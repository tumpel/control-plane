# 011. Harness error handling

Every turn failure belongs to a class. Every class reaches the foreman as a distinct failure with a direction that says what to do, and each class comes with an escalation path for when its direction does not resolve the failure.

Transient provider errors (unavailable, overloaded, 5xx, network) retry the turn automatically: a few retries with exponential backoff and jitter, staggered across the crew. When the retries are exhausted and a crew keeps failing this way, CrewFailing reaches the foreman: the provider is down or the model is unstable, so switch the crew member to another model or provider. CrewFailing never pauses the subscription. This class has no reason of its own in `TurnFailureReason` yet; today it surfaces only as `HarnessReportedError`.

A quota with a known wait (quota exceeded, resets in 4h) fails the turn at once as `PlanLimitReached`, and the `TurnFailed` frame carries the reset time in `resetsAt`. Direction: reschedule the turn after the reset, or move it to another model now.

A turn the model refuses to execute has no reason in `TurnFailureReason` yet; it also surfaces only as `HarnessReportedError` today. Direction: hand it to a different model, or adjust the persona's baseline rules.

Runtime instability (out of memory, timeout and similar) maps onto `HarnessOutOfMemory`, `HostOutOfMemory` and `TurnTimedOut`. Direction: resize the agent's runtime, or monitor the host for health.
