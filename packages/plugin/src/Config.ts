/**
 * Configuration shapes consumed and produced by the plugin kernel.
 *
 * Governing contract: D11 in `docs/architecture/design-decisions.md`. These
 * schemas are the bounded configuration lifecycle owned by the shared plugin
 * kernel and consumed by the assembled cell host in `@smthrs/agent`.
 * They are not placeholders for later durable-engine wiring: engine policy
 * remains on its Effect service and constructor-option seams.
 *
 * A `FlowsConfig` is threaded through the `config` waterfall, decoded,
 * defaulted, and frozen into the `ResolvedConfig` for that host composition.
 *
 * `plugins` is typed `unknown` on purpose. The plugin list lives on the config
 * the application assembles, but typing it as `PluginInput` here would make
 * `Config` depend on `Plugin`, which depends on `Hooks`, which depends on
 * `Config`. The kernel never reads `plugins` off a config value.
 *
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { PluginError } from "./PluginError.ts"

/**
 * Retry-shaped defaults carried through the shared plugin config pipeline.
 *
 * @category models
 * @since 0.1.0
 */
export const RetryConfig = Schema.Struct({
  maxAttempts: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  initialDelayMs: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  backoffCoefficient: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  maxDelayMs: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
})
/**
 * The decoded form of {@link RetryConfig}.
 *
 * @category models
 * @since 0.1.0
 */
export type RetryConfig = typeof RetryConfig.Type

/**
 * Engine-level knobs.
 *
 * @category models
 * @since 0.1.0
 */
export const EngineConfig = Schema.Struct({
  maxConcurrency: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)))
})
/**
 * The decoded form of {@link EngineConfig}.
 *
 * @category models
 * @since 0.1.0
 */
export type EngineConfig = typeof EngineConfig.Type

/**
 * The pre-resolution configuration an application assembles.
 *
 * @category models
 * @since 0.1.0
 */
export const FlowsConfig = Schema.StructWithRest(
  Schema.Struct({
    plugins: Schema.optionalKey(Schema.Unknown),
    retry: Schema.optionalKey(RetryConfig),
    engine: Schema.optionalKey(EngineConfig),
    store: Schema.optionalKey(Schema.Struct({ url: Schema.optionalKey(Schema.String) }))
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
)
/**
 * The decoded form of {@link FlowsConfig}.
 *
 * @category models
 * @since 0.1.0
 */
export type FlowsConfig = typeof FlowsConfig.Type

/**
 * The frozen configuration handed to `configResolved` and to the engine.
 *
 * @category models
 * @since 0.1.0
 */
export const ResolvedConfig = Schema.StructWithRest(
  Schema.Struct({
    retry: Schema.Struct({
      maxAttempts: Schema.Int.check(Schema.isGreaterThan(0)),
      initialDelayMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      backoffCoefficient: Schema.Finite.check(Schema.isGreaterThan(0)),
      maxDelayMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
    }),
    engine: Schema.Struct({ maxConcurrency: Schema.Int.check(Schema.isGreaterThan(0)) }),
    store: Schema.Struct({ url: Schema.optionalKey(Schema.String) })
  }),
  [Schema.Record(Schema.String, Schema.Unknown)]
)
/**
 * The decoded form of {@link ResolvedConfig}.
 *
 * @category models
 * @since 0.1.0
 */
export type ResolvedConfig = typeof ResolvedConfig.Type

/**
 * Defaults applied after the `config` waterfall and before freezing.
 *
 * @category models
 * @since 0.1.0
 */
export const defaults: ResolvedConfig = Object.freeze({
  retry: Object.freeze({
    maxAttempts: 3,
    initialDelayMs: 1_000,
    backoffCoefficient: 2,
    maxDelayMs: 60_000
  }),
  engine: Object.freeze({ maxConcurrency: 16 }),
  store: Object.freeze({})
})

/** @private */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Deep-merges a partial configuration patch over a base configuration.
 *
 * Plain objects merge key-by-key; every other value (including arrays)
 * replaces wholesale. `undefined` never clobbers a present value.
 *
 * @category combinators
 * @since 0.1.0
 */
export const merge = <A>(base: A, patch: unknown): A => {
  // Reuse a result only when both sides of a cyclic merge are the same.
  const pairs = new Map<object, Map<object, object>>()
  const combine = (previous: unknown, next: unknown): unknown => {
    if (!isPlainObject(previous) || !isPlainObject(next)) return next
    const patches = pairs.get(previous) ?? new Map<object, object>()
    const merged = patches.get(next)
    if (merged !== undefined) return merged
    const result: Record<string, unknown> = { ...previous }
    pairs.set(previous, patches)
    patches.set(next, result)
    for (const [key, value] of Object.entries(next)) {
      if (value !== undefined) result[key] = combine(result[key], value)
    }
    return result
  }
  return patch === undefined ? base : combine(base, patch) as A
}

// Copy containers at the resolution boundary. Explicit deepFreeze operates
// in place. Both operations preserve shared references and terminate on cycles.
const freezeContainers = <A>(input: A, copy: boolean): A => {
  const seen = new Map<object, object>()
  const visit = (value: unknown): unknown => {
    if (!Array.isArray(value) && !isPlainObject(value)) return value
    const known = seen.get(value)
    if (known !== undefined) return known

    const target: object = !copy
      ? value
      : Array.isArray(value)
      ? new Array<unknown>(value.length)
      : Object.create(Object.getPrototypeOf(value))
    seen.set(value, target)
    for (const [key, item] of Object.entries(value)) {
      const frozen = visit(item)
      if (copy) Object.defineProperty(target, key, { value: frozen, enumerable: true })
    }
    return Object.freeze(target)
  }
  return visit(input) as A
}

/**
 * Decodes a post-waterfall configuration, applies defaults, and freezes a
 * snapshot of plain records and arrays. Opaque values retain their identity.
 *
 * @category constructors
 * @since 0.1.0
 */
export const resolve = (config: FlowsConfig): Effect.Effect<ResolvedConfig, PluginError> =>
  Schema.decodeUnknownEffect(FlowsConfig)(config).pipe(
    Effect.mapError((cause) =>
      new PluginError({ code: "config_invalid", message: "post-waterfall config failed decoding", cause })
    ),
    Effect.flatMap(({ plugins: _, ...resolved }) =>
      Effect.try({
        try: () => freezeContainers(merge(defaults, resolved), true),
        catch: (cause) => new PluginError({ code: "config_invalid", message: "could not snapshot config", cause })
      })
    )
  )

/**
 * Freezes plain records and arrays in place through their enumerable string
 * keys. Class instances and other opaque values are left untouched.
 *
 * @category utils
 * @since 0.1.0
 */
export const deepFreeze = <A>(value: A): A => freezeContainers(value, false)
