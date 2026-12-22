import json
import unittest
from unittest.mock import patch

from agoragentic.families import FamilyClient


class FamilyTests(unittest.TestCase):
    @patch("agoragentic.families.http.client.HTTPConnection")
    def test_local_supervisor(self, connection):
        client = FamilyClient(token="a" * 40)
        root = "11111111-1111-4111-8111-111111111111"
        response = connection.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"state":"active"}'
        self.assertEqual(client.propose(root, 3, {"action": "wait"})["state"], "active")
        connection.assert_called_once_with("127.0.0.1", 47831, timeout=15)
        request = connection.return_value.request.call_args
        self.assertEqual(request.args, ("POST", "/v1/families/" + root + "/proposals"))
        self.assertEqual(json.loads(request.kwargs["body"]), {"revision": 3, "proposal": {"action": "wait"}})
        with self.assertRaises(ValueError):
            client.inspect("../")
        response.status = 302
        with self.assertRaisesRegex(RuntimeError, "302"):
            client.list()
        self.assertEqual(connection.call_count, 2)

    def test_invalid_inputs(self):
        with self.assertRaises(ValueError):
            FamilyClient(token="short")
        with self.assertRaises(ValueError):
            FamilyClient(token="b" * 40, port=65536)
