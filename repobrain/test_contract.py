"""Offline checks for the local educational v1 adapter contract."""

import copy
import json
from pathlib import Path
import re
import unittest

from jsonschema import Draft202012Validator, ValidationError

HERE = Path(__file__).resolve().parent
MANIFEST = json.loads((HERE / "repobrain.retrieve_context.manifest.json").read_text(encoding="utf-8"))
REQUEST, RESPONSE = [
    json.loads(block) for block in re.findall(
        r"```json\n(.*?)\n```", (HERE / "README.md").read_text(encoding="utf-8"), re.S
    )
]


class LocalProviderTests(unittest.TestCase):
    def test_request(self):
        schema = MANIFEST["input_schema"]
        Draft202012Validator.check_schema(schema)
        validate = Draft202012Validator(schema).validate
        validate(REQUEST)
        validate(MANIFEST["sandbox_probe"]["input"])
        validate({"query": "x", "top_k": 1})
        validate({"query": "x" * 2000, "top_k": 20})
        for fields in ({"query": ""}, {"query": " "}, {"query": "x" * 2001},
                       {"top_k": 0}, {"top_k": 21}, {"top_k": 1.5}):
            with self.subTest(fields=list(fields)), self.assertRaises(ValidationError):
                validate({**REQUEST, **fields})

    def test_normalized_response(self):
        schema = MANIFEST["output_schema"]
        Draft202012Validator.check_schema(schema)
        validate = Draft202012Validator(schema).validate
        validate(RESPONSE)
        expected = MANIFEST["sandbox_probe"]["expected"]
        for key in ("mode", "provider"):
            self.assertEqual(expected["metadata." + key], RESPONSE["metadata"][key])
        data = copy.deepcopy(RESPONSE)
        row = data["results"][0]
        row.pop("snippet")
        validate(data)
        row["snippet"] = "x" * 420
        validate(data)
        for target, key, wrong in (
            (row, "snippet", "x" * 421), (row, "source", "repobrain"),
            (data["metadata"], "provider", "repobrain"),
            (data["metadata"], "mode", "local_only"),
        ):
            original = target[key]
            target[key] = wrong
            with self.subTest(field=key), self.assertRaises(ValidationError):
                validate(data)
            target[key] = original


if __name__ == "__main__":
    unittest.main()
