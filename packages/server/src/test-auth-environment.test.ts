import {expect, it} from 'vitest';
import {env} from './env.js';

it('boots the suite with a JWT verifier and no dev mode', () => {
  expect(env.AUTH_MODE).not.toBe('dev');
  expect(env.AUTH_PUBLIC_KEY_FILE).toContain('flowdoc-test-auth-');
  expect(env.AUTH_ISSUER).toBe('https://issuer.test.flowdoc.invalid');
});
