// SPDX-License-Identifier: GPL-3.0-or-later
import type { PaymentStatus, PaymentView } from "@parity/polkadot-pay-engine";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

interface Step {
  title: string;
  detail: string;
}

const STEPS: Record<PaymentStatus, Step> = {
  pending: { title: "Waiting for payment", detail: "Scan the code or tap the button to pay with the Polkadot app." },
  received: { title: "Payment arrived", detail: "Your payment was sent. Checking it now." },
  settling: { title: "Collecting your payment", detail: "The shop is collecting the payment. This takes a few seconds." },
  confirming: { title: "Almost done", detail: "Waiting for the network to confirm." },
  settled: { title: "Paid", detail: "Thank you. You can close this page." },
  failed: { title: "Payment failed", detail: "The payment could not be completed. Please ask the shop for help." },
  expired: { title: "Payment expired", detail: "This payment link is no longer valid. Ask the shop for a new one." },
  canceled: { title: "Payment canceled", detail: "The shop canceled this payment." },
};

const STOP_POLLING: readonly PaymentStatus[] = ["settled", "failed", "canceled"];

const STYLE = `
  body { margin: 0; font-family: system-ui, sans-serif; background: #f5f5f7; color: #1c1c1e; display: flex; justify-content: center; }
  main { width: 100%; max-width: 380px; padding: 24px 16px; text-align: center; box-sizing: border-box; }
  h1 { font-size: 1.1rem; margin: 0 0 4px; font-weight: 600; }
  .amount { font-size: 2.2rem; font-weight: 700; margin: 4px 0 16px; }
  .qr { background: #fff; padding: 12px; border-radius: 12px; display: inline-block; }
  .qr svg { width: 240px; height: 240px; display: block; }
  .button { display: block; margin: 16px 0; padding: 14px; border-radius: 12px; background: #e6007a; color: #fff; text-decoration: none; font-weight: 600; }
  .status { margin-top: 16px; padding: 12px; border-radius: 12px; background: #fff; }
  .status strong { display: block; margin-bottom: 4px; }
  [hidden] { display: none; }
`;

const SCRIPT = `
  const root = document.body;
  const steps = JSON.parse(document.getElementById("steps").textContent);
  const stop = JSON.parse(document.getElementById("stop").textContent);
  const title = document.getElementById("status-title");
  const detail = document.getElementById("status-detail");
  const pay = document.getElementById("pay");
  function show(status) {
    const step = steps[status];
    if (!step) return;
    root.dataset.status = status;
    title.textContent = step.title;
    detail.textContent = step.detail;
    pay.hidden = status !== "pending";
  }
  async function poll() {
    try {
      const response = await fetch(root.dataset.statusUrl, { cache: "no-store" });
      if (response.ok) show((await response.json()).status);
    } catch (error) {
      title.textContent = "Connection lost";
      detail.textContent = "Trying again.";
    }
    if (!stop.includes(root.dataset.status)) setTimeout(poll, 2000);
  }
  show(root.dataset.status);
  if (!stop.includes(root.dataset.status)) setTimeout(poll, 2000);
`;

function jsonForScriptTag(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export interface PayPageInput {
  payment: PaymentView;
  qrSvg: string;
  shopName: string;
  nonce: string;
}

export function renderPayPage({ payment, qrSvg, shopName, nonce }: PayPageInput): string {
  const payee = payment.displayName ?? shopName;
  const step = STEPS[payment.status];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(payee)}: pay ${escapeHtml(payment.amount)}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body data-status="${escapeHtml(payment.status)}" data-status-url="${escapeHtml(`../public/payments/${encodeURIComponent(payment.id)}/status`)}">
<main>
  <h1>${escapeHtml(payee)}</h1>
  <div class="amount">${escapeHtml(payment.amount)} CASH</div>
  <div id="pay"${payment.status === "pending" ? "" : " hidden"}>
    <div class="qr">${qrSvg}</div>
    <a class="button" href="${escapeHtml(payment.deeplink)}">Open in Polkadot app</a>
  </div>
  <div class="status" aria-live="polite">
    <strong id="status-title">${escapeHtml(step.title)}</strong>
    <span id="status-detail">${escapeHtml(step.detail)}</span>
  </div>
</main>
<script type="application/json" id="steps" nonce="${nonce}">${jsonForScriptTag(STEPS)}</script>
<script type="application/json" id="stop" nonce="${nonce}">${jsonForScriptTag(STOP_POLLING)}</script>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>
`;
}
