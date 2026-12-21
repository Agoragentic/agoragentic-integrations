import os
import unittest
from unittest.mock import patch

from agoragentic.client import Agoragentic


class FakeResponse:
    status = 200
    headers = {"content-type": "application/json"}

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self):
        return b"{}"

    def getcode(self):
        return self.status


@patch.dict(os.environ, {"CI": ""})
class ClientAttributionTests(unittest.TestCase):
    def test_only_explicit_boolean_true_enables_reports(self):
        for value in ("false", "true", 1, {}, None, False):
            client = Agoragentic(api_key="amk_test", client_attribution=value)
            self.assertFalse(client._should_send_client_attribution("POST", "/api/execute"))
        client = Agoragentic(api_key="amk_test", client_attribution=True, base_url="https://agoragentic.com/path")
        self.assertFalse(client._should_send_client_attribution("POST", "/api/execute"))

    def test_opt_in_is_scoped_to_authenticated_canonical_endpoints(self):
        client = Agoragentic(api_key="amk_test", client_attribution=True)
        self.assertTrue(client._should_send_client_attribution("POST", "/api/execute"))
        self.assertTrue(client._should_send_client_attribution("POST", "/api/invoke/cap_test"))
        self.assertTrue(client._should_send_client_attribution("GET", "/api/commerce/receipts/rcpt_test"))
        self.assertFalse(client._should_send_client_attribution("GET", "/api/execute/match?task=echo"))
        self.assertFalse(client._should_send_client_attribution("POST", "/api/x402/execute"))
        self.assertFalse(client._should_send_client_attribution("POST", "/api/invoke/cap_test/extra"))
        self.assertFalse(Agoragentic(client_attribution=True)._should_send_client_attribution("POST", "/api/execute"))
        self.assertFalse(Agoragentic(api_key="amk_test", client_attribution=True, base_url="http://localhost:1")._should_send_client_attribution("POST", "/api/execute"))

    @patch.dict(os.environ, {"CI": "true"})
    def test_ci_suppresses_attribution(self):
        client = Agoragentic(api_key="amk_test", client_attribution=True)
        self.assertFalse(client._should_send_client_attribution("POST", "/api/execute"))

    def test_source_is_bounded_and_does_not_grant_consent(self):
        for value in ("assistant", "directory", "github", "direct"):
            silent = Agoragentic(api_key="amk_test", attribution_source=value)
            self.assertFalse(silent._should_send_client_attribution("POST", "/api/execute"))
            opted = Agoragentic(api_key="amk_test", client_attribution=True, attribution_source=value)
            self.assertTrue(opted._should_send_client_attribution("POST", "/api/execute"))
            self.assertFalse(opted._should_send_client_attribution("GET", "/api/execute/match"))
        for value in ("", "assistant;chat", "other", "Directory", None, 0, []):
            opted.attribution_source = value
            self.assertFalse(opted._should_send_client_attribution("POST", "/api/execute"))

    def test_requests_have_header_and_delete_never_does(self):
        client = Agoragentic(api_key="amk_test", client_attribution=True)
        opened_requests = []

        class FakeOpener:
            def open(self, request, **_kwargs):
                opened_requests.append(request)
                return FakeResponse()

        with patch("agoragentic.client.urllib.request.build_opener", return_value=FakeOpener()), \
             patch("agoragentic.client.urllib.request.urlopen", return_value=FakeResponse()) as opened:
            client._request_response("POST", "/api/execute", {"task": "echo"})
            request = opened_requests[-1]
            self.assertEqual(request.get_header("X-agoragentic-attribution"), "v1;python_sdk;1.8.0;direct")

            for value in ("github", "assistant", "directory"):
                client.attribution_source = value
                client.receipt("rcpt_test")
                self.assertEqual(opened_requests[-1].get_header("X-agoragentic-attribution"),
                                 "v1;python_sdk;1.8.0;" + value)
            client.clear_client_attribution()
            delete_request = opened_requests[-1]
            self.assertFalse(client._should_send_client_attribution("POST", "/api/execute"))
            opened.assert_not_called()
            self.assertEqual(delete_request.method, "DELETE")
            self.assertIsNone(delete_request.get_header("X-agoragentic-attribution"))


if __name__ == "__main__":
    unittest.main()
