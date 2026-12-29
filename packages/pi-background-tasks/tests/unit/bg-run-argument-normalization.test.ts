import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeBgRunIsAgent } from '../../src/extension.js';

test('bg_run preserves boolean isAgent values', () => {
  assert.equal(normalizeBgRunIsAgent(true), true);
  assert.equal(normalizeBgRunIsAgent(false), false);
});

test('bg_run normalizes only exact stringified JSON booleans', () => {
  assert.equal(normalizeBgRunIsAgent('true'), true);
  assert.equal(normalizeBgRunIsAgent('false'), false);
});

test('bg_run rejects ambiguous or non-boolean isAgent values', () => {
  for (const value of ['TRUE', 'False', '0', '1', 'yes', 'no', 0, 1, null, undefined, {}]) {
    assert.throws(() => normalizeBgRunIsAgent(value), /requires isAgent boolean/);
  }
});
