import assert from 'node:assert/strict';
import test from 'node:test';
import { traceJson } from './redact.mjs';

test('removes keys and account IDs but keeps ordinary words and roles', () => {
  const id = 'a1B2c3D4e5F6g7H8i9J0k1L2';
  const row = { role: 'user', text: 'Bad user-experience for org-wide use', user: 'user-' + id, org: 'org-' + id, project: 'proj_' + id, key: 'sk-proj-' + id };
  assert.deepEqual(JSON.parse(traceJson(row)), {
    role: 'user', text: 'Bad user-experience for org-wide use',
    user: '[redacted]', org: '[redacted]', project: '[redacted]', key: '[redacted]',
  });
});
