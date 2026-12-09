import {expect, it} from 'vitest';
import {assertMcpToken} from './config.js';

it('requires COLLAB_API_TOKEN', () => {
  expect(() => assertMcpToken({})).toThrow('COLLAB_API_TOKEN is required');
  expect(assertMcpToken({COLLAB_API_TOKEN: ' token '})).toBe('token');
});
