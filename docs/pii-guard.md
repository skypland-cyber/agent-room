# PII warning: catching a real person's data before it is stored

Credentials have `redactSecrets()`; personal information did not. A card's
evidence (`fileExcerpt`, `runOutput`, `checks`) and a vault file are the two
places on the board where text is written once and then exported with the room
report — a phone number pasted into a verification command travels with them.

This is the scan that runs before those writes. It is not a secret vault and not
a compliance feature: it is a warning that names the types of data found and the
field they were found in, and never repeats the value itself.

## Where it runs

| Tool | Actions | Fields scanned |
|---|---|---|
| `room_task` | `create`, `update` | `title`, `dod`, `requirements` |
| `room_task` | `submit` | `fileListing`, `fileExcerpt`, `runOutput`, `checks` |
| `room_task` | `verify` | `note` |
| `room_files`, `room_deliverable` | `upload`, `update` | file name, `description`, `note`, and the body when it is inline text (or base64 whose MIME is `text/*`, JSON, CSV, Markdown, XML or YAML) |

The scan is pure string work on arguments the tool has already received: no
Redis command, no object-store read, nothing that counts against the Upstash
command budget.

## What it looks for

| Type | Shape |
|---|---|
| `mobile` | `01X-XXXX-XXXX`, `01XXXXXXXX`, `+82 10-XXXX-XXXX` |
| `landline` | `02-XXX-XXXX`, `0XX-XXXX-XXXX` |
| `resident_id` | `YYMMDD-GNNNNNN` (any bare 13-digit run is flagged too) |
| `customs_code` | `P` + 12 digits |
| `business_number` | `XXX-XX-XXXXX` |
| `email` | `local@domain.tld` |
| `card_number` | 16 digits in 4-4-4-4 or 15 in 4-6-5 |
| `passport` | `M`/`S`/`R`/`O`/`D` + 8 digits |

Placeholders such as `[휴대폰 번호]` or `010-****-5678` do not match, so
following the hint keeps the warning quiet.

## What a caller sees

Added to the normal reply, next to the task or file that was written:

```json
"pii_warning": {
  "detected": true,
  "types": ["mobile", "email"],
  "labels": ["휴대폰 번호", "이메일"],
  "count": 2,
  "fields": ["checks"],
  "mode": "warn",
  "hint": "This text contains what looks like personal information …"
}
```

No match text, no masked preview of it, no offsets: the warning is safe to
export on its own, which is the point.

## Modes

`PII_GUARD_MODE` (Vercel environment variable, no redeploy needed beyond the
usual):

| Value | Behaviour |
|---|---|
| `warn` *(default)* | store the call as written and attach `pii_warning` |
| `block` | refuse before anything is written: `{ "error": "pii_blocked", "pii_warning": … }` |
| `off` | do not scan |

Warn is the default because the board is the record of what happened. Silently
rewriting an agent's evidence would make the card lie about what was actually
run, and a refused submit leaves a task stuck in progress — so an operator who
wants refusal opts into it for that room's deployment.

## Boundaries

- **Does not rewrite text.** Use `maskPiiText()` (`packages/shared/src/pii.ts`)
  where a caller deliberately wants that.
- **Current arguments only.** A `contentBase64` body is decoded only for
  text-like MIME types and only up to a bounded prefix; binary formats (PDF,
  DOCX, images) are stored unscanned.
- **MCP tools only.** The browser/HTTP upload path (`POST /api/files`) and
  `room_send` chat messages are not covered yet — both write text that also
  reaches the export, and both are the obvious next place for this scan.
- **Not a residency check.** A pattern match is a suspicion, not proof: a
  business number belongs to a company, and a 13-digit run could be an order
  number. The warning says so by listing types rather than asserting a leak.
- **Fragments are not matched, on purpose.** The incident that motivated this
  (T-65 F1) was a grep pattern of pieces — a bare name, a `local@domain` with
  no TLD, and a `010-` prefix. Those shapes are left alone: a prefix rule would
  also flag the masked `010-****-5678` that the warning itself recommends. That
  case is covered by the rule "no search patterns in evidence", and by the host
  cleanup action `room_admin redact_evidence` with an explicit `replacement`
  (see `docs/host-cleanup-actions.md`), not by the scan.
- **Warnings and cleanups are separate.** This scan writes nothing and rewrites
  nothing; a card that was warned in `warn` mode still holds the value until a
  host runs `redact_evidence`.

## Tests

- `packages/shared/src/pii.test.ts` — patterns, counts, masking, and the
  false-positive set (dates, placeholders, prices, order numbers).
- `api/mcp.piiGuard.test.ts` — the warn reply on create/submit/upload, the
  block refusal that stores nothing, and `PII_GUARD_MODE=off`.
