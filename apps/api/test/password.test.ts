import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PBKDF2_ITERATIONS, hashPassword, verifyPassword } from '../src/password.ts';

describe('password hashing', () => {
  test('a hash verifies its own password and nothing else', async () => {
    const hash = await hashPassword('correct horse battery staple');
    assert.match(hash, new RegExp(`^pbkdf2-sha256\\$${PBKDF2_ITERATIONS}\\$`));
    assert.equal(await verifyPassword({ hash, password: 'correct horse battery staple' }), true);
    assert.equal(await verifyPassword({ hash, password: 'correct horse battery stapl' }), false);
    assert.equal(await verifyPassword({ hash, password: '' }), false);
  });

  test('the same password hashes differently each time (random salt)', async () => {
    const [a, b] = await Promise.all([hashPassword('same'), hashPassword('same')]);
    assert.notEqual(a, b);
  });

  test('the stored iteration count is honoured, so it can change without breaking old hashes', async () => {
    const old = await hashPassword('pw', 1_000);
    assert.equal(await verifyPassword({ hash: old, password: 'pw' }), true);
  });

  test('malformed or foreign hashes are rejected, not thrown', async () => {
    for (const hash of ['', 'nope', 'pbkdf2-sha256$x$y$z', 'scrypt$1$2$3',
      `pbkdf2-sha256$${PBKDF2_ITERATIONS + 1}$AAAA$AAAA`, 'pbkdf2-sha256$10$!!!$AAAA']) {
      assert.equal(await verifyPassword({ hash, password: 'pw' }), false, hash);
    }
  });

  test('unicode passwords are normalised (the same characters typed two ways match)', async () => {
    const composed = 'café-pass';
    const decomposed = 'café-pass';
    const hash = await hashPassword(composed);
    assert.equal(await verifyPassword({ hash, password: decomposed }), true);
  });
});
