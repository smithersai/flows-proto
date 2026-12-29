import { Effect, Stream } from "effect"
import { readFile } from "node:fs/promises"
import * as Framing from "../src/Framing.ts"

// Replay the checked-in bytes through the same incremental decoder as a live
// response. Some recordings end with a single LF or CRLF. Supply the final
// blank line so that their last complete data line forms an event.
export const recordedSse = async (file: URL): Promise<ReadonlyArray<string>> => {
  const bytes = await readFile(file)
  const chunks = [bytes.subarray(0, 17), bytes.subarray(17, 61), bytes.subarray(61), Uint8Array.of(10)]
  return Array.from(await Effect.runPromise(Stream.runCollect(Framing.sse.frame(Stream.fromIterable(chunks)))))
}
