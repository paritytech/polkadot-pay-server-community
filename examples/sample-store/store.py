# SPDX-License-Identifier: GPL-3.0-or-later
import hashlib
import hmac
import html
import json
import os
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

SHOP_NAME = "Demo Coffee"
CURRENCY = "CASH"
CART_COOKIE = "demo_coffee_cart"
WEBHOOK_TOLERANCE_SECONDS = 300
MAX_BODY_BYTES = 1_000_000
SIMULATED_BANNER = (
    "Simulated payer and chain. The shop, sidecar API, payment engine, "
    "cheque encryption and webhooks are real."
)

PRODUCTS = {
    "espresso": {"name": "Espresso", "description": "Short, dark and strong.", "cents": 250},
    "flat-white": {"name": "Flat white", "description": "Double shot with velvety milk.", "cents": 350},
    "croissant": {"name": "Croissant", "description": "Buttery and baked this morning.", "cents": 200},
    "beans": {"name": "Beans 250g", "description": "Whole beans to grind at home.", "cents": 900},
}

STEPS = [
    ("step-awaiting", "Waiting for payment"),
    ("step-received", "Payment arrived"),
    ("step-collecting", "Collecting"),
    ("step-confirming", "Almost done"),
    ("step-paid", "Paid"),
]

STATUS_RANK = {"awaiting_payment": 0, "received": 1, "collecting": 2, "confirming": 3, "paid": 4}

EVENT_TO_STATUS = {
    "payment.received": "received",
    "payment.settling": "collecting",
    "payment.confirming": "confirming",
    "payment.settled": "paid",
    "payment.failed": "failed",
    "payment.expired": "failed",
    "payment.canceled": "failed",
}

FAILURE_REASONS = {
    "payment.failed": "The payment failed.",
    "payment.expired": "The payment expired before it was paid.",
    "payment.canceled": "The payment was canceled.",
}

