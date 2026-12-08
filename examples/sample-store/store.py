# SPDX-License-Identifier: GPL-3.0-or-later
import hashlib
import hmac
import html
import json
import os
import pathlib
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

SHOP_NAME = "Demo Coffee"
CURRENCY = "CASH"
CART_COOKIE = "demo_coffee_cart"
CART_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{16,64}")
WEBHOOK_TOLERANCE_SECONDS = 300
MAX_BODY_BYTES = 1_000_000
SIMULATED_BANNER = (
    "Simulated payer and chain. The shop, sidecar API, payment engine, "
    "cheque encryption and webhooks are real."
)

PICKUP_ADDRESS = "14 Harbour Lane"
OPENING_HOURS = "7:30 to 18:00"
DEFAULT_CUSTOMER_NAME = "Guest"
STATIC_DIRECTORY = pathlib.Path(__file__).resolve().parent / "static"
STATIC_FILES = frozenset(entry.name for entry in STATIC_DIRECTORY.glob("*.jpg"))

CATEGORIES = [
    ("coffee", "Coffee", "Pulled on our house espresso. Oat or whole milk, same price."),
    ("bakery", "Bakery", "Baked every morning. When it is gone, it is gone."),
    ("beans", "Beans", "Roasted on Tuesdays, rested, then bagged."),
]

PRODUCTS = {
    "espresso": {"name": "Espresso", "description": "Double shot, dark chocolate and orange peel.", "cents": 250, "category": "coffee", "badge": None},
    "flat-white": {"name": "Flat white", "description": "Double shot with silky steamed milk.", "cents": 350, "category": "coffee", "badge": "Most ordered"},
    "cappuccino": {"name": "Cappuccino", "description": "Thick foam, dusted with cocoa.", "cents": 350, "category": "coffee", "badge": None},
    "cortado": {"name": "Cortado", "description": "Equal parts espresso and warm milk.", "cents": 320, "category": "coffee", "badge": None},
    "iced-latte": {"name": "Iced latte", "description": "Espresso over ice and cold milk.", "cents": 400, "category": "coffee", "badge": None},
    "croissant": {"name": "Butter croissant", "description": "Laminated for three days, baked at six.", "cents": 200, "category": "bakery", "badge": None},
    "pain-au-chocolat": {"name": "Pain au chocolat", "description": "Two batons of dark chocolate.", "cents": 240, "category": "bakery", "badge": None},
    "cinnamon-bun": {"name": "Cinnamon bun", "description": "Brown butter, cardamom, pearl sugar.", "cents": 280, "category": "bakery", "badge": "New"},
    "banana-bread": {"name": "Banana bread", "description": "With peanut and a little sea salt.", "cents": 260, "category": "bakery", "badge": None},
    "beans": {"name": "House blend, 250 g", "description": "Whole beans. Brazil and Ethiopia, medium roast.", "cents": 900, "category": "beans", "badge": None},
}

try:
    PRICE_DIVISOR = int(os.environ.get("PRICE_DIVISOR", "1"))
except ValueError:
    sys.exit("PRICE_DIVISOR must be a whole number, 1 or more.")
if PRICE_DIVISOR < 1:
    sys.exit("PRICE_DIVISOR must be 1 or more.")
