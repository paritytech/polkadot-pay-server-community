#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
import argparse
import hashlib
import hmac
import json
import os
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer

TERMINAL_EVENTS = {"payment.settled", "payment.failed"}
SIGNATURE_TOLERANCE_SECONDS = 300


def verify_signature(secret, body, header, now):
    parts = dict(item.split("=", 1) for item in header.split(","))
    timestamp = int(parts["t"])
    if abs(now - timestamp) > SIGNATURE_TOLERANCE_SECONDS:
        return False
    expected = hmac.new(secret.encode(), f"{timestamp}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts["v1"])


def make_receiver(secret, payment_id, finished):
    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("content-length", 0)))
            header = self.headers.get("payment-processor-signature", "")
            try:
                valid = verify_signature(secret, body, header, time.time())
            except (KeyError, ValueError):
                valid = False
            if not valid:
                self.send_response(400)
                self.end_headers()
                print("webhook rejected: bad signature")
                return
            event = json.loads(body)
            payment = event["data"]["object"]
            print(f"webhook {event['type']}: payment {payment['id']} is {payment['status']}")
            self.send_response(200)
            self.end_headers()
            if payment["id"] == payment_id["value"] and event["type"] in TERMINAL_EVENTS:
                finished.set()

        def log_message(self, format, *args):
            pass

    return Receiver


def create_payment(sidecar_url, api_key, amount):
    request = urllib.request.Request(
        f"{sidecar_url}/v1/payments",
        data=json.dumps({"amount": amount, "display_name": "Python demo", "reference": "demo-1"}).encode(),
        headers={
            "authorization": f"Bearer {api_key}",
            "content-type": "application/json",
            "idempotency-key": str(uuid.uuid4()),
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description="Take a Polkadot Pay payment through the sidecar.")
    parser.add_argument("--sidecar-url", default=os.environ.get("SIDECAR_URL", "http://127.0.0.1:8790"))
    parser.add_argument("--api-key", default=os.environ.get("API_KEY"))
    parser.add_argument("--webhook-secret", default=os.environ.get("WEBHOOK_SECRET"))
    parser.add_argument("--webhook-port", type=int, default=int(os.environ.get("WEBHOOK_PORT", "8800")))
    parser.add_argument("--amount", default="1.00")
    args = parser.parse_args()
    if not args.api_key or not args.webhook_secret:
        parser.error("API_KEY and WEBHOOK_SECRET are required (environment or flags)")

    finished = threading.Event()
    payment_id = {"value": None}

    server = HTTPServer(("127.0.0.1", args.webhook_port), make_receiver(args.webhook_secret, payment_id, finished))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"webhook receiver listening on http://127.0.0.1:{args.webhook_port}/")

    try:
        payment = create_payment(args.sidecar_url.rstrip("/"), args.api_key, args.amount)
    except urllib.error.HTTPError as error:
        raise SystemExit(f"sidecar answered {error.code}: {error.read().decode()}")
    payment_id["value"] = payment["id"]
    print(f"payment {payment['id']} for {payment['amount']} {payment['currency']}")
    print(f"pay page: {payment['payment_url']}")
    print(f"deeplink: {payment['qr']['deeplink']}")

    finished.wait()
    server.shutdown()


if __name__ == "__main__":
    main()
