# Codex protocol boundary

`codex.ts` targets the **installed Codex 0.162.1** protocol, inspected with
`codex app-server generate-ts --experimental`. Generated files were used as
reference and are not runtime dependencies. The gateway exposes only the
normalized types in `shared/protocol.ts`, never arbitrary JSON-RPC.

The adapter connects by WebSocket over the configured **existing Unix socket**.
It never starts an app-server, copies sessions, or treats rollout logs as a live
connection. Initialization opts into experimental APIs. Plan mode is enabled
only if `collaborationMode/list` advertises it. A passive `thread/resume` does not
override permissions, cwd, model, or approval routing.

`ThreadSummary.lastActivityAt` uses the backend's optional `recencyAt`, converted
from Unix seconds to milliseconds. It is a recency signal, not a guarantee of
the last human input time. Passive reads that omit it preserve an already known
value; they do not infer activity from a changed title, permission setting or
`updatedAt`. Older backend recency cannot move an already observed activity
time backwards while persistence catches up. Observed `turn/started` and
`turn/completed` notifications update
both `lastActivityAt` and `updatedAt` to the same receive time. If no recency has
ever been provided, the field remains absent and clients may fall back to
`updatedAt` for local visibility. This does not change backend list ordering,
pagination, workspace counts or thread archival state.

The normalized `turn.completed` event comes only from a real upstream
`turn/completed` notification with an explicit terminal status and turn ID.
Successful completions may trigger local client reminders; failed and interrupted
turns are not reported as successful completions. Neither idle status changes nor
history reads synthesize completion events. Pending requests and async question
items retain their stable IDs so clients can deduplicate reminders across reconnects.

Session renaming uses the installed `ThreadSetNameParams` contract:
`thread/name/set { threadId, name }`, whose successful response is empty.
The gateway exposes `thread.rename` and a normalized `ThreadSummary` response,
using `thread/name/updated` for cross-client changes. It does not resume a thread,
start a turn, or treat a title change as user activity. Missing-method errors
report `RENAME_UNAVAILABLE`; uncertain writes are never automatically replayed.

When a passive resume returns exactly `-32600: thread <id> already has an active
writer` for the requested thread, the adapter marks its snapshot `readOnly: true`
and reads the persisted history without resuming again. The normal read-only
metadata and history pagination APIs remain usable; this path neither steals the
writer nor changes the owning instance. Sends, interrupts, and approval responses
are rejected with `THREAD_READ_ONLY`, including direct API calls. Pending requests
are not exposed for a read-only thread. Unrelated resume errors and unavailable
history still fail normally rather than showing fabricated empty history.

Ordinary refreshes, older-page reads, and reconnects preserve the read-only state.
Only an explicit `thread.subscribe` with `retryWrite: true` retries resume. A
successful resume clears the restriction; a continued writer conflict leaves the
thread readable. Persisted history may lag the owning instance, so refreshing a
read-only thread is not a guarantee of live notification delivery.

History first uses `thread/items/list`. The running 0.162.1 shared server was
observed returning `-32601: thread/items/list is not supported yet`, despite the
generated schema containing it. Only that method-not-found error enables the
compatibility path: `thread/turns/list` with `itemsView: "full"`, ten turns per
page. Wrapped cursors prevent mixing turn and item pagination. Other errors are
propagated. Runtime turn identity comes from resume, notifications, or
`thread/turns/list`. Active input uses `turn/steer` with an exact
`expectedTurnId`. Timeouts and disconnects never retry mutations. Model values
sent to Codex use `model/list`'s `model` slug, not the catalog `id`.

