import { expect, test } from "bun:test"

type Reply = { status: number; body: string }

async function run(
  script: string,
  reply: (request: Request) => Reply | Promise<Reply>,
  env: (host: string) => Record<string, string>
) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { status, body } = await reply(request)
      return new Response(body, { status })
    }
  })
  try {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/${script}`], {
      env: { ...process.env, ...env(`127.0.0.1:${server.port}`) },
      stdout: "pipe",
      stderr: "pipe"
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited
    ])
    return { exitCode, output: stdout + stderr }
  } finally {
    server.stop(true)
  }
}

const badSignature = { status: 401, body: '{"message":"invalid signature"}' }
const badNonce = { status: 401, body: '{"message":"invalid or expired nonce"}' }
const outage = { status: 500, body: '{"message":"internal error"}' }

test.each([
  ["mismatch", badSignature, badNonce, 1, "MISMATCH REPRODUCED"],
  ["API host accepted", badNonce, badSignature, 0, "No mismatch"],
  ["both signatures rejected", badSignature, badSignature, 2, "INCONCLUSIVE"],
  ["outage", outage, outage, 2, "INCONCLUSIVE"]
] as Array<[string, Reply, Reply, number, string]>)("auth repro: %s", async (_name, apiHost, signInDomain, exitCode, verdict) => {
  const result = await run(
    "backend-canary-auth.ts",
    async (request) => {
      const { message } = (await request.json()) as { message: string }
      return message.startsWith("smithers.sh wants") ? signInDomain : apiHost
    },
    (host) => ({ CANARY_API_BASE_URL: `http://${host}` })
  )
  expect(result.output).toContain(verdict)
  expect(result.exitCode).toBe(exitCode)
})

test.each([
  [401, 400, 1, "DEFECT REPRODUCED"],
  [401, 401, 2, "rejected the credentials"],
  [500, 500, 2, "INCONCLUSIVE"],
  [401, 500, 2, "INCONCLUSIVE"],
  [400, 400, 0, "payload was rejected"],
  [200, 200, 0, "No difference"]
] as Array<[number, number, number, string]>)("webhook repro: URL form %i, header form %i", async (urlForm, headerForm, exitCode, verdict) => {
  const statuses = [urlForm, headerForm]
  const result = await run(
    "canary-alert-webhook.ts",
    () => ({ status: statuses.shift() ?? 500, body: "" }),
    (host) => ({ CANARY_ALERT_WEBHOOK_URL: `http://canary:stub@${host}/incident` })
  )
  expect(result.output).toContain(verdict)
  expect(result.output).not.toContain("canary:stub")
  expect(result.exitCode).toBe(exitCode)
})