STYLE = """
:root { --accent: #d6006f; --accent-soft: #fdeaf3; --ink: #1f1a24; --muted: #625b6b; --line: #e6e1ea; --bg: #faf8fb; --ok: #0f7a3d; --bad: #b3261e; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 16px; line-height: 1.5; }
a { color: var(--accent); }
header.shop { display: flex; align-items: baseline; justify-content: space-between; padding: 20px 32px; background: #fff; border-bottom: 1px solid var(--line); }
header.shop h1 { margin: 0; font-size: 22px; letter-spacing: -0.01em; }
header.shop h1 a { color: var(--ink); text-decoration: none; }
header.shop span { color: var(--muted); font-size: 14px; }
main { max-width: 960px; margin: 0 auto; padding: 28px 32px 48px; }
h2 { margin: 0 0 16px; font-size: 20px; }
.layout { display: grid; grid-template-columns: 1fr 300px; gap: 28px; align-items: start; }
.products { display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; }
.card { background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: 20px; }
.product h3 { margin: 0 0 4px; font-size: 18px; }
.product p { margin: 0 0 16px; color: var(--muted); font-size: 15px; }
.product .row { display: flex; align-items: center; justify-content: space-between; }
.price { font-weight: 650; font-variant-numeric: tabular-nums; }
button, .button { font: inherit; font-weight: 600; border: 0; border-radius: 10px; padding: 10px 18px; background: var(--accent); color: #fff; cursor: pointer; text-decoration: none; display: inline-block; }
button:hover:not(:disabled), .button:hover { background: #b80060; }
button:disabled { background: #cfc8d6; color: #fff; cursor: not-allowed; }
button.wide { width: 100%; padding: 14px 18px; font-size: 17px; }
.cart ul { list-style: none; margin: 0 0 12px; padding: 0; }
.cart li, .lines li { display: flex; justify-content: space-between; gap: 12px; padding: 6px 0; border-bottom: 1px solid var(--line); font-size: 15px; }
.cart .empty { color: var(--muted); margin: 0 0 12px; }
.summary { display: flex; justify-content: space-between; margin: 12px 0 16px; font-weight: 650; }
.summary small { display: block; font-weight: 400; color: var(--muted); }
.order { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; align-items: start; }
.lines { list-style: none; margin: 0 0 12px; padding: 0; }
.total { display: flex; justify-content: space-between; font-weight: 700; font-size: 18px; padding-top: 8px; }
.qr { text-align: center; margin-bottom: 20px; }
.qr img { width: 240px; height: 240px; background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 10px; }
.qr p { margin: 12px 0 0; font-weight: 600; }
.steps { list-style: none; margin: 0; padding: 0; }
.steps li { position: relative; padding: 8px 0 8px 36px; color: var(--muted); }
.steps li::before { content: ""; position: absolute; left: 4px; top: 11px; width: 18px; height: 18px; border-radius: 50%; border: 2px solid var(--line); background: #fff; }
.steps li.done { color: var(--ink); }
.steps li.done::before { background: var(--ok); border-color: var(--ok); }
.steps li.current { color: var(--ink); font-weight: 650; }
.steps li.current::before { border-color: var(--accent); background: var(--accent-soft); animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { box-shadow: 0 0 0 6px var(--accent-soft); } }
.confirmation { grid-column: 1 / -1; text-align: center; padding: 36px 24px; border-radius: 16px; background: #e8f6ee; border: 2px solid var(--ok); color: #0b5c2d; }
.confirmation h2 { font-size: 32px; margin: 0 0 8px; }
.confirmation p { font-size: 20px; margin: 0; }
.failure { grid-column: 1 / -1; padding: 24px; border-radius: 16px; background: #fdecea; border: 2px solid var(--bad); color: var(--bad); }
.failure h2 { margin: 0 0 6px; }
.failure p { margin: 0; }
.error-card { max-width: 560px; margin: 40px auto; }
.error-card h2 { color: var(--bad); }
.error-card pre { white-space: pre-wrap; background: var(--bg); border: 1px solid var(--line); border-radius: 10px; padding: 12px; font: inherit; }
.muted { color: var(--muted); }
.demo { display: flex; flex-direction: column; height: 100vh; }
.demo .banner { padding: 6px 16px; font-size: 13px; background: #1f1a24; color: #fff; text-align: center; }
.demo .panes { display: flex; flex: 1; min-height: 0; }
.demo iframe { border: 0; height: 100%; background: #fff; }
.demo #shop-frame { flex: 1; min-width: 0; }
.demo .phone-pane { width: 400px; flex: none; border-left: 1px solid var(--line); background: #f0ecf3; }
.demo #phone-frame { width: 400px; }
.demo .note { padding: 32px 24px; color: var(--muted); }
@media (max-width: 760px) { .layout, .order, .products { grid-template-columns: 1fr; } main { padding: 20px 16px 40px; } }
"""

ORDER_SCRIPT = """
const root = document.getElementById("order");
const orderId = root.dataset.orderId;
const rank = { awaiting_payment: 0, received: 1, collecting: 2, confirming: 3, paid: 4 };
const stepIds = ["step-awaiting", "step-received", "step-collecting", "step-confirming", "step-paid"];
function paintSteps(status) {
  const index = rank[status];
  stepIds.forEach((id, position) => {
    const element = document.getElementById(id);
    const done = status === "paid" || position < index;
    element.className = done ? "done" : position === index ? "current" : "";
  });
}
async function poll() {
  try {
    const response = await fetch("/order/" + orderId + "/status", { cache: "no-store" });
    const data = await response.json();
    if (data.status === "paid" || data.status === "failed") {
      window.location.reload();
      return;
    }
    paintSteps(data.status);
  } catch (error) {
    console.warn("status poll failed", error);
  }
  window.setTimeout(poll, 1000);
}
window.setTimeout(poll, 1000);
"""


