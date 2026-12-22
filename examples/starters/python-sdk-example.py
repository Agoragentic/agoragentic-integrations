"""Optional published Python SDK 1.7.1 example; no package is required for the default kit."""
import os
import json
import re
from importlib.metadata import version

try:
    from agoragentic import Agoragentic
except ImportError:
    raise SystemExit("Install agoragentic==1.7.1 to run this optional SDK example.")

base_url = os.environ.get("STARTER_BASE_URL", "http://127.0.0.1:8787")
base_url = base_url.rstrip("/")
if not re.fullmatch(r"http://127\.0\.0\.1(?::[0-9]+)?", base_url):
    raise SystemExit("starter examples accept only an http://127.0.0.1 loopback URL")
os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1"
client = Agoragentic(api_key="starter_offline_key", base_url=base_url)
matches = client.match("echo", max_cost=0)
result = client.execute("echo", {"message": "hello from the published Python SDK"}, max_cost=0)
print(json.dumps({"sdk": version("agoragentic"), "matches": matches.get("matches"), "status": result.get("status"), "cost": result.get("cost"), "mock": result.get("mock")}))
