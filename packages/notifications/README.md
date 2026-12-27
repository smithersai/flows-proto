# @smthrs/notifications

Durable notification queue, admission policy, and journal projection for flows. It models human and system notifications, derives queue state from journal events, and drains eligible work at harness boundaries.

```sh
npm install @smthrs/notifications @smthrs/journal effect@4.0.0-rc.108
```

## Public API

The root entry point exports these namespaces; each is also importable from `@smthrs/notifications/<Module>`.

| Module              | Public exports                                                                                                                                                      | Description                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `Notification`      | `Provenance`, `HumanSteer`, `HumanFollowup`, `SystemEvent`, `Notification`, `admissionClass`, `coalesceKey`                                                         | Defines notification schemas, admission classes, and coalescing keys.      |
| `NotificationEvent` | `AdmittedEventType`, `PromotedEventType`, `Admitted`, `Promoted`, `Event`, `fromEntry`                                                                              | Defines journal notification events and decodes them from journal entries. |
| `NotificationQueue` | `NotificationError`, `AdmissionReceipt`, `DrainInput`, `DrainReceipt`, `Service`, `NotificationQueue`, `make`, `makeNoop`, `layerNoop`, `layer`                     | Defines the durable admit/drain service and its journal-backed layer.      |
| `NotificationState` | `Pending`, `AdmissionDecision`, `State`, `Admission`, `Promotion`, `empty`, `admit`, `applyAdmission`, `pending`, `promoteSteers`, `promoteQueued`, `applyPromoted` | Implements the pure notification admission and promotion state machine.    |
| `Projection`        | `defaultCapacity`, `derive`                                                                                                                                         | Derives notification state from journal entries.                           |

## Admit and drain

This example uses an in-memory journal for a single run.

```ts
import * as TestJournal from "@smthrs/journal/test/TestJournal"
import { NotificationQueue } from "@smthrs/notifications"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const queue = yield* NotificationQueue.NotificationQueue
  yield* queue.admit("run-1", {
    _tag: "human-steer",
    delivery: "steer",
    id: "note-1",
    targetLineageId: "root",
    provenance: { sourceRunId: "run-1", sourceLineageId: "root", sourceTurn: 0, sourceActor: "operator" },
    payload: "Check the results"
  })
  return yield* queue.drain({
    runId: "run-1",
    targetLineageId: "root",
    boundary: "turn-close",
    wouldIdle: true
  })
}).pipe(
  Effect.provide(NotificationQueue.layer),
  Effect.provide(TestJournal.layer())
)

const receipt = await Effect.runPromise(program)
// receipt.notifications contains note-1.
```

For durable operation, provide a persistent Journal. The default `layerNoop()` fails both operations with `NotificationError`.

- `admit` checks the `Notification` schema before writing. Invalid input fails with `NotificationError` and leaves the ID available for a corrected request.
- A committed decision, including `rejected-full`, is final for that ID within the run. To retry after capacity frees up, use a new ID.
- Pending system events coalesce only within the same target lineage and key. The latest payload keeps the original queue position.

Replaying older journals can restore pending events previously overwritten by a different lineage. They can arrive at a later boundary and temporarily put the queue over capacity.

`@smthrs/notifications/package.json` is also exported. The `internal/*` and nested `*/index` subpaths are blocked.
