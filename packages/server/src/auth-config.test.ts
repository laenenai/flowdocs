import {expect, it, vi} from 'vitest';

it('fails startup on a missing key file', async () => {
  vi.resetModules();
  process.env.AUTH_PUBLIC_KEY_FILE = '/definitely/missing/public.pem';
  const {assertAuthVerifierConfigured} = await import('./auth-request.js');
  await expect(assertAuthVerifierConfigured()).rejects.toThrow();
});
