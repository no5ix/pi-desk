import assert from 'node:assert/strict';
import test from 'node:test';
import { delegateChildEnv } from '../../src/core/delegate/launch.js';

test('delegated Pi children fail closed when the per-session Seatbelt boundary is active', () => {
  assert.throws(
    () => delegateChildEnv({} as never, { PI_DESK_SESSION_SANDBOX_ACTIVE: '1' }),
    /per-session Seatbelt does not launch delegated Pi children/,
  );
});
