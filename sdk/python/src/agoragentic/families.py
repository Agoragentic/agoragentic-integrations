"""Role-scoped client for a private Triptych OS family supervisor."""

import http.client
import json
import re
from typing import Any, Dict


class FamilyClient:
    """Use the planner token with agents. Reserve the owner token for trusted controls."""

    def __init__(self, *, token: str, port: int = 47831) -> None:
        if (not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{32,128}", token)
                or type(port) is not int or not 1 <= port <= 65535):
            raise ValueError("A private family token and a valid loopback port are required")
        self._token = token
        self._port = port

    def _call(self, route: str, data: Any = None) -> Dict[str, Any]:
        connection = http.client.HTTPConnection("127.0.0.1", self._port, timeout=15)
        try:
            connection.request(
                "GET" if data is None else "POST", route,
                body=None if data is None else json.dumps(data, allow_nan=False),
                headers={"Authorization": "Bearer " + self._token, "Content-Type": "application/json"},
            )
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError(f"Family operation denied ({response.status})")
            body = response.read(2097153)
            if len(body) > 2097152:
                raise ValueError("Family response too large")
            return json.loads(body)
        finally:
            connection.close()

    @staticmethod
    def _path(root_id: str) -> str:
        if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", root_id, re.I):
            raise ValueError("Invalid family ID")
        return "/v1/families/" + root_id

    def capabilities(self) -> Dict[str, Any]:
        return self._call("/v1/capabilities")

    def list(self) -> Dict[str, Any]:
        return self._call("/v1/families")

    def inspect(self, root_id: str) -> Dict[str, Any]:
        return self._call(self._path(root_id))

    def control(self, root_id: str, target: str, action: str) -> Dict[str, Any]:
        return self._call(self._path(root_id) + "/actions", {"target": target, "action": action})

    def propose(self, root_id: str, revision: int, proposal: Dict[str, Any]) -> Dict[str, Any]:
        return self._call(self._path(root_id) + "/proposals", {"revision": revision, "proposal": proposal})