Conversation items expose optional `createdAt` in Unix milliseconds from the
item-entry or `item/started` notification's recorded `startedAtMs`. Only safe,
nonnegative integer timestamps within the JavaScript Date range are accepted.
The recorded start is retained in an 8192-entry metadata cache across deltas,
completion, refreshes and reconnects, independently of generation-scoped live content.
`completedAtMs`, the current clock,
and thread/turn timestamps are not substitutes for a message's start time. Legacy
turn-history responses and completion-only events therefore leave it absent when
no start time is known. The generated local lifecycle schemas and the
[official item pagination documentation](https://learn.chatgpt.com/docs/app-server#list-thread-items)
describe these per-item timestamp fields.

Codex 0.167.0 reasoning items expose `summary: string[]` and `content: string[]`,
both of which may be empty or omitted; reasoning has no upstream `status` field.
Normalize its state from item lifecycle notifications, recorded completion
timestamps or terminal turn history, never from empty text or a missing completion
timestamp. A completed turn also closes its still-running reasoning items when
the notification omits item payloads. Empty reasoning completion payloads preserve
the summary already observed for that same thread, turn and item within the current
socket generation. A new nonempty payload remains authoritative; backend reconnect
does not recover a summary that the backend never persisted. Clients describe an
empty completed/unknown summary as unavailable, not as still processing.

`ThreadSnapshot.contextUser` supplies the nearest proven user message preceding
the earliest item in a partial page. It is separate from `items` and never
changes pagination. Native older pages are scanned in descending item order,
including steering messages within the same turn; a turn's first user is not a
substitute. The optional lookup is limited to 16 pages (100 items per native item
page), 8 MiB of decoded responses, and a shared three-second deadline enforced on
each RPC. A failed or
incomplete lookup leaves context absent while retaining the usable main page.
Full-read compatibility derives context from the already retrieved entries.
An 8192-entry cache keys proven context to exact thread/item anchors, stops scans
at previously proven anchors, deduplicates concurrent scans, and suppresses
failed-anchor retries for 30 seconds. Context
caches are cleared on backend reconnect. Image paths on context messages undergo
the same upload-ownership filtering and URL mapping as timeline messages.

A newly created thread is not materialized until its first user message. The
live 0.162.1 server returns an exact `-32600` condition for history on such a
thread; the adapter treats it as empty only when fresh metadata also says idle.
The same empty thread cannot yet be joined by another backend client:
`thread/resume` returns `no rollout found for thread id ...`. That error is not
suppressed and a passive subscription never starts a turn to work around it.
The live acceptance script therefore records a separate primary-only warmup
turn before subscribing its peer, then checks actual peer streaming on a new
marker turn. These are two distinct checks, not interchangeable evidence.

During a real first turn, `thread/turns/list` also briefly returned exactly
`-32601: list_turns is not supported yet`; the same persisted thread later
reported `historyMode: "paginated"` and both full and summary listing succeeded.
For only that precise condition, the adapter uses the verified
`thread/read(includeTurns: true)` for the current read, validating full item
data. Full-read pages use stable item anchors; native cursors are never guessed
or translated. The next ordinary snapshot tries native pagination again.
An unavailable history read is not represented as empty successful history.

History persistence can lag notifications that arrived before a snapshot
request. The adapter keeps a separate, generation-scoped overlay for live
items and turn state. A stale matching item cannot shorten live text, and
missing live items remain visible in their current history page. History
releases the item overlay only once its content/status covers the live value;
all reads already in flight at confirmation retain protection until they finish,
regardless of request order. Cached older
history pages do not create overlays. Disconnect clears them so resume rebuilds
state from the shared backend. Started/completed turn notifications likewise
protect active/idle state until both thread metadata and the corresponding
runtime history agree; the two backend reads need not catch up simultaneously.
When a parent turn is interrupted or failed, child items that still report
`inProgress` inherit that terminal status for display, while their output and
already completed results remain intact. This applies to notifications and
historical turn pages, including late child notifications after termination.

Approval identifiers are scoped to one socket generation. Disconnect and
`serverRequest/resolved` invalidate them, and concurrent responses lock locally.
`PendingRequest.responding` exposes that lock to every paired client. An
invalidated request publishes `request.resolved` with `reason: "expired"`;
clients must not interpret expiry as confirmation of a submitted approval.
Permission approvals grant only the requested permissions, for one turn.
JSON-RPC responses have no response acknowledgement: `{ sent: true }` means the
reply was written, not that execution succeeded. Later events are authoritative.

The observed `mcpServer/elicitation/request` from `cua_repl` uses `mode: "form"`,
an empty object schema, and `_meta.codex_approval_kind: "mcp_tool_call"` for
Computer Use access confirmation. It becomes an `elicitation` pending request.
Its reply is `{ action, content, _meta }`: acceptance supplies `{}` as content,
decline/cancel supply `null`, and `_meta: null` requests no persistent permission.
The installed desktop's elicitation response builder confirms this shape.
Only validated empty confirmation schemas and this observed approval route are
supported; data-entry forms, URL authorization and other execution confirmations
remain unsupported. Internal call/turn/workspace metadata is never forwarded.

This version exposes **no pending-request list API**. Recovery requires the
shared server to replay unresolved requests when resuming. If runtime flags say
the thread is waiting but no request has been forwarded, the snapshot explains
that the user must handle it on the computer. That behavior and shared
Desktop/CLI control require live verification; transport mocks cannot prove
them. Authentication, attestation, and unsupported plugin calls are left to the
computer host rather than guessed or automatically approved.

Denied `item/autoApprovalReview/completed` notifications expose a `guardian`
pending request. The adapter retains the verified action and assessment on the
host; `request.respond` accepts only its generation-scoped ID and a decision.
Accept calls `thread/approveGuardianDeniedAction` with the exact recorded event
serialization used by the installed desktop (including snake-case action keys).
No caller-supplied event, shell command, policy override, or arbitrary RPC is
accepted. Success means **one retry was approved**, not that an action ran; the
adapter does not start or steer a turn. Decline only dismisses the local prompt.
Unknown outcomes stay locked, and an explicit method-not-found response removes
the approval choice. Only known, validated action shapes can offer approval.
The latest ten observed denials per thread survive browser/phone refreshes within
the current backend connection; the protocol has no verified historical review
listing, so a backend reconnect requires notification replay and does not recreate
approvals from conversation text. Read-only thread restrictions still apply.

`GET /rate-limits` reads `account/rateLimits/read`, deduplicates concurrent reads,
and caches them for 30 seconds. Rolling `account/rateLimits/updated` notifications
invalidate this cache and trigger a complete read after the first subscriber,
rather than guessing omitted sparse metadata. Account changes and backend
disconnects clear the displayable state. Only bucket IDs, display labels, explicit
model associations, weekly remaining percentages, reset timestamps and earned-reset
counts/expiration groups leave the adapter; account identity, paid credit balances,
redemption IDs and raw errors are excluded. Weekly
windows are recognized by `windowDurationMins: 10080` in **either** window. The
running 0.163.0 backend was verified to return its week in `primary` with a null
`secondary`; missing/invalid/ambiguous windows remain unknown. The normalized
`resetsAt` and `updatedAt` fields use Unix milliseconds. Clients refresh while
visible and must display stale or disconnected values as unavailable.

The read passes `excludeResetCreditDetails: false`. Codex 0.164.0 exposes
`rateLimitResetCredits.availableCount` as the authoritative remaining reset count;
its `credits` can be null or a capped list. Normalize only available
`codexRateLimits` details into `resetCredits.expirations` groups, converting seconds
to milliseconds. A null expiry explicitly means no expiration; missing/invalid
expiry stays unknown. Do not calculate a balance from the detail count or infer a
redemption when an expiration passes. The phone and web show counts and expirations
only; no `account/rateLimitResetCredit/consume` operation is exposed.

Thread metadata is scoped to the adapter's socket generation and thread ID.
`thread/tokenUsage/updated` supplies the only verified source of usage readings;
the running 0.163.0 `thread/read` and passive `thread/resume` responses did not
include historical usage. Unknown counters stay absent. Context uses
`modelContextWindow` and `last.totalTokens`, matching the installed desktop's
`XH` calculation (`min(last.totalTokens, window)` and the nonnegative remainder).
The cumulative `total` breakdown is not current context usage. Effective approval,
reviewer and sandbox settings come only from passive resume and settings
notifications. A later settings notification wins over an in-flight older resume.
`ThreadSnapshot.metadata` and `thread.metadata.updated` are complete values;
disconnect emits `{}` and clears the cache so no thread inherits another's data.

Permission options are read from `permissionProfile/list` with the thread's actual
cwd and complete, cycle-checked pagination, then filtered through `allowed` and
the managed `configRequirements/read` profile/sandbox restrictions. Missing
requirements or unsupported catalog APIs fail closed. `thread.permissions.update`
accepts only `threadId` and a catalog `profileId`; it revalidates authorization,
allowed profiles, writer ownership and idle runtime immediately before calling
`thread/settings/update { threadId, permissions: profileId }`. Fresh in-progress
turn evidence blocks a change even when an earlier idle overlay remains.
There is no global setting, policy override, resume fallback, or synthetic turn.
The real backend was verified on a separate empty fixture: switching
`:read-only` to `:workspace` and back returned `{}` each time and emitted full
`thread/settings/updated` notifications with matching `activePermissionProfile`.
The gateway therefore requires both RPC success and matching effective settings
before returning success. Unknown outcomes retain a per-thread lock and do not
replay; a matching late notification releases it. A confirmed notification that
precedes an RPC timeout also releases the lock, while the client is still told
to verify the uncertain RPC outcome. A method-not-found response disables this
mutation for the current backend connection.

Manual workspace paths are checked before `thread/start`: local paths use host
filesystem metadata, while SSH targets use `fs/getMetadata { path }` on that
target's existing Codex connection. A boolean `isDirectory: true` is required;
unsupported methods, missing paths and malformed metadata block creation without
a shell fallback or automatic directory creation. Authorization and target
readiness are checked again after the metadata read. On 2026-10-26, read-only
checks against both configured backends confirmed existing directories and
rejected missing paths (`CODEX_-32603`, not-found). The metadata method is not
exposed as a general file/RPC endpoint. Existing `projectId` creation remains
compatible with backends lacking the metadata method.

Workspace catalogs include complete minimal thread membership for client-local
visibility filtering: ID, status, active turn and activity times, without message
content. A partial page must never prove that a whole workspace is hidden.

`tests/codex.test.ts` checks protocol shapes, source listing, passive resume,
pagination, streaming/read races, start/steer separation, reconnect approval
replay, stale requests, exact permission grants, and mutation ambiguity using an
injected in-memory transport. Run with `node --import tsx --test tests/codex.test.ts`.