for product in PRODUCTS.values():
    product["cents"] = max(1, product["cents"] // PRICE_DIVISOR)

PICKUP_OPTIONS = [
    ("asap", "As soon as possible (about 10 minutes)"),
    ("20", "In 20 minutes"),
    ("40", "In 40 minutes"),
]

STEPS = [
    ("step-awaiting", "Waiting for payment"),
    ("step-received", "Payment arrived"),
    ("step-collecting", "Collecting"),
    ("step-confirming", "Almost done"),
    ("step-paid", "Paid"),
]

STATUS_RANK = {"awaiting_payment": 0, "received": 1, "collecting": 2, "confirming": 3, "paid": 4}

# The sidecar still accepts a cheque for an expired or canceled payment for 48 hours, so a payer who is late can end up
# with a settled payment after the shop already gave up on the order.
LATE_PAYMENT_AFTER = ("payment.expired", "payment.canceled")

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
:root { --bg: #f6f1e8; --paper: #fffdf8; --ink: #1f1814; --muted: #6d6157; --line: #e6dccd; --accent: #b4441e; --accent-dark: #8f3314; --accent-soft: #f6e4d8; --ok: #1f6b45; --ok-soft: #e6f2ea; --bad: #a3271c; --pay: #e6007a; --display: "Fraunces", "Iowan Old Style", "Palatino Linotype", "Noto Serif", Georgia, serif; --body: "Figtree", "Avenir Next", "Segoe UI", "Noto Sans", system-ui, sans-serif; }
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: 96px; }
body { margin: 0; background: var(--bg); color: var(--ink); font-family: var(--body); font-size: 16px; line-height: 1.5; -webkit-font-smoothing: antialiased; }
a { color: inherit; }
h1, h2, h3 { font-family: var(--display); font-weight: 600; letter-spacing: -0.01em; margin: 0; }
.announce { background: var(--ink); color: #f3e9dc; font-size: 13px; text-align: center; padding: 7px 16px; letter-spacing: 0.01em; }
.announce strong { color: #fff; font-weight: 600; }
.topbar { position: sticky; top: 0; z-index: 20; background: rgba(255, 253, 248, 0.94); backdrop-filter: blur(8px); border-bottom: 1px solid var(--line); }
.topbar .inner { max-width: 1160px; margin: 0 auto; padding: 14px 28px; display: flex; align-items: center; gap: 28px; }
.brand { display: flex; align-items: center; gap: 10px; text-decoration: none; }
.brand svg { width: 34px; height: 34px; flex: none; }
.brand .word { font-family: var(--display); font-size: 22px; font-weight: 650; line-height: 1; }
.brand .word small { display: block; font-family: var(--body); font-size: 10.5px; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: var(--muted); margin-top: 3px; }
.topbar nav { display: flex; gap: 22px; margin-left: 8px; font-size: 15px; font-weight: 500; }
.topbar nav a { text-decoration: none; color: var(--muted); }
.topbar nav a:hover { color: var(--ink); }
.topbar .spacer { flex: 1; }
.bag { display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border: 1px solid var(--line); border-radius: 999px; background: var(--paper); text-decoration: none; font-weight: 600; font-size: 14px; }
.bag svg { width: 18px; height: 18px; }
.bag .count { min-width: 22px; height: 22px; padding: 0 6px; border-radius: 999px; background: var(--accent); color: #fff; font-size: 12.5px; display: inline-flex; align-items: center; justify-content: center; }
.hero { position: relative; max-width: 1160px; margin: 20px auto 0; padding: 0 28px; }
.hero .frame { position: relative; overflow: hidden; border-radius: 22px; min-height: 250px; display: flex; align-items: flex-end; background: #2a1d15 url("/static/hero.jpg") center 55% / cover; }
.hero .frame::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, rgba(24, 15, 10, 0.86) 0%, rgba(24, 15, 10, 0.55) 46%, rgba(24, 15, 10, 0.05) 100%); }
.hero .copy { position: relative; z-index: 1; padding: 30px 34px; max-width: 520px; color: #fdf6ec; }
.hero .eyebrow { font-size: 12px; font-weight: 600; letter-spacing: 0.18em; text-transform: uppercase; color: #f0c9a8; margin: 0 0 10px; }
.hero h1 { font-size: 40px; line-height: 1.04; font-weight: 600; margin: 0 0 10px; }
.hero h1 em { font-style: italic; font-weight: 500; color: #f6c9a4; }
.hero p { margin: 0 0 18px; font-size: 16px; color: #eadfd2; max-width: 420px; }
.hero .cta { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.chips { display: flex; gap: 8px; flex-wrap: wrap; }
.chip { font-size: 12.5px; font-weight: 600; padding: 5px 11px; border-radius: 999px; background: rgba(255, 255, 255, 0.14); color: #fdf6ec; border: 1px solid rgba(255, 255, 255, 0.22); }
.chip .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #6fdc9b; margin-right: 6px; }
main { max-width: 1160px; margin: 0 auto; padding: 30px 28px 56px; }
.layout { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 32px; align-items: start; }
.category { margin-bottom: 34px; }
.category header { display: flex; align-items: baseline; gap: 14px; margin-bottom: 16px; border-bottom: 1px solid var(--line); padding-bottom: 10px; }
.category h2 { font-size: 27px; }
.category header p { margin: 0; color: var(--muted); font-size: 14.5px; }
.products { display: grid; grid-template-columns: repeat(auto-fill, minmax(205px, 1fr)); gap: 18px; }
.product { background: var(--paper); border: 1px solid var(--line); border-radius: 16px; overflow: hidden; display: flex; flex-direction: column; margin: 0; transition: transform 0.16s ease, box-shadow 0.16s ease; }
.product:hover { transform: translateY(-2px); box-shadow: 0 10px 26px rgba(63, 38, 20, 0.1); }
.product .photo { position: relative; aspect-ratio: 4 / 3; background: #e9dfd0; }
.product .photo img { width: 100%; height: 100%; object-fit: cover; display: block; }
.badge { position: absolute; left: 10px; top: 10px; font-size: 11.5px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; padding: 4px 9px; border-radius: 999px; background: var(--paper); color: var(--accent-dark); }
.product .info { padding: 14px 16px 16px; display: flex; flex-direction: column; gap: 4px; flex: 1; }
.product h3 { font-size: 19px; }
.product p { margin: 0; color: var(--muted); font-size: 14px; flex: 1; }
.product .row { display: flex; align-items: center; justify-content: space-between; margin-top: 12px; }
.price { font-weight: 650; font-variant-numeric: tabular-nums; }
.price small { font-weight: 600; font-size: 11.5px; letter-spacing: 0.06em; color: var(--muted); margin-left: 3px; }
button, .button { font: inherit; font-weight: 650; border: 0; border-radius: 999px; padding: 9px 18px; background: var(--accent); color: #fff; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 8px; transition: background 0.15s ease, transform 0.1s ease; }
button:hover:not(:disabled), .button:hover { background: var(--accent-dark); }
button:active:not(:disabled) { transform: scale(0.97); }
button:disabled { background: #d9cfc2; color: #fff; cursor: not-allowed; }
button.light, .button.light { background: #fff; color: var(--ink); }
button.light:hover:not(:disabled), .button.light:hover { background: #f3e9dc; }
button.add { padding: 7px 15px; font-size: 14.5px; }
button.wide { width: 100%; padding: 14px 18px; font-size: 16.5px; }
button.ghost { background: transparent; color: var(--muted); border: 1px solid var(--line); width: 26px; height: 26px; padding: 0; font-size: 16px; line-height: 1; }
button.ghost:hover:not(:disabled) { background: var(--accent-soft); color: var(--accent-dark); }
.panel { background: var(--paper); border: 1px solid var(--line); border-radius: 18px; padding: 22px; }
.cart { position: sticky; top: 92px; }
.cart h2 { font-size: 23px; margin-bottom: 4px; }
.cart .pickup { color: var(--muted); font-size: 13.5px; margin: 0 0 14px; }
.cart ul, .lines { list-style: none; margin: 0; padding: 0; }
.cart li, .lines li { display: grid; grid-template-columns: 44px minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 10px 0; border-top: 1px solid var(--line); font-size: 14.5px; }
.cart li img, .lines li img { width: 44px; height: 44px; border-radius: 10px; object-fit: cover; display: block; }
.cart li .name, .lines li .name { font-weight: 600; line-height: 1.25; }
.cart li .qty, .lines li .qty { color: var(--muted); font-size: 13px; display: flex; align-items: center; gap: 8px; margin-top: 2px; }
.cart li .qty form { margin: 0; }
.cart li .amount, .lines li .amount { font-variant-numeric: tabular-nums; font-weight: 600; }
.cart .empty { color: var(--muted); margin: 0; padding: 22px 0 10px; border-top: 1px solid var(--line); text-align: center; font-size: 14.5px; }
.cart .empty svg { display: block; width: 38px; height: 38px; margin: 0 auto 8px; opacity: 0.55; }
.summary { display: flex; justify-content: space-between; align-items: baseline; margin: 6px 0 16px; padding-top: 14px; border-top: 1px solid var(--line); font-weight: 650; }
.summary .count { color: var(--muted); font-weight: 500; font-size: 14px; }
.summary .sum { font-size: 19px; font-variant-numeric: tabular-nums; }
.paywith { display: flex; align-items: center; justify-content: center; gap: 7px; margin: 12px 0 0; font-size: 12.5px; color: var(--muted); }
.paymark { display: inline-block; width: 14px; height: 14px; border-radius: 50%; background: var(--pay); box-shadow: inset 0 0 0 3px #fff, 0 0 0 1.5px var(--pay); flex: none; }
.cart.flash { animation: flash 0.7s ease; }
@keyframes flash { 0% { box-shadow: 0 0 0 0 rgba(180, 68, 30, 0.35); } 100% { box-shadow: 0 0 0 14px rgba(180, 68, 30, 0); } }
.story { margin-top: 8px; display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 18px; }
.story div { border-top: 2px solid var(--ink); padding-top: 12px; }
.story h3 { font-size: 18px; margin-bottom: 4px; }
.story p { margin: 0; color: var(--muted); font-size: 14px; }
footer.site { border-top: 1px solid var(--line); background: var(--paper); }
footer.site .inner { max-width: 1160px; margin: 0 auto; padding: 26px 28px 34px; display: flex; gap: 40px; flex-wrap: wrap; font-size: 14px; color: var(--muted); }
footer.site h4 { margin: 0 0 6px; font-family: var(--body); font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--ink); }
footer.site p { margin: 0; }
footer.site .legal { flex-basis: 100%; font-size: 12.5px; border-top: 1px solid var(--line); padding-top: 14px; }
.narrow { max-width: 1000px; margin: 0 auto; }
.crumbs { display: flex; gap: 10px; align-items: center; font-size: 13.5px; color: var(--muted); margin-bottom: 18px; }
.crumbs .on { color: var(--ink); font-weight: 650; }
.crumbs i { width: 18px; height: 1px; background: var(--line); display: inline-block; }
.page-title { font-size: 34px; margin-bottom: 18px; }
.checkout { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 28px; align-items: start; }
.checkout fieldset { border: 0; margin: 0 0 22px; padding: 0; }
.checkout legend { font-family: var(--display); font-size: 21px; font-weight: 600; padding: 0; margin-bottom: 12px; }
.field { display: block; margin-bottom: 14px; }
.field span { display: block; font-size: 13.5px; font-weight: 600; margin-bottom: 6px; }
.field input, .field select { width: 100%; font: inherit; padding: 11px 13px; border: 1px solid var(--line); border-radius: 12px; background: #fff; color: var(--ink); }
.field input:focus, .field select:focus { outline: 2px solid var(--accent); outline-offset: 1px; border-color: var(--accent); }
.method { display: flex; align-items: center; gap: 12px; padding: 14px 16px; border: 1px solid var(--line); border-radius: 14px; background: #fff; margin-bottom: 10px; }
.method.selected { border-color: var(--ink); box-shadow: inset 0 0 0 1px var(--ink); }
.method.off { opacity: 0.55; }
.method input { accent-color: var(--ink); width: 17px; height: 17px; margin: 0; }
.method .label { flex: 1; }
.method .label strong { display: block; }
.method .label small { color: var(--muted); font-size: 13px; }
.method .tag { font-size: 11.5px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); }
.method .paymark { width: 22px; height: 22px; box-shadow: inset 0 0 0 5px #fff, 0 0 0 2px var(--pay); }
.totals { margin: 12px 0 0; padding: 12px 0 0; border-top: 1px solid var(--line); }
.totals div { display: flex; justify-content: space-between; font-size: 14.5px; color: var(--muted); padding: 3px 0; }
.totals .grand { color: var(--ink); font-weight: 700; font-size: 19px; padding-top: 10px; margin-top: 8px; border-top: 1px solid var(--line); font-variant-numeric: tabular-nums; }
.fine { font-size: 12.5px; color: var(--muted); margin: 12px 0 0; text-align: center; }
.order { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 20px 28px; align-items: start; }
.pay { text-align: center; }
.pay .amount-due { font-family: var(--display); font-size: 38px; font-weight: 600; line-height: 1; margin: 4px 0 2px; font-variant-numeric: tabular-nums; }
.pay .amount-due small { font-family: var(--body); font-size: 14px; font-weight: 700; letter-spacing: 0.08em; color: var(--muted); margin-left: 6px; }
.pay .due-label { font-size: 12px; font-weight: 700; letter-spacing: 0.16em; text-transform: uppercase; color: var(--muted); margin: 0; }
.qr { margin: 14px auto 12px; width: 216px; }
.qr img { width: 216px; height: 216px; background: #fff; border: 1px solid var(--line); border-radius: 18px; padding: 12px; display: block; }
.pay .scan { margin: 0; font-weight: 650; font-size: 17px; }
.pay .hint { margin: 4px 0 0; color: var(--muted); font-size: 14px; }
.pay .hint a { color: var(--accent-dark); font-weight: 600; }
.pay .expires { font-size: 13px; color: var(--muted); margin: 12px 0 0; font-variant-numeric: tabular-nums; }
.progress { grid-column: 1 / -1; padding: 18px 22px 16px; }
.steps { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px; text-align: center; }
.steps li { position: relative; padding-top: 26px; color: var(--muted); font-size: 13.5px; line-height: 1.25; }
.steps li::before { content: ""; position: absolute; left: 50%; top: 0; width: 16px; height: 16px; margin-left: -8px; border-radius: 50%; border: 2px solid var(--line); background: #fff; z-index: 1; }
.steps li::after { content: ""; position: absolute; top: 7px; left: -50%; width: 100%; height: 2px; background: var(--line); }
.steps li:first-child::after { display: none; }
.steps li.done { color: var(--ink); }
.steps li.done::before { background: var(--ok); border-color: var(--ok); }
.steps li.done::after, .steps li.current::after { background: var(--ok); }
.steps li.current { color: var(--ink); font-weight: 700; }
.steps li.current::before { border-color: var(--accent); background: var(--accent-soft); animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { box-shadow: 0 0 0 7px rgba(180, 68, 30, 0.16); } }
.receipt h2 { font-size: 21px; margin-bottom: 2px; }
.receipt .meta { color: var(--muted); font-size: 13.5px; margin: 0 0 10px; }
.receipt .pickup-box { margin-top: 14px; padding: 12px 14px; border-radius: 12px; background: var(--bg); font-size: 14px; }
.receipt .pickup-box strong { display: block; }
.confirmation { grid-column: 1 / -1; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 22px; align-items: center; padding: 26px 30px; border-radius: 20px; background: var(--ok-soft); border: 1px solid #b9dcc6; color: #134a2f; }
.confirmation .tick { width: 58px; height: 58px; border-radius: 50%; background: var(--ok); color: #fff; display: flex; align-items: center; justify-content: center; }
.confirmation .tick svg { width: 30px; height: 30px; }
.confirmation h2 { font-size: 31px; margin: 0 0 2px; color: #0f3f27; }
.confirmation p { margin: 0; font-size: 16px; }
.confirmation .code { text-align: center; padding: 10px 18px; border-radius: 14px; background: #fff; border: 1px dashed #8fc3a4; }
.confirmation .code small { display: block; font-size: 11px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; color: var(--muted); }
.confirmation .code strong { font-family: var(--display); font-size: 30px; line-height: 1.1; color: var(--ink); }
.failure { grid-column: 1 / -1; padding: 22px 26px; border-radius: 18px; background: #fbeae7; border: 1px solid #e8b9b2; color: var(--bad); }
.failure h2 { margin: 0 0 4px; font-size: 24px; }
.failure p { margin: 0 0 12px; }
.next { margin: 14px 0 0; padding: 0 0 0 18px; color: var(--muted); font-size: 14.5px; }
.next li { margin-bottom: 4px; }
.error-card { max-width: 560px; margin: 40px auto; }
.error-card h2 { color: var(--bad); margin-bottom: 10px; }
.error-card pre { white-space: pre-wrap; background: var(--bg); border: 1px solid var(--line); border-radius: 10px; padding: 12px; font: inherit; }
.muted { color: var(--muted); }
.demo { display: flex; flex-direction: column; height: 100vh; }
.demo .banner { padding: 6px 16px; font-size: 13px; background: #1f1814; color: #fff; text-align: center; }
.demo .panes { display: flex; flex: 1; min-height: 0; }
.demo iframe { border: 0; height: 100%; background: #fff; }
.demo #shop-frame { flex: 1; min-width: 0; }
.demo .phone-pane { width: 400px; flex: none; border-left: 1px solid var(--line); background: #ebe4d9; }
.demo #phone-frame { width: 400px; }
.demo .note { padding: 32px 24px; color: var(--muted); }
@media (max-width: 820px) { .layout, .order, .checkout { grid-template-columns: 1fr; } .topbar nav { display: none; } .hero h1 { font-size: 32px; } .story { grid-template-columns: 1fr; } .cart { position: static; } .confirmation { grid-template-columns: 1fr; text-align: center; justify-items: center; } }
"""

FONT_LINKS = (
    "<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\">"
    "<link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin>"
    "<link rel=\"stylesheet\" href=\"https://fonts.googleapis.com/css2?"
    "family=Figtree:wght@400;500;600;700&family=Fraunces:ital,opsz,wght@0,9..144,500..700;1,9..144,500&display=swap\">"
)

BRAND_MARK = (
    "<svg viewBox=\"0 0 40 40\" aria-hidden=\"true\"><circle cx=\"20\" cy=\"20\" r=\"20\" fill=\"#1f1814\"/>"
    "<path d=\"M20 8c-6 0-10.5 5.3-10.5 12S14 32 20 32s10.5-5.3 10.5-12S26 8 20 8z\" fill=\"#b4441e\"/>"
    "<path d=\"M22.5 9c-5 4-1 8-3.5 11.5S17 28 18.5 31.5\" fill=\"none\" stroke=\"#fffdf8\" stroke-width=\"1.9\" stroke-linecap=\"round\"/></svg>"
)

BAG_ICON = (
    "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\">"
    "<path d=\"M5 8h14l-1 12H6L5 8z\"/><path d=\"M9 8V6a3 3 0 0 1 6 0v2\"/></svg>"
)

CUP_ICON = (
    "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\">"
    "<path d=\"M4 9h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V9z\"/><path d=\"M17 10h1.5a2.5 2.5 0 0 1 0 5H17\"/><path d=\"M8 3v3M12 3v3\"/></svg>"
)

TICK_ICON = (
    "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\">"
    "<path d=\"M5 12.5l4.5 4.5L19 7.5\"/></svg>"
)

MENU_SCRIPT = """
async function submitCartForm(form) {
  const response = await fetch(form.action, {
    method: "POST",
    headers: { "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(new FormData(form)).toString(),
  });
  if (!response.ok) throw new Error("cart update failed with " + response.status);
  const data = await response.json();
  const holder = document.createElement("div");
  holder.innerHTML = data.cart_html;
  const fresh = holder.firstElementChild;
  document.getElementById("cart").replaceWith(fresh);
  document.getElementById("nav-count").textContent = data.count;
  fresh.classList.add("flash");
}
document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!form.matches("form[data-cart-form]")) return;
  event.preventDefault();
  submitCartForm(form).catch(() => form.submit());
});
"""

ORDER_SCRIPT = """
const root = document.getElementById("order");
const orderId = root.dataset.orderId;
const expiresAt = Date.parse(root.dataset.expiresAt || "");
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
function paintCountdown() {
  const element = document.getElementById("expires");
  if (!element || Number.isNaN(expiresAt)) return;
  const seconds = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  const minutes = Math.floor(seconds / 60);
  element.textContent = "This code is valid for " + minutes + ":" + String(seconds % 60).padStart(2, "0");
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
paintCountdown();
window.setInterval(paintCountdown, 1000);
window.setTimeout(poll, 1000);
"""


class Config:
    def __init__(self):
        missing = [name for name in ("SIDECAR_API_KEY", "WEBHOOK_SECRET") if not os.environ.get(name)]
        if missing:
            sys.exit("Missing required environment variable(s): " + ", ".join(missing) + ". See README.md.")
        try:
            self.port = int(os.environ.get("PORT", "8800"))
        except ValueError:
            sys.exit("PORT must be a whole number.")
        self.sidecar_url = os.environ.get("SIDECAR_URL", "http://localhost:8790").rstrip("/")
        self.api_key = os.environ["SIDECAR_API_KEY"]
        self.webhook_secret = os.environ["WEBHOOK_SECRET"]
        self.simulated_app = os.environ.get("SIMULATED_APP") == "1"


class SidecarError(Exception):
    pass


class Store:
    def __init__(self, config):
        self.config = config
        self.lock = threading.RLock()
        self.orders = {}
        self.carts = {}
        self.seen_event_ids = set()

    def cart_lines(self, cart_id):
        with self.lock:
            cart = self.carts.get(cart_id, {})
            return [(product_id, quantity) for product_id, quantity in cart.items() if quantity > 0]

    def knows_cart(self, cart_id):
        with self.lock:
            return cart_id in self.carts

    def add_to_cart(self, cart_id, product_id):
        with self.lock:
            cart = self.carts.setdefault(cart_id, {})
            cart[product_id] = cart.get(product_id, 0) + 1

    def remove_from_cart(self, cart_id, product_id):
        with self.lock:
            cart = self.carts.get(cart_id)
            if cart is None:
                return
            remaining = cart.get(product_id, 0) - 1
            if remaining > 0:
                cart[product_id] = remaining
            else:
                cart.pop(product_id, None)

    def priced_lines(self, lines):
        return [
            {
                "product_id": product_id,
                "product": PRODUCTS[product_id]["name"],
                "quantity": quantity,
                "cents": PRODUCTS[product_id]["cents"] * quantity,
            }
            for product_id, quantity in lines
        ]

    def create_order(self, cart_id, customer_name=DEFAULT_CUSTOMER_NAME, pickup="asap"):
        with self.lock:
            lines = self.cart_lines(cart_id)
            if not lines:
                raise SidecarError("The cart is empty.")
            # Take the cart now: a second submit of the same cart (double click) must not create a second order.
            self.carts[cart_id] = {}
        order_lines = self.priced_lines(lines)
        order = {
            "id": "order-" + secrets.token_hex(6),
            "customer_name": customer_name,
            "pickup_label": dict(PICKUP_OPTIONS).get(pickup, PICKUP_OPTIONS[0][1]),
            "expires_at": None,
            "lines": order_lines,
            "total_cents": sum(line["cents"] for line in order_lines),
            "status": "awaiting_payment",
            "events": [],
            "failure_reason": None,
            "failed_by": None,
            "payment_id": None,
            "qr_url": None,
            "deeplink": None,
        }
        try:
            payment = self.create_payment(order)
            order["payment_id"] = payment["id"]
            order["qr_url"] = payment["qr"]["svg"]
            order["deeplink"] = payment["qr"]["deeplink"]
            order["expires_at"] = payment.get("expires_at")
        except Exception:
            with self.lock:
                cart = self.carts.setdefault(cart_id, {})
                for product_id, quantity in lines:
                    cart[product_id] = cart.get(product_id, 0) + quantity
            raise
        with self.lock:
            self.orders[order["id"]] = order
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
            # A signed event still has to describe this order's payment and what it costs.
            if payment.get("id") != order["payment_id"] or payment.get("amount") != format_cents(order["total_cents"]):
                return "payment does not match the order"
            self.seen_event_ids.add(event_id)
            new_status = EVENT_TO_STATUS.get(event_type)
            if new_status is None:
                return "ignored type"
            order["events"].append(event_type)
            if order["status"] == "failed" and new_status != "failed" and order["failed_by"] in LATE_PAYMENT_AFTER:
                # The payer paid after the shop had given up. Follow the payment again instead of staying failed.
                order["status"] = new_status
                order["failure_reason"] = None
                order["failed_by"] = None
                return "applied, the payment came back after it expired or was canceled"
            if order["status"] in ("paid", "failed"):
                return "terminal"
            if new_status == "failed":
                if event_type in LATE_PAYMENT_AFTER and STATUS_RANK[order["status"]] > STATUS_RANK["awaiting_payment"]:
                    # A late or retried expired/canceled event must not undo a payment that has already arrived.
                    return "ignored, the payment is already on its way"
                order["status"] = "failed"
                order["failed_by"] = event_type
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
        stamp = parts["t"]
        signature = parts["v1"]
    except (ValueError, KeyError):
        return False
    # Only the digits the sidecar signs: int() would also take signs, spaces, underscores and non-ASCII digits.
    if not (stamp.isascii() and stamp.isdigit() and len(stamp) <= 12):
        return False
    if abs(int(now) - int(stamp)) > WEBHOOK_TOLERANCE_SECONDS:
        return False
    expected = hmac.new(secret.encode(), stamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected.encode(), signature.encode("utf-8", "replace"))


def escape(value):
    return html.escape(str(value), quote=True)


def money(cents):
    return f"{format_cents(cents)} {CURRENCY}"


def price_tag(cents):
    return f"<span class=\"price\">{format_cents(cents)}<small>{CURRENCY}</small></span>"


def photo_url(product_id):
    return f"/static/{product_id}.jpg"


def pickup_code(order_id):
    return "#" + order_id[-3:].upper()


def page(title, body, script=""):
    script_tag = f"<script>{script}</script>" if script else ""
    return (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
        f"<title>{escape(title)}</title>{FONT_LINKS}<style>{STYLE}</style></head><body>{body}{script_tag}</body></html>"
    )


def shop_header(count):
    return (
        "<div class=\"announce\">Order ahead and skip the queue. "
        f"<strong>Pickup at {escape(PICKUP_ADDRESS)}</strong>, ready in about 10 minutes.</div>"
        "<div class=\"topbar\"><div class=\"inner\">"
        f"<a class=\"brand\" href=\"/\">{BRAND_MARK}<span class=\"word\">{escape(SHOP_NAME)}<small>Roasters</small></span></a>"
        "<nav><a href=\"/#coffee\">Coffee</a><a href=\"/#bakery\">Bakery</a><a href=\"/#beans\">Beans</a><a href=\"/#visit\">Visit</a></nav>"
        "<span class=\"spacer\"></span>"
        f"<a class=\"bag\" href=\"/#cart\">{BAG_ICON}<span>Order</span><span class=\"count\" id=\"nav-count\">{count}</span></a>"
        "</div></div>"
    )


def shop_footer():
    return (
        "<footer class=\"site\" id=\"visit\"><div class=\"inner\">"
        f"<div><h4>Visit</h4><p>{escape(PICKUP_ADDRESS)}<br>Open every day, {escape(OPENING_HOURS)}</p></div>"
        "<div><h4>Pickup</h4><p>Order here, collect at the counter.<br>We call your name when it is ready.</p></div>"
        "<div><h4>Payment</h4><p>Polkadot Pay, in CASH.<br>Scan the code with the Polkadot App.</p></div>"
        "<p class=\"legal\">Demo Coffee is a sample shop for Polkadot Pay, not a real business. "
        "Photos are in the public domain; see CREDITS.md.</p>"
        "</div></footer>"
    )


def render_product(product_id, product):
    badge = f"<span class=\"badge\">{escape(product['badge'])}</span>" if product["badge"] else ""
    return (
        "<form class=\"product\" method=\"post\" action=\"/cart/add\" data-cart-form>"
        f"<div class=\"photo\"><img src=\"{photo_url(product_id)}\" alt=\"{escape(product['name'])}\" loading=\"lazy\">{badge}</div>"
        f"<div class=\"info\"><h3>{escape(product['name'])}</h3><p>{escape(product['description'])}</p>"
        f"<div class=\"row\">{price_tag(product['cents'])}"
        f"<input type=\"hidden\" name=\"product\" value=\"{escape(product_id)}\">"
        f"<button type=\"submit\" class=\"add\" id=\"add-{escape(product_id)}\">Add</button>"
        "</div></div></form>"
    )


def render_cart(lines):
    count = sum(quantity for _, quantity in lines)
    total = sum(PRODUCTS[product_id]["cents"] * quantity for product_id, quantity in lines)
    if lines:
        items = "".join(
            f"<li><img src=\"{photo_url(product_id)}\" alt=\"\">"
            f"<div><div class=\"name\">{escape(PRODUCTS[product_id]['name'])}</div>"
            "<div class=\"qty\"><form method=\"post\" action=\"/cart/remove\" data-cart-form>"
            f"<input type=\"hidden\" name=\"product\" value=\"{escape(product_id)}\">"
            f"<button type=\"submit\" class=\"ghost\" aria-label=\"Remove one {escape(PRODUCTS[product_id]['name'])}\">&minus;</button></form>"
            f"<span>Qty {quantity}</span></div></div>"
            f"<span class=\"amount\">{format_cents(PRODUCTS[product_id]['cents'] * quantity)}</span></li>"
            for product_id, quantity in lines
        )
        item_list = f"<ul>{items}</ul>"
    else:
        item_list = f"<p class=\"empty\">{CUP_ICON}Your order is empty.<br>Add something from the menu.</p>"
    disabled = "" if lines else " disabled"
    return (
        "<aside class=\"panel cart\" id=\"cart\"><h2>Your order</h2>"
        f"<p class=\"pickup\">Pickup at {escape(PICKUP_ADDRESS)}</p>"
        f"{item_list}"
        "<div class=\"summary\"><span class=\"count\">"
        f"<span id=\"cart-count\">{count}</span> item{'' if count == 1 else 's'}</span>"
        f"<span class=\"sum\" id=\"cart-total\">{money(total)}</span></div>"
        "<form method=\"get\" action=\"/checkout\">"
        f"<button type=\"submit\" class=\"wide\" id=\"checkout-button\"{disabled}>Checkout</button></form>"
        "<p class=\"paywith\"><span class=\"paymark\"></span>Pay with Polkadot Pay</p></aside>"
    )


def render_menu(store, cart_id):
    lines = store.cart_lines(cart_id)
    count = sum(quantity for _, quantity in lines)
    sections = []
    for category_id, title, blurb in CATEGORIES:
        cards = "".join(
            render_product(product_id, product)
            for product_id, product in PRODUCTS.items()
            if product["category"] == category_id
        )
        sections.append(
            f"<section class=\"category\" id=\"{category_id}\"><header><h2>{escape(title)}</h2>"
            f"<p>{escape(blurb)}</p></header><div class=\"products\">{cards}</div></section>"
        )
    hero = (
        "<section class=\"hero\"><div class=\"frame\"><div class=\"copy\">"
        "<p class=\"eyebrow\">Small-batch roasters since 2014</p>"
        "<h1>Fresh coffee, <em>ready when you are.</em></h1>"
        "<p>Order ahead, pay from your phone and pick up at the counter. No queue, no card reader.</p>"
        "<div class=\"cta\"><a class=\"button light\" href=\"#coffee\">Start an order</a>"
        f"<div class=\"chips\"><span class=\"chip\"><span class=\"dot\"></span>Open today, {escape(OPENING_HOURS)}</span>"
        "<span class=\"chip\">Ready in about 10 min</span></div></div>"
        "</div></div></section>"
    )
    story = (
        "<section class=\"story\">"
        "<div><h3>Roasted on Tuesdays</h3><p>Twelve kilos at a time, in the back room. You can smell it from the street.</p></div>"
        "<div><h3>Baked at six</h3><p>Our pastry is laminated in house and comes out of the oven before we open.</p></div>"
        "<div><h3>Pay from your phone</h3><p>Scan one code with the Polkadot App. Your order is confirmed in seconds.</p></div>"
        "</section>"
    )
    body = (
        shop_header(count)
        + hero
        + "<main><div class=\"layout\"><div>"
        + "".join(sections)
        + story
        + "</div>"
        + render_cart(lines)
        + "</div></main>"
        + shop_footer()
    )
    return page(f"{SHOP_NAME} Roasters. Order ahead", body, MENU_SCRIPT)


def render_lines(lines):
    return "".join(
        f"<li><img src=\"{photo_url(line['product_id'])}\" alt=\"\">"
        f"<div><div class=\"name\">{escape(line['product'])}</div><div class=\"qty\">Qty {line['quantity']}</div></div>"
        f"<span class=\"amount\">{format_cents(line['cents'])}</span></li>"
        for line in lines
    )


def render_totals(total_cents):
    return (
        "<div class=\"totals\">"
        f"<div><span>Subtotal</span><span>{money(total_cents)}</span></div>"
        "<div><span>Pickup</span><span>Free</span></div>"
        f"<div class=\"grand\"><span>Total</span><span>{money(total_cents)}</span></div></div>"
    )


def crumbs(current):
    names = ["Order", "Details", "Payment", "Confirmation"]
    parts = [f"<span class=\"{'on' if name == current else ''}\">{name}</span>" for name in names]
    return "<div class=\"crumbs\">" + "<i></i>".join(parts) + "</div>"


def render_checkout(store, cart_id):
    lines = store.cart_lines(cart_id)
    count = sum(quantity for _, quantity in lines)
    order_lines = store.priced_lines(lines)
    total = sum(line["cents"] for line in order_lines)
    options = "".join(f"<option value=\"{escape(value)}\">{escape(label)}</option>" for value, label in PICKUP_OPTIONS)
    form = (
        "<form class=\"panel\" method=\"post\" action=\"/checkout\">"
        "<fieldset><legend>Pickup details</legend>"
        "<label class=\"field\"><span>Name for the order</span>"
        "<input type=\"text\" name=\"name\" id=\"customer-name\" maxlength=\"40\" autocomplete=\"given-name\" placeholder=\"We call it out at the counter\" required></label>"
        f"<label class=\"field\"><span>Pickup time</span><select name=\"pickup\" id=\"pickup-time\">{options}</select></label>"
        "</fieldset>"
        "<fieldset><legend>Payment</legend>"
        "<label class=\"method selected\"><input type=\"radio\" name=\"method\" value=\"polkadot-pay\" checked>"
        "<span class=\"label\"><strong>Polkadot Pay</strong><small>Scan a code with the Polkadot App and pay in CASH</small></span>"
        "<span class=\"paymark\"></span></label>"
        "<label class=\"method off\"><input type=\"radio\" name=\"method\" value=\"counter\" disabled>"
        "<span class=\"label\"><strong>Pay at the counter</strong><small>Not available for online orders</small></span>"
        "<span class=\"tag\">In store</span></label>"
        "</fieldset>"
        f"<button type=\"submit\" class=\"wide\" id=\"place-order-button\">Place order and pay {money(total)}</button>"
        "<p class=\"fine\">You pay on the next screen. Nothing is charged until you approve it in the app.</p>"
        "</form>"
    )
    summary = (
        "<aside class=\"panel receipt\"><h2>Your order</h2>"
        f"<p class=\"meta\">{count} item{'' if count == 1 else 's'}, pickup at {escape(PICKUP_ADDRESS)}</p>"
        f"<ul class=\"lines\">{render_lines(order_lines)}</ul>{render_totals(total)}"
        "<p class=\"fine\"><a href=\"/\">Change order</a></p></aside>"
    )
    body = (
        shop_header(count)
        + "<main><div class=\"narrow\">"
        + crumbs("Details")
        + "<h1 class=\"page-title\">Checkout</h1>"
        + f"<div class=\"checkout\">{form}{summary}</div></div></main>"
        + shop_footer()
    )
    return page(f"Checkout. {SHOP_NAME}", body)


def render_order(order):
    status = order["status"]
    total = money(order["total_cents"])
    name = escape(order["customer_name"])
    receipt = (
        f"<aside class=\"panel receipt\"><h2>Order {escape(pickup_code(order['id']))}</h2>"
        f"<p class=\"meta\">Reference {escape(order['id'])}</p>"
        f"<ul class=\"lines\">{render_lines(order['lines'])}</ul>{render_totals(order['total_cents'])}"
        f"<div class=\"pickup-box\"><strong>Pickup for {name}</strong>{escape(order['pickup_label'])}, {escape(PICKUP_ADDRESS)}</div>"
        "</aside>"
    )
    index = STATUS_RANK.get(status, 0)
    step_items = "".join(
        f"<li id=\"{step_id}\" class=\"{'done' if status == 'paid' or position < index else 'current' if position == index else ''}\">{escape(label)}</li>"
        for position, (step_id, label) in enumerate(STEPS)
    )
    steps = f"<div class=\"panel progress\"><ol class=\"steps\" id=\"steps\">{step_items}</ol></div>"
    banner = ""
    if status == "paid":
        banner = (
            "<div class=\"confirmation\" id=\"order-paid\">"
            f"<div class=\"tick\">{TICK_ICON}</div>"
            f"<div><h2>Order confirmed</h2><p>Thanks, {name}. Paid {total} with Polkadot Pay.</p></div>"
            f"<div class=\"code\"><small>Pickup code</small><strong>{escape(pickup_code(order['id']))}</strong></div></div>"
        )
        left = (
            "<div class=\"panel\"><h2>What happens next</h2>"
            "<ol class=\"next\"><li>We are making your order now.</li>"
            f"<li>Come to the counter at {escape(PICKUP_ADDRESS)}.</li>"
            f"<li>Give your name or pickup code {escape(pickup_code(order['id']))}.</li></ol>"
            "<p class=\"fine\"><a href=\"/\">Back to the menu</a></p></div>"
        )
        current = "Confirmation"
    elif status == "failed":
        banner = (
            "<div class=\"failure\" id=\"order-failed\"><h2>Payment not completed</h2>"
            f"<p>{escape(order['failure_reason'])}</p><a class=\"button\" href=\"/\">Back to the menu</a></div>"
        )
        left = ""
        steps = ""
        current = "Payment"
    else:
        left = (
            "<div class=\"panel pay\">"
            "<p class=\"due-label\">Amount due</p>"
            f"<p class=\"amount-due\">{format_cents(order['total_cents'])}<small>{CURRENCY}</small></p>"
            "<div class=\"qr\" id=\"qr\">"
            f"<img src=\"{escape(order['qr_url'])}\" alt=\"Payment QR code\"></div>"
            "<p class=\"scan\">Scan with the Polkadot App</p>"
            "<p class=\"hint\">Open the app, tap Scan and point your camera at the code.</p>"
            f"<p class=\"hint\">On this phone? <a id=\"open-app\" href=\"{escape(order['deeplink'])}\">Open the Polkadot App</a></p>"
            "<p class=\"expires\" id=\"expires\"></p></div>"
        )
        current = "Payment"
    title = "Thank you" if status == "paid" else "Complete your payment" if status != "failed" else "Something went wrong"
    script = ORDER_SCRIPT if status not in ("paid", "failed") else ""
    body = (
        shop_header(0)
        + "<main><div class=\"narrow\">"
        + crumbs(current)
        + f"<h1 class=\"page-title\">{title}</h1>"
        + f"<div class=\"order\" id=\"order\" data-order-id=\"{escape(order['id'])}\" data-expires-at=\"{escape(order['expires_at'] or '')}\">"
        + f"{banner}{steps}{left}{receipt}</div></div></main>"
        + shop_footer()
    )
    return page(f"Order {pickup_code(order['id'])}. {SHOP_NAME}", body, script)


def render_error(message):
    body = (
        shop_header(0)
        + "<main><div class=\"panel error-card\"><h2>Could not start the payment</h2>"
        f"<pre>{escape(message)}</pre><p><a href=\"/\">Back to the menu</a></p></div></main>"
    )
    return page(f"{SHOP_NAME} error", body)


def render_not_found():
    body = shop_header(0) + "<main><div class=\"panel error-card\"><h2>Not found</h2><p><a href=\"/\">Back to the menu</a></p></div></main>"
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
        # An idle or stalled connection gives up its thread after this many seconds.
        timeout = 15

        def log_message(self, format, *args):
            print(f"[store] {self.address_string()} {format % args}", flush=True)

        def cart_id(self):
            # Parsed by hand: on localhost the browser also sends the cookies of every other local app, and
            # SimpleCookie gives up on the whole header when one of them is not to its liking.
            for header in self.headers.get_all("Cookie", []):
                for item in header.split(";"):
                    name, _, value = item.strip().partition("=")
                    if name == CART_COOKIE and CART_ID_PATTERN.fullmatch(value):
                        return value
            return None

        def send_body(self, status, content_type, payload, extra_headers=(), cache_control="no-store"):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", cache_control)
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

        def request_path(self):
            # urlparse would read "//host/path" as a host and drop ";params": neither is a path of this shop.
            target = self.path.split("?", 1)[0]
            if not target.startswith("/") or target.startswith("//"):
                return None
            return target

        def read_body(self):
            if self.headers.get("Transfer-Encoding"):
                self.close_connection = True
                raise ValueError("invalid or too large body")
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = -1
            if length < 0 or length > MAX_BODY_BYTES:
                # The body is not read, so the connection cannot be reused for the next request.
                self.close_connection = True
                raise ValueError("invalid or too large body")
            return self.rfile.read(length)

        def ensure_cart(self):
            cart_id = self.cart_id()
            # Only a cart this shop handed out is continued; a made-up cookie value gets a new cart.
            if cart_id and store.knows_cart(cart_id):
                return cart_id, ()
            cart_id = secrets.token_urlsafe(16)
            # Add "; Secure" when the shop is served over HTTPS.
            cookie = f"{CART_COOKIE}={cart_id}; Path=/; HttpOnly; SameSite=Lax"
            return cart_id, (("Set-Cookie", cookie),)

        def do_GET(self):
            path = self.request_path()
            if path is None:
                self.send_html(404, render_not_found())
            elif path == "/":
                cart_id = self.cart_id() or ""
                self.send_html(200, render_menu(store, cart_id))
            elif path == "/demo":
                self.send_html(200, render_demo(config))
            elif path == "/checkout":
                self.get_checkout()
            elif path.startswith("/static/"):
                self.get_static(path[len("/static/"):])
            elif path.startswith("/order/"):
                self.get_order(path[len("/order/"):])
            else:
                self.send_html(404, render_not_found())

        def get_checkout(self):
            cart_id = self.cart_id() or ""
            if not store.cart_lines(cart_id):
                self.redirect("/")
                return
            self.send_html(200, render_checkout(store, cart_id))

        def get_static(self, name):
            if name not in STATIC_FILES:
                self.send_html(404, render_not_found())
                return
            payload = (STATIC_DIRECTORY / name).read_bytes()
            self.send_body(200, "image/jpeg", payload, cache_control="public, max-age=86400")

        def wants_json(self):
            return "application/json" in (self.headers.get("Accept") or "")

        def send_cart(self, cart_id, headers):
            if not self.wants_json():
                self.redirect("/", headers)
                return
            lines = store.cart_lines(cart_id)
            payload = {"cart_html": render_cart(lines), "count": sum(quantity for _, quantity in lines)}
            self.send_body(200, "application/json", json.dumps(payload).encode(), headers)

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
            path = self.request_path()
            try:
                raw = self.read_body()
            except ValueError:
                self.send_json(413, {"error": "invalid or too large body"})
                return
            if path is None:
                self.send_html(404, render_not_found())
            elif path == "/cart/add":
                self.post_cart_change(raw, store.add_to_cart)
            elif path == "/cart/remove":
                self.post_cart_change(raw, store.remove_from_cart)
            elif path == "/checkout":
                self.post_checkout(raw)
            elif path == "/webhooks/polkadot-pay":
                self.post_webhook(raw)
            else:
                self.send_html(404, render_not_found())

        def post_cart_change(self, raw, change):
            product_id = parse_qs(raw.decode("utf-8", "replace")).get("product", [""])[0]
            cart_id, headers = self.ensure_cart()
            if product_id not in PRODUCTS:
                self.send_html(400, render_error("Unknown product."), headers)
                return
            change(cart_id, product_id)
            self.send_cart(cart_id, headers)

        def post_checkout(self, raw):
            cart_id = self.cart_id()
            form = parse_qs(raw.decode("utf-8", "replace"))
            customer_name = form.get("name", [""])[0].strip()[:40] or DEFAULT_CUSTOMER_NAME
            pickup = form.get("pickup", ["asap"])[0]
            if not store.cart_lines(cart_id or ""):
                self.redirect("/")
                return
            try:
                order = store.create_order(cart_id or "", customer_name, pickup)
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
            data = event.get("data") if isinstance(event, dict) else None
            if not isinstance(data, dict) or not isinstance(data.get("object"), dict) or not isinstance(event.get("id"), str):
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
    if PRICE_DIVISOR > 1:
        print(f"[store] PRICE_DIVISOR={PRICE_DIVISOR}: every price is divided, for testing only", flush=True)
    print(f"[store] {SHOP_NAME} on http://localhost:{config.port} (sidecar {config.sidecar_url}, {mode})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
