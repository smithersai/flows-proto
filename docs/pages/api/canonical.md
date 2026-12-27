---
description: "RFC 8785 canonical JSON as an Effect Schema."
---

# @smthrs/canonical

The package implements RFC 8785 serialization in TypeScript and exposes it as an Effect Schema.

```typescript
import { Canonical } from "@smthrs/canonical"
import { Schema } from "effect"

const document = Schema.decodeUnknownSync(Canonical)({ b: 2, a: 1 })
// '{"a":1,"b":2}'
```

## Public API

```typescript
/** An RFC 8785 canonical JSON document. */
type Canonical = string & Brand<"@smthrs/canonical/Canonical">

/** Converts a JSON value into an RFC 8785 canonical JSON document. */
const Canonical: Schema.Codec<unknown, Canonical>
```

Use dense arrays. Missing slots, non-finite numbers, circular references and lone Unicode surrogates cause schema errors. Explicit `undefined`, symbols and `toJSON` results of `undefined` occupy a `null` slot in arrays. The schema omits function elements.

Encoding a `Canonical` value parses it back to JSON data. Malformed JSON produces a schema error.

[RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.html) is the normative format specification.
