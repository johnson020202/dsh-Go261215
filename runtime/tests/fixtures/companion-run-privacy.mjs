import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export function assertPrivateTestRun(event, wire = JSON.stringify(event)) {
  // Random base64url digests can contain words like "cwd". Verify the digest
  // before excluding it from the scan (SSE also carries it in the id line).
  const { sessionId, callId, seq } = event.source;
  const digest = createHash('sha256').update(JSON.stringify([sessionId, callId, seq])).digest('base64url');
  assert.equal(event.id, digest);
  const rest = wire.replaceAll(digest, '');
  assert(!/PRIVATE_|command|stdout|stderr|cwd|node --test|(?:success|failed|pass|fail)\.test/.test(rest),
    'Unexpected private test details in the run result');
}