class Config:
    def __init__(self):
        missing = [name for name in ("SIDECAR_API_KEY", "WEBHOOK_SECRET") if not os.environ.get(name)]
        if missing:
            sys.exit("Missing required environment variable(s): " + ", ".join(missing) + ". See README.md.")
        self.port = int(os.environ.get("PORT", "8800"))
        self.sidecar_url = os.environ.get("SIDECAR_URL", "http://localhost:8790").rstrip("/")
        self.api_key = os.environ["SIDECAR_API_KEY"]
        self.webhook_secret = os.environ["WEBHOOK_SECRET"]
        self.simulated_app = os.environ.get("SIMULATED_APP") == "1"


class SidecarError(Exception):
    pass


class Store:
    def __init__(self, config):
        self.config = config
        self.lock = threading.Lock()
        self.orders = {}
        self.carts = {}
        self.seen_event_ids = set()

    def cart_lines(self, cart_id):
        cart = self.carts.get(cart_id, {})
        return [(product_id, quantity) for product_id, quantity in cart.items() if quantity > 0]

    def add_to_cart(self, cart_id, product_id):
        with self.lock:
            cart = self.carts.setdefault(cart_id, {})
            cart[product_id] = cart.get(product_id, 0) + 1

    def create_order(self, cart_id):
        with self.lock:
            lines = self.cart_lines(cart_id)
        if not lines:
            raise SidecarError("The cart is empty.")
        order_lines = [
            {"product": PRODUCTS[product_id]["name"], "quantity": quantity, "cents": PRODUCTS[product_id]["cents"] * quantity}
            for product_id, quantity in lines
        ]
        order = {
            "id": "order-" + secrets.token_hex(3),
            "lines": order_lines,
            "total_cents": sum(line["cents"] for line in order_lines),
            "status": "awaiting_payment",
            "events": [],
            "failure_reason": None,
            "payment_id": None,
            "qr_url": None,
            "deeplink": None,
        }
        payment = self.create_payment(order)
        order["payment_id"] = payment["id"]
        order["qr_url"] = payment["qr"]["svg"]
        order["deeplink"] = payment["qr"]["deeplink"]
        with self.lock:
            self.orders[order["id"]] = order
            self.carts[cart_id] = {}
        return order

    def create_payment(self, order):
        body = json.dumps(
            {
                "amount": format_cents(order["total_cents"]),
                "display_name": SHOP_NAME,
                "reference": order["id"],
            }
        ).encode()
        request = urllib.request.Request(
            self.config.sidecar_url + "/v1/payments",
            data=body,
            method="POST",
            headers={
                "Authorization": "Bearer " + self.config.api_key,
                "Content-Type": "application/json",
                "Idempotency-Key": order["id"],
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise SidecarError(sidecar_error_message(error)) from error
        except (urllib.error.URLError, OSError, ValueError) as error:
            raise SidecarError("Could not reach the sidecar at " + self.config.sidecar_url + ": " + str(error)) from error

    def apply_webhook(self, event):
        event_id = event.get("id")
        event_type = event.get("type")
        payment = (event.get("data") or {}).get("object") or {}
        reference = payment.get("reference")
        with self.lock:
            if not isinstance(event_id, str) or event_id in self.seen_event_ids:
                return "duplicate"
            order = self.orders.get(reference)
            if order is None:
                return "unknown reference"
            self.seen_event_ids.add(event_id)
            new_status = EVENT_TO_STATUS.get(event_type)
            if new_status is None:
                return "ignored type"
            order["events"].append(event_type)
            if order["status"] in ("paid", "failed"):
                return "terminal"
            if new_status == "failed":
                order["status"] = "failed"
                order["failure_reason"] = payment.get("last_error") or FAILURE_REASONS[event_type]
                return "applied"
            if STATUS_RANK[new_status] > STATUS_RANK[order["status"]]:
                order["status"] = new_status
            return "applied"

    def snapshot(self, order_id):
        with self.lock:
            order = self.orders.get(order_id)
            if order is None:
                return None
            return {**order, "lines": list(order["lines"]), "events": list(order["events"])}


def format_cents(cents):
    return f"{cents // 100}.{cents % 100:02d}"


def sidecar_error_message(error):
    raw = error.read().decode("utf-8", "replace")
    try:
        message = json.loads(raw)["error"]["message"]
    except (ValueError, KeyError, TypeError):
        message = raw.strip() or error.reason
    return f"Sidecar answered {error.code}: {message}"


def verify_signature(secret, raw_body, header, now):
    if not header:
        return False
    try:
        parts = dict(item.strip().split("=", 1) for item in header.split(","))
        timestamp = int(parts["t"])
        signature = parts["v1"]
    except (ValueError, KeyError):
        return False
    if abs(now - timestamp) > WEBHOOK_TOLERANCE_SECONDS:
        return False
    expected = hmac.new(secret.encode(), str(timestamp).encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature)


def escape(value):
    return html.escape(str(value), quote=True)


def page(title, body, script=""):
    script_tag = f"<script>{script}</script>" if script else ""
    return (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
        f"<title>{escape(title)}</title><style>{STYLE}</style></head><body>{body}{script_tag}</body></html>"
    )


def shop_header():
    return (
        f"<header class=\"shop\"><h1><a href=\"/\">{escape(SHOP_NAME)}</a></h1>"
        "<span>Sample shop for Polkadot Pay</span></header>"
    )


def render_menu(store, cart_id):
    cards = []
    for product_id, product in PRODUCTS.items():
        cards.append(
            "<form class=\"card product\" method=\"post\" action=\"/cart/add\">"
            f"<h3>{escape(product['name'])}</h3><p>{escape(product['description'])}</p>"
            "<div class=\"row\">"
            f"<span class=\"price\">{format_cents(product['cents'])} {CURRENCY}</span>"
            f"<input type=\"hidden\" name=\"product\" value=\"{escape(product_id)}\">"
            f"<button type=\"submit\" id=\"add-{escape(product_id)}\">Add</button>"
            "</div></form>"
        )
    lines = store.cart_lines(cart_id)
    count = sum(quantity for _, quantity in lines)
    total = sum(PRODUCTS[product_id]["cents"] * quantity for product_id, quantity in lines)
    if lines:
        items = "".join(
            f"<li><span>{quantity} &times; {escape(PRODUCTS[product_id]['name'])}</span>"
            f"<span>{format_cents(PRODUCTS[product_id]['cents'] * quantity)}</span></li>"
            for product_id, quantity in lines
        )
        item_list = f"<ul>{items}</ul>"
    else:
        item_list = "<p class=\"empty\">Your cart is empty.</p>"
    disabled = "" if lines else " disabled"
    cart = (
        "<aside class=\"card cart\" id=\"cart\"><h2>Your cart</h2>"
        f"{item_list}"
        "<div class=\"summary\"><span>"
        f"<span id=\"cart-count\">{count}</span> item{'' if count == 1 else 's'}</span>"
        f"<span id=\"cart-total\">{format_cents(total)} {CURRENCY}</span></div>"
        "<form method=\"post\" action=\"/checkout\">"
        f"<button type=\"submit\" class=\"wide\" id=\"checkout-button\"{disabled}>Checkout</button></form></aside>"
    )
    body = (
        shop_header()
        + "<main><div class=\"layout\"><section><h2>Menu</h2><div class=\"products\">"
        + "".join(cards)
        + "</div></section>"
        + cart
        + "</div></main>"
    )
    return page(SHOP_NAME, body)


def render_order(order):
    status = order["status"]
    lines = "".join(
        f"<li><span>{line['quantity']} &times; {escape(line['product'])}</span><span>{format_cents(line['cents'])}</span></li>"
        for line in order["lines"]
    )
    total = format_cents(order["total_cents"])
    summary = (
        f"<div class=\"card\"><h2>Order {escape(order['id'])}</h2><ul class=\"lines\">{lines}</ul>"
        f"<div class=\"total\"><span>Total</span><span>{total} {CURRENCY}</span></div></div>"
    )
    banner = ""
    qr = ""
    steps = ""
    if status == "paid":
        banner = (
            "<div class=\"confirmation\" id=\"order-paid\"><h2>Order confirmed</h2>"
            f"<p>Paid {total} {CURRENCY}</p></div>"
        )
    elif status == "failed":
        banner = (
            "<div class=\"failure\" id=\"order-failed\"><h2>Payment not completed</h2>"
            f"<p>{escape(order['failure_reason'])}</p></div>"
        )
    else:
        qr = (
            "<div class=\"qr\" id=\"qr\">"
            f"<img src=\"{escape(order['qr_url'])}\" alt=\"Payment QR code\">"
            "<p>Scan with the Polkadot App</p></div>"
        )
    if status != "failed":
        index = STATUS_RANK[status]
        items = "".join(
            f"<li id=\"{step_id}\" class=\"{'done' if status == 'paid' or position < index else 'current' if position == index else ''}\">{escape(label)}</li>"
            for position, (step_id, label) in enumerate(STEPS)
        )
        steps = f"<ol class=\"steps\" id=\"steps\">{items}</ol>"
    right = f"<div class=\"card\">{qr}{steps}</div>" if (qr or steps) else ""
    script = ORDER_SCRIPT if status not in ("paid", "failed") else ""
    body = (
        shop_header()
        + f"<main><div class=\"order\" id=\"order\" data-order-id=\"{escape(order['id'])}\">{banner}{summary}{right}</div></main>"
    )
    return page(f"{SHOP_NAME} order {order['id']}", body, script)


def render_error(message):
    body = (
        shop_header()
        + "<main><div class=\"card error-card\"><h2>Could not start the payment</h2>"
        f"<pre>{escape(message)}</pre><p><a href=\"/\">Back to the menu</a></p></div></main>"
    )
    return page(f"{SHOP_NAME} error", body)


def render_not_found():
    body = shop_header() + "<main><div class=\"card error-card\"><h2>Not found</h2><p><a href=\"/\">Back to the menu</a></p></div></main>"
    return page(f"{SHOP_NAME} not found", body)


def render_demo(config):
    if config.simulated_app:
        banner = SIMULATED_BANNER
        phone = (
            "<iframe id=\"phone-frame\" title=\"Customer's phone\" "
            f"src=\"{escape(config.sidecar_url)}/simulate/app\"></iframe>"
        )
    else:
        banner = "Scan the QR code with a real phone running the Polkadot App."
        phone = "<div class=\"note\" id=\"phone-note\">Scan the QR code with a real phone running the Polkadot App.</div>"
    body = (
        "<div class=\"demo\">"
        f"<div class=\"banner\" id=\"demo-banner\">{escape(banner)}</div>"
        "<div class=\"panes\">"
        "<iframe id=\"shop-frame\" title=\"Demo Coffee (sample shop)\" src=\"/\"></iframe>"
        f"<div class=\"phone-pane\">{phone}</div>"
        "</div></div>"
    )
    return page(f"{SHOP_NAME} demo", body)


def make_handler(store):
    config = store.config

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "DemoCoffee"

        def log_message(self, format, *args):
            print(f"[store] {self.address_string()} {format % args}", flush=True)

        def cart_id(self):
            header = self.headers.get("Cookie")
            if header:
                jar = cookies.SimpleCookie()
                try:
                    jar.load(header)
                except cookies.CookieError:
                    return None
                morsel = jar.get(CART_COOKIE)
                if morsel:
                    return morsel.value
            return None

        def send_body(self, status, content_type, payload, extra_headers=()):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            for name, value in extra_headers:
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(payload)

        def send_html(self, status, markup, extra_headers=()):
            self.send_body(status, "text/html; charset=utf-8", markup.encode(), extra_headers)

        def send_json(self, status, value):
            self.send_body(status, "application/json", json.dumps(value).encode())

        def redirect(self, location, extra_headers=()):
            self.send_response(303)
            self.send_header("Location", location)
            self.send_header("Content-Length", "0")
            for name, value in extra_headers:
                self.send_header(name, value)
            self.end_headers()

        def read_body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY_BYTES:
                raise ValueError("body too large")
            return self.rfile.read(length)

        def ensure_cart(self):
            cart_id = self.cart_id()
            if cart_id:
                return cart_id, ()
            cart_id = secrets.token_urlsafe(16)
            cookie = f"{CART_COOKIE}={cart_id}; Path=/; HttpOnly; SameSite=Lax"
            return cart_id, (("Set-Cookie", cookie),)

        def do_GET(self):
            path = urlparse(self.path).path
            if path == "/":
                cart_id = self.cart_id() or ""
                self.send_html(200, render_menu(store, cart_id))
            elif path == "/demo":
                self.send_html(200, render_demo(config))
            elif path.startswith("/order/"):
                self.get_order(path[len("/order/"):])
            else:
                self.send_html(404, render_not_found())

        def get_order(self, rest):
            if rest.endswith("/status"):
                order = store.snapshot(rest[: -len("/status")])
                if order is None:
                    self.send_json(404, {"error": "unknown order"})
                else:
                    self.send_json(200, {"status": order["status"], "events": order["events"]})
                return
            order = store.snapshot(rest)
            if order is None:
                self.send_html(404, render_not_found())
            else:
                self.send_html(200, render_order(order))

        def do_POST(self):
            path = urlparse(self.path).path
            try:
                raw = self.read_body()
            except ValueError:
                self.send_json(413, {"error": "body too large"})
                return
            if path == "/cart/add":
                self.post_cart_add(raw)
            elif path == "/checkout":
                self.post_checkout()
            elif path == "/webhooks/polkadot-pay":
                self.post_webhook(raw)
            else:
                self.send_html(404, render_not_found())

        def post_cart_add(self, raw):
            product_id = parse_qs(raw.decode("utf-8", "replace")).get("product", [""])[0]
            cart_id, headers = self.ensure_cart()
            if product_id not in PRODUCTS:
                self.send_html(400, render_error("Unknown product."), headers)
                return
            store.add_to_cart(cart_id, product_id)
            self.redirect("/", headers)

        def post_checkout(self):
            cart_id = self.cart_id()
            try:
                order = store.create_order(cart_id or "")
            except SidecarError as error:
                print(f"[store] checkout failed: {error}", flush=True)
                self.send_html(502, render_error(str(error)))
                return
            print(f"[store] {order['id']} created, payment {order['payment_id']}, awaiting webhooks", flush=True)
            self.redirect("/order/" + order["id"])

        def post_webhook(self, raw):
            header = self.headers.get("payment-processor-signature")
            if not verify_signature(config.webhook_secret, raw, header, time.time()):
                print("[store] webhook rejected: bad or missing signature, or stale timestamp", flush=True)
                self.send_json(400, {"error": "invalid signature"})
                return
            try:
                event = json.loads(raw)
            except ValueError:
                self.send_json(400, {"error": "invalid json"})
                return
            if not isinstance(event, dict):
                self.send_json(400, {"error": "invalid event"})
                return
            outcome = store.apply_webhook(event)
            print(f"[store] webhook {event.get('id')} {event.get('type')}: {outcome}", flush=True)
            self.send_json(200, {"ok": True})

    return Handler


def main():
    config = Config()
    store = Store(config)
    server = ThreadingHTTPServer(("127.0.0.1", config.port), make_handler(store))
    server.daemon_threads = True
    mode = "simulated phone shown in /demo" if config.simulated_app else "real phone expected"
    print(f"[store] {SHOP_NAME} on http://localhost:{config.port} (sidecar {config.sidecar_url}, {mode})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
