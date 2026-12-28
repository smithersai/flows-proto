/*
 * The tool-echo scrub: a weak model sometimes writes its tool call INTO the
 * reply text — `{"action":"execute","name":"repos.watch","args":""}` rendered
 * as prose — instead of emitting it on the tool channel. That text is wire
 * debris, never legitimate prose, so the renderer strips it. The STORE keeps
 * the raw text (the dev-tools panel shows the truth); only the bubble is
 * scrubbed. Nothing here ever EXECUTES a scrubbed blob: text is not a tool
 * call, and treating it as one would open a prompt-injection door.
 */

// TODO(shared): move to a shared package (copied from apps/ui/src/mainview/state/MessageScrub.ts)

const TOOL_ECHO_STARTS = ["{\"action\"", "{ \"action\""] as const

/** The end of the JSON object opening at `start`, or undefined when unbalanced. */
const balancedEnd = (text: string, start: number): number | undefined => {
  let depth = 0
  let inString = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (char === "\\") index += 1
      else if (char === "\"") inString = false
      continue
    }
    if (char === "\"") inString = true
    else if (char === "{") depth += 1
    else if (char === "}") {
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  return undefined
}

/** True when the blob parses and looks like a commands-tool call. */
const isToolEcho = (blob: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(blob)
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "action" in parsed &&
      (parsed.action === "execute" || parsed.action === "list")
    )
  } catch {
    return false
  }
}

/** Include an echo-only line or the duplicate separator at an inline echo. */
const echoRange = (text: string, start: number, end: number): [number, number] => {
  let left = start
  let right = end
  while (text[left - 1] === " " || text[left - 1] === "\t") left -= 1
  while (text[right] === " " || text[right] === "\t") right += 1
  const startsLine = left === 0 || text[left - 1] === "\n"
  const endsLine = right === text.length || text[right] === "\n" || text.startsWith("\r\n", right)

  if (startsLine && endsLine) {
    if (right < text.length) return [left, right + (text[right] === "\r" ? 2 : 1)]
    if (left === 0) return [0, right]
    return [left - (text[left - 2] === "\r" ? 2 : 1), right]
  }
  if (endsLine) return [left, right]
  // Keep the original indentation and any spacing outside the join.
  return [start, startsLine || left < start ? right : end]
}

export const scrubToolEcho = (text: string): string => {
  let out = text
  for (const starter of TOOL_ECHO_STARTS) {
    let cursor = out.indexOf(starter)
    while (cursor !== -1) {
      const end = balancedEnd(out, cursor)
      if (end !== undefined && isToolEcho(out.slice(cursor, end))) {
        const [from, to] = echoRange(out, cursor, end)
        out = out.slice(0, from) + out.slice(to)
        cursor = out.indexOf(starter, from)
      } else {
        cursor = out.indexOf(starter, cursor + 1)
      }
    }
  }
  return out
}
