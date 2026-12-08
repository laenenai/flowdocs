import {describe, expect, it} from 'vitest';

import {deriveEditorStatus} from './useCollaborationState';

describe('deriveEditorStatus', () => {
  it('reports disconnected when the socket is disconnected', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: false,
        socketStatus: 'disconnected',
        synced: false,
      }),
    ).toBe('disconnected');
  });

  it('reports connecting while the socket is connecting', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: false,
        socketStatus: 'connecting',
        synced: false,
      }),
    ).toBe('connecting');
  });

  it('does not report connected before the provider authenticates', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: false,
        socketStatus: 'connected',
        synced: false,
      }),
    ).toBe('connecting');
  });

  it('does not report connected before the first sync completes', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: true,
        socketStatus: 'connected',
        synced: false,
      }),
    ).toBe('connecting');
  });

  it('reports connected only for an open, authenticated, synced provider', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: true,
        socketStatus: 'connected',
        synced: true,
      }),
    ).toBe('connected');
  });

  it('reports unauthorized after an authentication failure even while the socket is open', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: true,
        authenticated: false,
        socketStatus: 'connected',
        synced: false,
      }),
    ).toBe('unauthorized');
  });

  it('keeps reporting unauthorized until a later authentication succeeds', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: true,
        authenticated: false,
        socketStatus: 'disconnected',
        synced: false,
      }),
    ).toBe('unauthorized');
  });
});
