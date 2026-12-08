// SPDX-License-Identifier: GPL-3.0-or-later
const STYLE = `
  body { margin: 0; min-height: 100vh; font-family: system-ui, sans-serif; background: #e9e9ee; color: #1c1c1e; display: flex; justify-content: center; align-items: flex-start; }
  .phone { width: 100%; max-width: 380px; margin: 16px; background: #fff; border-radius: 28px; overflow: hidden; box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18); box-sizing: border-box; }
  .bar { background: #1c1c1e; color: #fff; padding: 18px 20px; font-weight: 600; font-size: 1rem; text-align: center; }
  .screen { padding: 28px 24px 20px; text-align: center; }
  .hint { margin: 0 0 20px; color: #5c5c61; }
  .message { min-height: 1.4em; margin: 0 0 12px; font-weight: 600; color: #b3261e; }
  .label { margin: 0; text-transform: uppercase; letter-spacing: 0.06em; font-size: 0.75rem; color: #5c5c61; }
  .sheet-text { margin: 12px 0 24px; font-size: 1.35rem; font-weight: 700; overflow-wrap: anywhere; }
  .check { width: 72px; height: 72px; margin: 0 auto 16px; border-radius: 50%; background: #1f9d55; color: #fff; font-size: 2.4rem; line-height: 72px; }
  .sent-text { margin: 0 0 24px; font-size: 1.35rem; font-weight: 700; }
  button { display: block; width: 100%; margin: 10px 0 0; padding: 14px; border: 0; border-radius: 14px; background: #e6007a; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  button.secondary { background: #ececf0; color: #1c1c1e; }
  button:disabled { opacity: 0.6; cursor: default; }
  .badge { padding: 12px 16px 18px; text-align: center; font-size: 0.75rem; color: #5c5c61; }
  [hidden] { display: none; }
`;

const SCRIPT = `
  const screens = {
    idle: document.getElementById("idle"),
    sheet: document.getElementById("sheet"),
    sent: document.getElementById("sent"),
  };
  const message = document.getElementById("message");
  const sheetText = document.getElementById("sheet-text");
  const scanButton = document.getElementById("scan-button");
  const payButton = document.getElementById("pay-button");
  const cancelButton = document.getElementById("cancel-button");
  const doneButton = document.getElementById("done-button");
  let scanned = null;

  function show(name) {
    for (const [key, screen] of Object.entries(screens)) screen.hidden = key !== name;
  }

  function backToIdle(text) {
    scanned = null;
    message.textContent = text;
    scanButton.disabled = false;
    payButton.disabled = false;
    show("idle");
  }

  scanButton.addEventListener("click", async () => {
    message.textContent = "";
    scanButton.disabled = true;
    try {
      const response = await fetch("pending", { cache: "no-store" });
      if (!response.ok) throw new Error("status " + response.status);
      const body = await response.json();
      scanned = body.payments[0] || null;
    } catch (error) {
      backToIdle("Could not reach the shop.");
      return;
    }
    if (scanned === null) {
      backToIdle("No payment to scan");
      return;
    }
    sheetText.textContent = "Pay " + scanned.amount + " CASH to " + (scanned.display_name || "this shop");
    show("sheet");
  });

  payButton.addEventListener("click", async () => {
    payButton.disabled = true;
    try {
      const response = await fetch("pay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deeplink: scanned.deeplink }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        backToIdle((body.error && body.error.message) || "Payment was refused.");
        return;
      }
    } catch (error) {
      backToIdle("Could not reach the shop.");
      return;
    }
    show("sent");
  });

  cancelButton.addEventListener("click", () => backToIdle(""));
  doneButton.addEventListener("click", () => backToIdle(""));
`;

export function renderSimulatorPage(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Polkadot App (simulated)</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main class="phone">
  <header class="bar">Polkadot App (simulated)</header>
  <section id="idle" class="screen">
    <p class="hint">Point the camera at the shop's QR code.</p>
    <p id="message" class="message" role="status" aria-live="polite"></p>
    <button id="scan-button" type="button">Scan a QR code</button>
  </section>
  <section id="sheet" class="screen" hidden>
    <p class="label">Confirm payment</p>
    <p id="sheet-text" class="sheet-text"></p>
    <button id="pay-button" type="button">Pay</button>
    <button id="cancel-button" class="secondary" type="button">Cancel</button>
  </section>
  <section id="sent" class="screen" hidden>
    <div class="check" aria-hidden="true">&#10003;</div>
    <p class="sent-text">Payment sent</p>
    <button id="done-button" type="button">Done</button>
  </section>
  <div class="badge">Simulated: no real money moves.</div>
</main>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>
`;
}
