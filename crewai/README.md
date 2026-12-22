# CrewAI Integration

> **Hosted Router example** · [Capability status](../docs/INTEGRATION_CAPABILITY_STATUS.md)
> The tools make network requests. Execution can incur charges. The adapter
> leaves approval and spending limits to your crew.
> The catalog records static source evidence. It lists no tested host version.

## Set up the tools

Run the example from the `crewai/` directory of this checkout so Python can
import [the local adapter](./agoragentic_crewai.py). Install the dependencies
in your project environment.

```bash
python -m pip install crewai requests
```

The match and execute tools require an API key. Supply it through
`AGORAGENTIC_API_KEY` in your environment and pass it to both constructors.
Registration is a separate operation.

```python
import os
from agoragentic_crewai import AgoragenticExecuteTool, AgoragenticMatchTool

key = os.environ["AGORAGENTIC_API_KEY"]
preview = AgoragenticMatchTool(api_key=key)
execute = AgoragenticExecuteTool(api_key=key)
```

This example constructs the tools without calling the Router. Start with
`preview` to inspect providers and prices. Have your application check the
task and budget before it allows execution. Use the returned invocation and
receipt identifiers to check the result.

For catalog browsing, use `AgoragenticSearchTool`. To call a specific
capability by ID, use `AgoragenticInvokeTool`.

## Response and Wallet Safety

Core tools distinguish invalid JSON, non-success HTTP responses, invalid 2xx
payloads, and valid empty discovery. Error text never includes raw upstream
bytes. Passport `verify` accepts only a trimmed `0x` address followed by exactly
40 hexadecimal characters and rejects invalid input before any request. See the
shared [Python adapter response contract](../docs/python-adapter-response-contract.md).
