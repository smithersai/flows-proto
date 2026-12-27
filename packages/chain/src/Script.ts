/**
 * The authored artifact of one link: flow-script text plus its content
 * digest.
 *
 * The digest is the replay identity of every call the script makes
 * (`docs/specs/Concepts/Chain Slice.md`). Extraction implements gate 1
 * (shape): the author's output must contain exactly one fenced flow block.
 *
 * @since 0.1.0
 */
import * as Digest from "@smthrs/core/Digest"
import { Schema } from "effect"

/**
 * A link's flow-script text paired with the content digest that keys every
 * call it makes.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export const Script = Schema.Struct({
  text: Schema.String,
  digest: Schema.String
})

/**
 * The decoded form of {@link Script}.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export type Script = typeof Script.Type

/**
 * Builds a script from its text, digesting it.
 *
 * @category constructors
 * @since 0.1.0
 * @slop
 */
export const make = (text: string): Script => ({ text, digest: Digest.digest(text) })

/**
 * The result of applying the shape gate: an extracted script, or the
 * rejection prose the next authoring reads.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export type Extraction =
  | { readonly _tag: "Extracted"; readonly script: Script }
  | { readonly _tag: "Rejected"; readonly reason: string }

const fence = /^ {0,3}(`{3,})(flow)?[ \t]*\r?$/

/**
 * Applies the shape gate to raw author output: exactly one fenced `flow`
 * block, whose body becomes the script.
 *
 * @category gates
 * @since 0.1.0
 * @slop
 */
export const extract = (raw: string): Extraction => {
  const lines = raw.split("\n")
  let count = 0
  let width = 0
  let start = 0
  let end = 0
  for (const [index, line] of lines.entries()) {
    const match = fence.exec(line)
    const ticks = match?.[1]
    // A shorter fence belongs to the body, even if it is itself tagged flow.
    if (ticks === undefined || ticks.length < width) continue
    if (match?.[2] === "flow") {
      count++
      start = index + 1
      width = ticks.length
    } else if (width > 0) {
      end = index
      width = 0
    }
  }
  if (count > 1) {
    return {
      _tag: "Rejected",
      reason: `the author output contains ${count} \`\`\`flow blocks, expected exactly one`
    }
  }
  if (count === 0 || width > 0) {
    return { _tag: "Rejected", reason: "the author output contains no ```flow block" }
  }
  // Strip only the fence separator. Internal line endings are part of the replay identity.
  const text = lines.slice(start, end).join("\n").replace(/\r$/, "")
  if (text.trim() === "") {
    return { _tag: "Rejected", reason: "the author output contains an empty ```flow block" }
  }
  return { _tag: "Extracted", script: make(text) }
}
