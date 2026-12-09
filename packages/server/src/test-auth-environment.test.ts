import {expect, it} from 'vitest';
import {env} from './env.js';

it('boots the suite with a JWT verifier and no dev mode', () => {
  expect('AUTH_MODE' in env).toBe(false);
  expect('AUTH_SERVICE_TOKEN' in env).toBe(false);
  expect('ALLOW_UNSAFE_PUBLIC_DEV_AUTH' in env).toBe(false);
  expect(env.AUTH_PUBLIC_KEY_FILE).toContain('flowdoc-test-auth-');
  expect(env.AUTH_ISSUER).toBe('https://issuer.test.flowdoc.invalid');
});
