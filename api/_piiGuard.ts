// The tool-boundary half of the PII warning: read the strings a tool already
// received, decide whether this deployment wants to warn or refuse, and hand
// the caller a warning object that names types and fields but never the value.
//
// PII_GUARD_MODE:
//   warn  (default) accept the call and attach `pii_warning` to the reply
//   block           refuse the call before anything is stored
//   off             do not scan at all
//
// Pure string work on data already in memory: no Redis command, no object
// store read, nothing that counts against the Upstash budget.

import { piiWarningFor, scanPiiFields, type PiiWarning } from '@agent-room/shared';

export type PiiGuardOutcome =
  | { blocked: PiiWarning; warning?: undefined }
  | { warning: PiiWarning; blocked?: undefined };

export function piiGuardMode(): 'warn' | 'block' | 'off' {
  const raw = (process.env.PII_GUARD_MODE ?? 'warn').trim().toLowerCase();
  if (raw === 'off') return 'off';
  return raw === 'block' ? 'block' : 'warn';
}

/**
 * Returns null when the scan is off or clean, so callers can stay one-line:
 * `const pii = piiGuard([...]); if (pii?.blocked) ...`
 */
export function piiGuard(fields: Array<[string, unknown]>): PiiGuardOutcome | null {
  const mode = piiGuardMode();
  if (mode === 'off') return null;
  const scan = scanPiiFields(fields);
  const warning = piiWarningFor(scan, scan.fields, mode);
  if (!warning) return null;
  return mode === 'block' ? { blocked: warning } : { warning };
}
