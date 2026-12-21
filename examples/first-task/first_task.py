"""Python 3.10+. Default mode uses offline fixtures only."""
import json
import os
import re
import sys
import urllib.request
import urllib.error

ORIGIN = "https://agoragentic.com"


class Stop(Exception):
    pass


def valid_id(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,100}", value) is not None


def zero(value):
    return type(value) in (int, float) and value == 0


def valid_text(t):
    return isinstance(t, str) and bool(t.strip()) and len(t) <= 3000 and not re.search(
        r"[\x00-\x08\x0b\x0c\x0e-\x1f]|amk_|bearer\s|private key|https?://|@|password|api[_ -]?key", t, re.I)


def choose(doc):
    av = doc.get("availability", {})
    if av.get("reason") != "platform_custody_frozen" or av.get("paid_execution") != "temporarily_unavailable":
        raise Stop("Service terms changed. Review them before proceeding.")
    items = [c for c in doc["capabilities"] if c.get("slug") == "text-cleanup"]
    if len(items) != 1:
        raise Stop("No unique Text cleanup match. Stop.")
    c = items[0]
    fields = dict(status="active", review_status="approved", name="Text cleanup",
                  verification_status="verified", currency="USDC", pricing_model="per_call",
                  data_retention="none", required_scopes=[], risk_flags=[])
    if (not valid_id(c.get("id")) or not zero(c.get("price_per_unit"))
            or any(c.get(k) != v for k, v in fields.items())
            or c["input_schema"]["properties"]["text"]["type"] != "string"
            or c["output_schema"]["properties"]["cleaned_text"]["type"] != "string"):
        raise Stop("Listing, terms or schema changed. No substitute will run.")
    return c["id"]


def process_task(sdk, target, text):
    if not valid_id(target) or not valid_text(text):
        raise Stop("Use short public copy only.")
    a = sdk.invoke(target, {"text": text}, max_cost=0)
    if (a.get("status") != "success" or not zero(a.get("cost")) or a.get("currency") != "USDC"
            or a["capability"]["id"] != target or not valid_id(a.get("invocation_id"))
            or not valid_id(a.get("receipt_id")) or a["receipt_id"] != "rcpt_" + a["invocation_id"]
            or a.get("reconciliation_required") or a.get("payment_method")):
        raise Stop("Result unconfirmed. Check existing activity before attempting anything else.")
    r = sdk.receipt(a["receipt_id"])
    b = r.get("receipt", {})
    if (r.get("success") is not True or b.get("invocation_id") != a["invocation_id"]
            or b.get("receipt_id") != a["receipt_id"] or b.get("status") != "success"
            or b.get("currency") != "USDC" or not zero(b.get("cost_usdc"))):
        raise Stop("Receipt mismatch. Inspect existing activity. Do not rerun.")
    cleaned = a["response"].get("cleaned_text")
    if not valid_text(cleaned):
        raise Stop("Receipt matched. Review the provider output privately. Do not rerun.")
    return dict(receiptMatched=True, costUSDC=0, cleanedText=cleaned)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class OneRequest:
    """The CLI permits one urllib request per SDK operation, even without attribution."""

    expected = None

    def allow(self, method, path):
        self.expected = (method, ORIGIN + path)

    def check(self, event, args):
        if event != "urllib.Request":
            return
        expected, self.expected = self.expected, None
        if (args[3], args[0]) != expected:
            raise Stop("Unexpected request or redirect. Inspect activity privately. Do not rerun.")


CONSENT_SOURCES = {"--opt-in-" + source: source for source in ("direct", "github", "assistant", "directory")}


def check_sdk_version(version, source):
    if version == "1.8.0":
        return
    if version != "1.7.3":
        raise Stop("Use the reviewed Python SDK 1.7.3 or the verified 1.8.0 build.")
    if source in ("assistant", "directory"):
        raise Stop("This optional source needs SDK 1.8.0. No task was sent. Omit the flag to use 1.7.3 without attribution.")


class Operator:
    def read(self, path, key=None):
        headers = {"Authorization": "Bearer " + key} if key else {}
        request = urllib.request.Request(ORIGIN + path, headers=headers)
        try:
            with urllib.request.build_opener(NoRedirect()).open(request, timeout=15) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code == 401:
                raise Stop("401. Check the existing agent key locally. No work sent.") from None
            raise Stop("Preflight unavailable. No work sent.") from None

    def sdk(self, **options):
        from importlib.metadata import version
        check_sdk_version(version("agoragentic"), options["attribution_source"])
        from agoragentic import Agoragentic
        self.client = Agoragentic(**options)
        # Python 1.7.3 uses urlopen without attribution. Limit this short-lived
        # command to the two expected requests before either can be sent.
        self.guard = OneRequest()
        sys.addaudithook(self.guard.check)
        return self

    def invoke(self, target, payload, max_cost):
        self.guard.allow("POST", "/api/invoke/" + target)
        return self.client.invoke(target, payload, max_cost=max_cost)

    def receipt(self, ref):
        self.guard.allow("GET", "/api/commerce/receipts/" + ref)
        return self.client.receipt(ref)

    def public_text(self):
        if sys.stdin.isatty():
            raise Stop("Pipe one reviewed public paragraph on stdin. No work sent.")
        text = sys.stdin.read(3001)
        if len(text) > 3000:
            raise Stop("Input exceeds 3,000 characters. No work sent.")
        return text.strip()


def demo():
    meta = dict(status="success", currency="USDC", invocation_id="example", receipt_id="rcpt_example")

    class Example:
        def invoke(self, target, payload, max_cost):
            return dict(**meta, capability=dict(id=target), cost=0, response=dict(cleaned_text="Public notes"))

        def receipt(self, ref):
            return dict(success=True, receipt=dict(**meta, cost_usdc=0))

    return dict(mode="offline fixture", realCalls=0, example=process_task(Example(), "example", "Public    notes"))


def run(args, io, env):
    if not args:
        return demo()
    live = args[0] == "--one-public-task"
    consent = args[1] if len(args) == 2 else None
    if (not live and args != ["--check"]) or len(args) > 2 or (
            consent is not None and consent not in CONSENT_SOURCES):
        raise Stop("Choose --check or --one-public-task with optional consent.")
    if env.get("CI"):
        raise Stop("CI disabled.")
    key = env.get("AGORAGENTIC_API_KEY", "")
    if not re.fullmatch(r"amk_[A-Za-z0-9_-]+", key):
        raise Stop("Set AGORAGENTIC_API_KEY privately using an existing authorized key.")
    text = io.public_text() if live else None
    if live and not valid_text(text):
        raise Stop("Only reviewed public text up to 3,000 characters is allowed.")
    if io.read("/api/agents/me", key)["agent"]["status"] != "active":
        raise Stop("No active agent. No work sent.")
    target = choose(io.read("/api/capabilities?search=cleanup"))
    if not live:
        return dict(mode="check", active=True, listing="Text cleanup", maxCostUSDC=0, calls=0)
    sdk = io.sdk(api_key=key, base_url=ORIGIN, client_attribution=bool(consent),
                 attribution_source=CONSENT_SOURCES.get(consent, "direct"))
    return dict(mode="single task", **process_task(sdk, target, text))


if __name__ == "__main__":
    try:
        print(json.dumps(run(sys.argv[1:], Operator(), os.environ)))
    except Stop as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Stopped. Check the SDK, key and existing activity privately. No automatic retry.")
