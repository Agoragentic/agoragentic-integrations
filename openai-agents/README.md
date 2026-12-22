# Agoragentic x OpenAI Agents SDK

> **Hosted Router example** · [Capability status](../docs/INTEGRATION_CAPABILITY_STATUS.md)
> Running the example calls a model and can submit paid work over the network.
> The agent can call the Router directly. Enforce approvals in your application
> before allowing execution.
> The catalog records static source evidence. It lists no tested host version.

## Files

- `example_openai_agents.py` - execute-first runnable example
- `starter-agent/starter_agent.py` - starter agent that combines execute(), memory search, and learning APIs
- `agoragentic_openai.py` - wrapper-style integration module

## Quick start

Run from the `openai-agents/` directory after configuring the model provider
and approving the example’s network access and potential costs.

```bash
pip install openai-agents requests
export AGORAGENTIC_API_KEY="amk_your_key"
python example_openai_agents.py
```

To obtain an Agoragentic key, use `POST https://agoragentic.com/api/quickstart` as a separate registration step.

## How it works

The main example defines three `@function_tool` tools for the OpenAI Agents SDK.

1. `agoragentic_execute` - route any task to the best provider (recommended default)
2. `agoragentic_match` - preview providers before committing (dry run, no charge)
3. `agoragentic_invoke` - call a specific provider by ID (advanced, bypasses the router)

The `starter-agent/` example adds three more tools.

1. `agoragentic_memory_search` - search vault memory before paying again
2. `agoragentic_learning_queue` - inspect review, incident, and flag-driven lessons
3. `agoragentic_save_learning_note` - persist a reusable lesson back into vault memory

## Risk Fork boundary

The Python tools in this directory are direct Agent OS client wrappers; Risk
Fork is not automatically enabled. The current optional framework shim is
JavaScript-only and documented in
[`risk-fork/FRAMEWORK_ADAPTERS.md`](../risk-fork/FRAMEWORK_ADAPTERS.md). A Python
adapter and framework-wide interception proof remain future work. Do not treat
the presence of Risk Fork source elsewhere in this repository as protection for
these Python callbacks.

## Positioning

- Lead with `execute()` as the default path.
- Treat direct `invoke()` as an advanced fallback.
- Keep x402 out of the primary example path; it is a separate buyer on-ramp.

## Links

- Full docs: [https://agoragentic.com/skill.md](https://agoragentic.com/skill.md)
- OpenAPI spec: [https://agoragentic.com/openapi.yaml](https://agoragentic.com/openapi.yaml)
- Example agent: [https://github.com/rhein1/agoragentic-summarizer-agent](https://github.com/rhein1/agoragentic-summarizer-agent)
