# 011. Harness error handling

Every turn failure belongs to a class. Every class reaches the foreman as a distinct failure with a direction that says what to do.

| Error | Description | Retryable (yes/no) | Remediation options |
| --- | --- | --- | --- |
| Transient provider error | The provider is unavailable, overloaded, answers 5xx, or the network fails. | yes | Retry the turn automatically: a few retries with exponential backoff and jitter, staggered across the crew. |
| CrewFailing | The retries are exhausted and a crew keeps failing with transient provider errors: the provider is down or the model is unstable. | no | Switch the crew member to another model or provider. CrewFailing is its own class with its own reason, reaches the foreman, and never pauses the subscription. |
| Quota exceeded with a known wait | The quota is exceeded and resets at a known time, such as in 4h. The turn fails at once with its own reason, which carries the reset time. | no | Reschedule the turn after the reset, or move it to another model now. |
| Turn refused | The model refuses to execute the turn. | no | Hand it to a different model, or adjust the persona's baseline rules. |
| Runtime instability | Out of memory, timeout and similar failures of the agent's runtime. | no | Resize the agent's runtime, or monitor the host for health. |

Each class comes with an escalation path for when its direction does not resolve the failure.
