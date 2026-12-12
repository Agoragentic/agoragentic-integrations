"""Offline Python example using only the standard library.

Set STARTER_BASE_URL to a loopback mock URL, or use the Node example/start.mjs
to run the self-contained demonstration. This intentionally does not call the
hosted service or the published SDK.
"""
import json
import os
import re
import urllib.parse
import urllib.request


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirects())


def request(base_url, path, method="GET", body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request_obj = urllib.request.Request(
        base_url + path,
        data=data,
        method=method,
        headers={} if data is None else {"Content-Type": "application/json"},
    )
    with opener.open(request_obj, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


def main():
    base_url = os.environ.get("STARTER_BASE_URL", "http://127.0.0.1:8787").rstrip("/")
    if not re.fullmatch(r"http://127\.0\.0\.1(?::[0-9]+)?", base_url):
        raise SystemExit("starter examples accept only an http://127.0.0.1 loopback URL")
    discovered = request(base_url, "/api/capabilities?" + urllib.parse.urlencode({"search": "echo"}))
    match = request(base_url, "/api/execute/match?" + urllib.parse.urlencode({"task": "echo", "max_cost": "0"}))
    execution = request(
        base_url,
        "/api/execute",
        "POST",
        {"task": "echo", "input": {"message": "hello from Python"}, "constraints": {"max_cost": 0}},
    )
    print(json.dumps({
        "language": "python",
        "discovered": len(discovered["capabilities"]),
        "matches": match["matches"],
        "status": execution["status"],
        "cost": execution["cost"],
        "output": execution["output"]["echoed"]["message"],
    }, indent=2))


if __name__ == "__main__":
    main()
