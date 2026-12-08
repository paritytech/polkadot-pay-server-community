# SPDX-License-Identifier: GPL-3.0-or-later
import hashlib
import hmac
import http.cookiejar
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

STORE_PORT = 8805
SIDECAR_PORT = 8806
STORE_URL = f"http://localhost:{STORE_PORT}"
SIDECAR_URL = f"http://localhost:{SIDECAR_PORT}"
API_KEY = "selfcheck-api-key"
WEBHOOK_SECRET = "selfcheck-webhook-secret"
STORE_SCRIPT = Path(__file__).with_name("store.py")

received_requests = []
sidecar_failure = {"enabled": False}


class FakeSidecar(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def respond(self, status, content_type, payload):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length))
        received_requests.append({"headers": dict(self.headers), "body": body, "path": self.path})
        if sidecar_failure["enabled"]:
            error = {"error": {"type": "invalid_request_error", "code": "invalid_amount", "message": "Amount is too large."}}
            self.respond(400, "application/json", json.dumps(error).encode())
            return
        payment_id = "pay_fake" + str(len(received_requests))
        payment = {
            "id": payment_id,
            "object": "payment",
            "status": "pending",
            "amount": body["amount"],
            "currency": "CASH",
            "reference": body.get("reference"),
            "qr": {"deeplink": "polkadotapp://fake/" + payment_id, "svg": f"{SIDECAR_URL}/public/payments/{payment_id}/qr.svg"},
        }
        self.respond(200, "application/json", json.dumps(payment).encode())

    def do_GET(self):
        placeholder = b"<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><rect width='10' height='10'/></svg>"
        self.respond(200, "image/svg+xml", placeholder)


failures = []


def check(label, condition):
    print(("PASS " if condition else "FAIL ") + label)
    if not condition:
        failures.append(label)


def sign(body, timestamp=None):
    timestamp = int(time.time()) if timestamp is None else timestamp
    digest = hmac.new(WEBHOOK_SECRET.encode(), f"{timestamp}.".encode() + body, hashlib.sha256).hexdigest()
    return f"t={timestamp},v1={digest}"


def event_body(event_id, event_type, reference, payment_id="pay_fake1", amount="6.00"):
    payment = {"id": payment_id, "object": "payment", "reference": reference, "amount": amount}
    event = {"id": event_id, "object": "event", "type": event_type, "created_at": "2026-01-01T00:00:00Z", "data": {"object": payment}}
    return json.dumps(event).encode()


