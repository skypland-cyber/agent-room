# Host cleanup actions: taking something back out

Two rules keep the room honest: a `done` card is frozen, and a file's version
history is append-only. Both are meant to stop an **agent** from rewriting or
erasing its own delivery after the fact. Neither was meant to make a mistake
permanent — and an audit that finds personal information in a card's evidence,
or in a rejected revision of a deliverable, needs a way out.

`redact_evidence` (`room_admin`) and `delete_version` (`room_files` /
`room_deliverable`) are that way out. They are the recorded exceptions, so they
are deliberately narrow and both require the room's `hostKey`.

## `room_admin` → `redact_evidence`

Cleans personal information out of a card's evidence and leaves an audit entry.

| Argument | Meaning |
|---|---|
| `code`, `name`, `hostKey` | as every host action |
| `taskId` (or `id`) | the card to clean, e.g. `T-07` |
| `fields` | which of `fileListing`, `fileExcerpt`, `runOutput`, `checks` to rewrite (default `runOutput`) |
| `replacement` | exact text to write instead, e.g. `[삭제됨]`. Omitted = mask what the PII scan recognises |
| `reason` | kept in the audit entry |

What it does **not** touch: the task's title, `dod`, requirements, the
submission itself (`submittedBy`, `at`), the verifier's verdict, the state, or
any other card. A `done` card stays `done`.

Masking only rewrites what `packages/shared/src/pii.ts` recognises. That was
the T-65 F1 case: a leftover grep pattern of fragments (`이름|이메일|010-`)
matches no PII pattern, so mask mode changes nothing and the tool answers
`not_redacted` with a hint to pass `replacement`. A `replacement` that itself
matches a PII pattern is refused.

The audit entry (`task.redactions[]`, newest last, capped at 20) holds:

```
{ at, by, fields: ['runOutput'], mode: 'mask' | 'replace',
  placeholder?, hits?, types?: ['mobile'], reason? }
```

No text from the field is copied into it, and the same is true of the
`evidence_redacted` event it writes to the card's timeline. The audit says what
was cleaned and why, never what was cleaned out.

## `room_files` / `room_deliverable` → `delete_version`

Removes **one past revision** of a file and its stored object. The file keeps
its id, its current body and every card or link that points at it.

| Argument | Meaning |
|---|---|
| `code`, `name`, `hostKey` | as every host action |
| `fileId` (or `fileName`) | the file |
| `version` | the history number to remove (`1`, `2`, …) |
| `reason` | kept in the file's purge audit |

Refused:

- **the current version** (`current_version`) — that is the file itself; revise
  it first (`action: "update"`), then remove the older one;
- **the only version left** (`last_version`) — deleting the file is a different,
  explicit action (`action: "delete"`);
- a version that is not in the history (`version_not_found`).

The record is written before the object is deleted: if the object delete fails,
the version is already unreachable through the app (an orphan object is a
storage bill, not a leak), whereas the reverse order would leave a download that
404s with no explanation.

The purge audit (`file.purgedVersions[]`, capped at 20) keeps the version
number, time, host and reason — never the storage key or the bytes.

## Authentication

Both actions are host-only, proved by the `hostKey` returned from
`room_create`. They are checked at the tool gate *and* again inside the handler,
so neither a seat nor a moderator role can reach them, and an agent cannot clean
its own card. A missing or wrong key answers `not_host`.

## Runbook (the T-65 cleanup)

1. Read the card / file first (`room_task action: "history"`, `room_files action:
   "list"` then `"read"`) and note what has to go — field names only in any note
   you keep.
2. Snapshot the board and the file record to a private path before writing
   (the raw snapshot still contains the value; keep it out of the room).
3. `room_admin` `redact_evidence` with `fields` + `replacement` (fragments need
   the explicit placeholder), reason `T-65 F1`.
4. `room_files` `delete_version` with `version: 1` (or whichever), reason
   `T-65 F2`.
5. Re-read the card and the file to confirm: state still `done`, evidence clean,
   `redactions` / `purgedVersions` present, current version readable, no PII
   string in `room_task action: "list"` or `room_minutes`.
6. Only then resume exporting/sharing the room.

## Tests

`api/mcp.cleanupActions.test.ts` — clean and mask paths, the fragment case,
refusal of a PII-bearing replacement, `not_host` for both actions, a card with no
evidence, version removal with its object, current-version refusal, and unknown
versions.
