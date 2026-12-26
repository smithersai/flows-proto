import { McpClient, McpError, McpFlows } from "@smthrs/mcp"
import { describe, expect, it } from "vitest"
import { connect } from "../src/McpClient.ts"
import { McpError as ClientError } from "../src/McpError.ts"
import { connected } from "../src/McpFlows.ts"

describe("package entry point", () => {
  it("exposes the client, error and flow adapter through the declared root", () => {
    expect(McpClient.connect).toBe(connect)
    expect(McpError.McpError).toBe(ClientError)
    expect(McpFlows.connected).toBe(connected)
  })
})
