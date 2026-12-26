import json
import unittest
from unittest.mock import patch

from agoragentic.families import FamilyClient, FamilyOperationError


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

    @patch("agoragentic.families.http.client.HTTPConnection")
    def test_reviewed_controls(self, connect):
        client = FamilyClient(token="a" * 40)
        root = "11111111-1111-4111-8111-111111111111"
        target = "22222222-2222-4222-8222-222222222222"
        epoch = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        connection = connect.return_value
        response = connection.getresponse.return_value
        response.status = 200
        response.read.return_value = b"{}"

        def check(action, options, expected):
            client.control(root, target, action, **options)
            connection.request.assert_called_once()
            request = connection.request.call_args
            self.assertEqual(request.args, ("POST", "/v1/families/" + root + "/actions"))
            self.assertEqual(json.loads(request.kwargs["body"]), {"target": target, "action": action, **expected})
            connection.request.reset_mock()

        review = {"expected_revision": 7, "expected_writer": epoch}
        for action in ("pause", "resume", "approve", "release", "retire"):
            check(action, {}, {})
            check(action, {"expected_revision": 7}, {"expectedRevision": 7})
            check(action, review, {"expectedRevision": 7, "expectedWriter": epoch})
        for options in ({}, review, {"expected_revision": 0, "expected_writer": "obsolete"}):
            check("revoke", options, {})
        for value in (None, True, 0, -1, 1.1, "7", 2**53):
            with self.assertRaisesRegex(ValueError, "revision"):
                client.control(root, target, "pause", expected_revision=value, expected_writer=epoch)
        for value in (1, "", epoch.upper()):
            with self.assertRaisesRegex(ValueError, "epoch"):
                client.control(root, target, "pause", expected_revision=7, expected_writer=value)
        connection.request.assert_not_called()

    @patch("agoragentic.families.http.client.HTTPConnection")
    def test_no_control_replay_or_response_leak(self, connect):
        client = FamilyClient(token="a" * 40)
        root = "11111111-1111-4111-8111-111111111111"
        connection = connect.return_value
        response = connection.getresponse.return_value
        response.status = 400

        def act():
            client.control(root, root, "resume", expected_revision=4)

        for code in ("stale_revision", "writer_fenced", "commit_unconfirmed", "witness_unconfirmed"):
            response.read.return_value = json.dumps({"error": code, "extra": "private"}).encode()
            with self.assertRaises(FamilyOperationError) as denied:
                act()
            self.assertEqual(denied.exception.code, code)
            self.assertEqual(str(denied.exception), "Family operation denied (400) " + code)
            connection.request.assert_called_once()
            connection.request.reset_mock()
        for body in (b'{"error":"private"}', b"private", b' ' * 512 + b'{"error":"stale_revision"}'):
            response.read.return_value = body
            with self.assertRaisesRegex(RuntimeError, r"^Family operation denied \(400\)$"):
                act()
            connection.request.assert_called_once()
            connection.request.reset_mock()
        connection.getresponse.side_effect = ConnectionResetError()
        with self.assertRaises(ConnectionResetError):
            act()
        connection.request.assert_called_once()
        connection.close.assert_called()

    def test_invalid_inputs(self):
        with self.assertRaises(ValueError):
            FamilyClient(token="short")
        with self.assertRaises(ValueError):
            FamilyClient(token="b" * 40, port=65536)
