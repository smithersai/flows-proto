#!/usr/bin/env bun
/**
 * Repro: canary failure alerts never reach the receiver.
 *
 * Both canaries POST to CANARY_ALERT_WEBHOOK_URL, which carries HTTP basic-auth
 * credentials as `https://user:pass@host/path`. `fetch` drops URL userinfo
 * instead of sending it, so /api/internal/alerts/incident sees an anonymous
 * request and answers 401 — every failure notification since the receiver was
 * introduced has been silently lost.
 *
 * Run:
 *   CANARY_ALERT_WEBHOOK_URL="$(kubectl get secret smithers-secrets -n smithers \
 *     -o jsonpath='{.data.CANARY_ALERT_WEBHOOK_URL}' | base64 -d)" \
 *     bun canary-alert-webhook.ts
 *
 * Historical demonstration: the callers were fixed in plue commit a1cdd3de. This
 * script replays the old request; it does not run the current canaries.
 *
 * Exit codes:
 *   0  both forms authenticate (a 400 still means the payload was rejected)
 *   1  the URL form gets 401 while the header form authenticates
 *   2  inconclusive, including rejected credentials, or unusable configuration
 *
 * Prints only status codes and the URL host — never the credentials.
 */
const raw = process.env.CANARY_ALERT_WEBHOOK_URL?.trim() ?? ""
if (!raw || !URL.canParse(raw)) {
  console.error("CANARY_ALERT_WEBHOOK_URL must be set to the real webhook URL")
  process.exit(2)
}

const parsed = new URL(raw)
if (!parsed.username && !parsed.password) {
  console.error("This webhook URL carries no userinfo; the defect does not apply to it")
  process.exit(2)
}

const body = JSON.stringify({
  text: "canary-repro probe (no incident payload, expected to be rejected)",
  run_id: "canary-repro",
  workflow: "Production Canary"
})

// 1. What the canaries did before the fix: hand the credential-bearing URL to fetch.
const asShipped = await fetch(raw, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body
})

// 2. The same request with the credentials moved into an Authorization header.
const credentials = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
parsed.username = ""
parsed.password = ""
const withHeader = await fetch(parsed.toString(), {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Basic ${btoa(credentials)}`
  },
  body
})

console.log(`host=${parsed.host}`)
console.log(`credentials in URL      -> ${asShipped.status}`)
console.log(`credentials in header   -> ${withHeader.status}`)

// The receiver answers 400 to an authenticated request whose payload it cannot parse.
const authenticated = (status: number) => status === 400 || (status >= 200 && status < 300)

if (asShipped.status === 401 && authenticated(withHeader.status)) {
  console.error(
    "\nDEFECT REPRODUCED: fetch drops the URL userinfo, so the old request form arrives anonymous."
  )
  console.error("The canaries were changed to send an Authorization header in plue commit a1cdd3de.")
  process.exit(1)
}

if (!authenticated(asShipped.status) || !authenticated(withHeader.status)) {
  console.error(
    withHeader.status === 401
      ? "\nINCONCLUSIVE: the receiver rejected the credentials in the Authorization header."
      : "\nINCONCLUSIVE: these responses do not show whether the credentials authenticate."
  )
  process.exit(2)
}

console.log("\nNo difference: both request forms authenticate against this webhook.")
if (asShipped.status === 400 || withHeader.status === 400) {
  console.log("A payload was rejected with 400; authentication does not mean delivery.")
}
