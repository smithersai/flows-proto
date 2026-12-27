/**
 * Preserve the UTF-8 marker separately so first-line matching sees the
 * displayed text. Reject invalid input before making any replacement.
 *
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import { StdError } from "../StdError.ts"

const decoder = new TextDecoder("utf-8", { fatal: true })

/**
 * Decodes text for an edit and retains the prefix for the write.
 *
 * @category decoding
 * @since 0.1.0
 */
export const decode = (bytes: Uint8Array, path: string) =>
  Effect.try({
    try: () => ({
      prefix: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "\uFEFF" : "",
      content: decoder.decode(bytes)
    }),
    catch: () => new StdError({ code: "binary_file", message: `File is not valid UTF-8: ${path}`, path })
  })