def post_webhook(body, signature):
    headers = {"Content-Type": "application/json"}
    if signature is not None:
        headers["payment-processor-signature"] = signature
    request = urllib.request.Request(STORE_URL + "/webhooks/polkadot-pay", data=body, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def refused_negative_content_length():
    with socket.create_connection(("127.0.0.1", STORE_PORT), timeout=3) as connection:
        connection.sendall(b"POST /webhooks/polkadot-pay HTTP/1.1\r\nHost: localhost\r\nContent-Length: -1\r\n\r\n{}")
        try:
            return connection.recv(64).startswith(b"HTTP/1.1 413")
        except socket.timeout:
            return False


def raw_request(request):
    with socket.create_connection(("127.0.0.1", STORE_PORT), timeout=3) as connection:
        connection.sendall(request)
        chunks = []
        while True:
            chunk = connection.recv(65536)
            if not chunk:
                return b"".join(chunks)
            chunks.append(chunk)


def raw_request_status(request):
    return int(raw_request(request).split(b" ")[1])


def wait_for_port(url):
    deadline = time.time() + 10
    while time.time() < deadline:
        try:
            urllib.request.urlopen(url, timeout=1).read()
            return
        except urllib.error.HTTPError:
            return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError("server did not start: " + url)


def fetch(opener, path):
    with opener.open(STORE_URL + path, timeout=10) as response:
        return response.geturl(), response.read().decode()


def post_form(opener, path, fields=None):
    data = "&".join(f"{key}={value}" for key, value in (fields or {}).items()).encode()
    request = urllib.request.Request(STORE_URL + path, data=data, method="POST")
    try:
        with opener.open(request, timeout=10) as response:
            return response.status, response.geturl(), response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.url, error.read().decode()


def order_status(opener, order_id):
    return json.loads(fetch(opener, f"/order/{order_id}/status")[1])


def store_environment(**extra):
    environment = {key: value for key, value in os.environ.items() if key not in ("SIDECAR_API_KEY", "WEBHOOK_SECRET", "SIMULATED_APP")}
    environment.update(extra)
    return environment


def run_checks():
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

    _, menu = fetch(opener, "/")
    for product_id in ("add-espresso", "add-flat-white", "add-croissant", "add-beans"):
        check(f"menu has {product_id}", f'id="{product_id}"' in menu)
    check("menu prices have two decimals", all(price in menu for price in ("2.50", "3.50", "2.00", "9.00")))
    check("checkout disabled on empty cart", 'id="checkout-button" disabled' in menu)

    post_form(opener, "/cart/add", {"product": "espresso"})
    post_form(opener, "/cart/add", {"product": "flat-white"})
    _, menu = fetch(opener, "/")
    check("cart shows 2 items and total 6.00 CASH", '<span id="cart-count">2</span>' in menu and "6.00 CASH" in menu)
    check("checkout enabled with items", 'id="checkout-button" disabled' not in menu and 'id="checkout-button"' in menu)

    other_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    _, other_menu = fetch(other_opener, "/")
    check("cart is per browser", 'id="checkout-button" disabled' in other_menu)

    status, url, order_page = post_form(opener, "/checkout")
    order_id = url.rsplit("/", 1)[-1]
    check("checkout redirects to order page", status == 200 and "/order/order-" in url)
    check("order id looks like order-<12 hex>", len(order_id) == 18 and all(char in "0123456789abcdef" for char in order_id[6:]))
    for step_id in ("step-awaiting", "step-received", "step-collecting", "step-confirming", "step-paid"):
        check(f"order page has {step_id}", f'id="{step_id}"' in order_page)
    qr_url = f"{SIDECAR_URL}/public/payments/pay_fake1/qr.svg"
    check("order page has QR img from sidecar", f'<img src="{qr_url}"' in order_page)
    check("order page says Scan with the Polkadot App", "Scan with the Polkadot App" in order_page)
    check("order page has no confirmation yet", 'id="order-paid"' not in order_page)

    sidecar_call = received_requests[0]
    check("sidecar called with bearer key", sidecar_call["headers"].get("Authorization") == "Bearer " + API_KEY)
    check("sidecar Idempotency-Key is the order id", sidecar_call["headers"].get("Idempotency-Key") == order_id)
    check(
        "sidecar body amount, display_name, reference",
        sidecar_call["body"] == {"amount": "6.00", "display_name": "Demo Coffee", "reference": order_id},
    )
    _, menu = fetch(opener, "/")
    check("cart emptied after checkout", 'id="checkout-button" disabled' in menu)

    check("status starts awaiting_payment", order_status(opener, order_id) == {"status": "awaiting_payment", "events": []})

    check("polling alone never changes status", order_status(opener, order_id)["status"] == "awaiting_payment")

    received = event_body("evt_1", "payment.received", order_id)
    check("signed payment.received accepted", post_webhook(received, sign(received)) == 200)
    check("status is received", order_status(opener, order_id) == {"status": "received", "events": ["payment.received"]})

    forged = event_body("evt_forged", "payment.settled", order_id)
    check("wrong signature gets 400", post_webhook(forged, sign(forged)[:-4] + "0000") == 400)
    check("missing signature gets 400", post_webhook(forged, None) == 400)
    check("stale timestamp gets 400", post_webhook(forged, sign(forged, int(time.time()) - 600)) == 400)
    check("signature over different body gets 400", post_webhook(forged, sign(received)) == 400)
    check("non-ASCII signature gets 400", post_webhook(forged, f"t={int(time.time())},v1=\u00e9") == 400)
    check("negative Content-Length is refused, not waited on", refused_negative_content_length())
    check("a huge timestamp gets 400", post_webhook(forged, "t=" + "9" * 400 + ",v1=00") == 400)
    check("a signed timestamp with a sign or spaces gets 400", post_webhook(forged, sign(forged).replace("t=", "t=+", 1)) == 400)
    check("rejected webhooks change nothing", order_status(opener, order_id)["status"] == "received")

    cheap = event_body("evt_cheap", "payment.settled", order_id, amount="0.01")
    check("signed event with the wrong amount acknowledged", post_webhook(cheap, sign(cheap)) == 200)
    elsewhere = event_body("evt_elsewhere", "payment.settled", order_id, payment_id="pay_other")
    check("signed event for another payment acknowledged", post_webhook(elsewhere, sign(elsewhere)) == 200)
    check("events that do not match the order change nothing", order_status(opener, order_id)["status"] == "received")

    unknown = event_body("evt_unknown", "payment.settled", "order-ffffffffffff")
    check("unknown reference acknowledged", post_webhook(unknown, sign(unknown)) == 200)
    check("unknown reference changes nothing", order_status(opener, order_id)["status"] == "received")

    settling = event_body("evt_2", "payment.settling", order_id)
    check("payment.settling accepted", post_webhook(settling, sign(settling)) == 200)
    check("status is collecting", order_status(opener, order_id)["status"] == "collecting")

    replay = event_body("evt_2", "payment.settled", order_id)
    check("replayed event id acknowledged", post_webhook(replay, sign(replay)) == 200)
    check("replayed event id ignored", order_status(opener, order_id)["status"] == "collecting")

    confirming = event_body("evt_3", "payment.confirming", order_id)
    post_webhook(confirming, sign(confirming))
    check("status is confirming", order_status(opener, order_id)["status"] == "confirming")

    settled = event_body("evt_4", "payment.settled", order_id)
    check("signed payment.settled accepted", post_webhook(settled, sign(settled)) == 200)
    final = order_status(opener, order_id)
    check("status is paid", final["status"] == "paid")
    check(
        "events listed in order",
        final["events"] == ["payment.received", "payment.settling", "payment.confirming", "payment.settled"],
    )

    _, paid_page = fetch(opener, f"/order/{order_id}")
    check("paid page shows order-paid block", 'id="order-paid"' in paid_page)
    check("paid page says Order confirmed", "Order confirmed" in paid_page)
    check("paid page says Paid 6.00 CASH", "Paid 6.00 CASH" in paid_page)
    check("paid page hides the QR", qr_url not in paid_page and "Payment QR code" not in paid_page)

    after_paid = event_body("evt_5", "payment.failed", order_id)
    post_webhook(after_paid, sign(after_paid))
    check("never moves backwards from paid", order_status(opener, order_id)["status"] == "paid")

    post_form(opener, "/cart/add", {"product": "croissant"})
    _, second_url, _ = post_form(opener, "/checkout")
    second_id = second_url.rsplit("/", 1)[-1]
    expired = event_body("evt_6", "payment.expired", second_id, "pay_fake2", "2.00")
    post_webhook(expired, sign(expired))
    check("expired payment marks order failed", order_status(opener, second_id)["status"] == "failed")
    _, failed_page = fetch(opener, f"/order/{second_id}")
    check("failed page shows order-failed block", 'id="order-failed"' in failed_page and "expired" in failed_page)

    late = event_body("evt_7", "payment.settled", second_id, "pay_fake2", "2.00")
    check("late settled event acknowledged", post_webhook(late, sign(late)) == 200)
    check("a payer who paid after the payment expired still gets the order", order_status(opener, second_id)["status"] == "paid")
    _, late_page = fetch(opener, f"/order/{second_id}")
    check("late paid page shows order-paid block", 'id="order-paid"' in late_page and 'id="order-failed"' not in late_page)

    post_form(opener, "/cart/add", {"product": "croissant"})
    orders_before = len(received_requests)
    submissions = [threading.Thread(target=post_form, args=(opener, "/checkout")) for _ in range(2)]
    for submission in submissions:
        submission.start()
    for submission in submissions:
        submission.join()
    check("submitting the same cart twice creates one payment", len(received_requests) == orders_before + 1)

    post_form(opener, "/cart/add", {"product": "croissant"})
    _, third_url, _ = post_form(opener, "/checkout")
    third_id = third_url.rsplit("/", 1)[-1]
    third_received = event_body("evt_8", "payment.received", third_id, "pay_fake4", "2.00")
    post_webhook(third_received, sign(third_received))
    stale_expired = event_body("evt_9", "payment.expired", third_id, "pay_fake4", "2.00")
    post_webhook(stale_expired, sign(stale_expired))
    check("a late expired event does not undo a payment that has arrived", order_status(opener, third_id)["status"] == "received")

    sidecar_failure["enabled"] = True
    post_form(opener, "/cart/add", {"product": "beans"})
    status, _, error_page = post_form(opener, "/checkout")
    check("sidecar error shows its message", status == 502 and "Amount is too large." in error_page and "Traceback" not in error_page)
    sidecar_failure["enabled"] = False

    post_form(opener, "/cart/add", {"product": "espresso"})
    cart_cookie = next(cookie.value for cookie in jar if cookie.name == "demo_coffee_cart")
    _, cart_page = fetch(opener, "/")
    cart_count = re.search(r'<span id="cart-count">(\d+)</span>', cart_page).group(0)
    request = urllib.request.Request(STORE_URL + "/", headers={"Cookie": f"unrelated[x]=1; demo_coffee_cart={cart_cookie}; path=/x"})
    with urllib.request.urlopen(request, timeout=10) as response:
        check("the cart survives another app's unusual cookies", cart_count in response.read().decode() and cart_count != '<span id="cart-count">0</span>')
    fake_cart = raw_request(b"POST /cart/add HTTP/1.1\r\nHost: localhost\r\nCookie: demo_coffee_cart=" + b"A" * 22 + b"\r\nContent-Length: 16\r\nConnection: close\r\n\r\nproduct=espresso")
    check("a cart id the shop never issued is replaced", b"Set-Cookie: demo_coffee_cart=" in fake_cart)
    check("//host/path is not a path of this shop", raw_request_status(b"GET //evil.test/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n") == 404)

    _, demo = fetch(opener, "/demo")
    banner = "Simulated payer and chain. The shop, sidecar API, payment engine, cheque encryption and webhooks are real."
    check("demo banner is exact", banner in demo)
    check("demo has shop and phone frames", 'id="shop-frame"' in demo and 'id="phone-frame"' in demo)
    check("demo titles frames", 'title="Demo Coffee (sample shop)"' in demo and "title=\"Customer's phone\"" in demo)
    check("demo phone frame points to sidecar", f'src="{SIDECAR_URL}/simulate/app"' in demo)


def check_missing_environment():
    result = subprocess.run(
        [sys.executable, str(STORE_SCRIPT)], env=store_environment(), capture_output=True, text=True, timeout=10
    )
    check(
        "missing required variables fail at startup with a clear message",
        result.returncode != 0 and "SIDECAR_API_KEY" in result.stderr and "WEBHOOK_SECRET" in result.stderr,
    )


def check_real_phone_demo():
    environment = store_environment(PORT=str(STORE_PORT + 10), SIDECAR_URL=SIDECAR_URL, SIDECAR_API_KEY=API_KEY, WEBHOOK_SECRET=WEBHOOK_SECRET)
    process = subprocess.Popen([sys.executable, str(STORE_SCRIPT)], env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        wait_for_port(f"http://localhost:{STORE_PORT + 10}/")
        with urllib.request.urlopen(f"http://localhost:{STORE_PORT + 10}/demo", timeout=10) as response:
            demo = response.read().decode()
        check("demo without SIMULATED_APP has no phone frame", 'id="phone-frame"' not in demo and "real phone" in demo)
    finally:
        process.terminate()
        process.wait(timeout=10)


def main():
    sidecar = ThreadingHTTPServer(("127.0.0.1", SIDECAR_PORT), FakeSidecar)
    sidecar.daemon_threads = True
    threading.Thread(target=sidecar.serve_forever, daemon=True).start()
    environment = store_environment(
        PORT=str(STORE_PORT), SIDECAR_URL=SIDECAR_URL, SIDECAR_API_KEY=API_KEY, WEBHOOK_SECRET=WEBHOOK_SECRET, SIMULATED_APP="1"
    )
    store = subprocess.Popen([sys.executable, str(STORE_SCRIPT)], env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        wait_for_port(STORE_URL + "/")
        run_checks()
        check_missing_environment()
        check_real_phone_demo()
    finally:
        store.terminate()
        store.wait(timeout=10)
        sidecar.shutdown()
        sidecar.server_close()
    if failures:
        print(f"{len(failures)} check(s) failed")
        sys.exit(1)
    print("all checks passed")


if __name__ == "__main__":
    main()
