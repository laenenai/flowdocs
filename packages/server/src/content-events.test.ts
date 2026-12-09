import { describe, expect, it, vi } from 'vitest';

import {
  MemoryContentEventSource,
  parseContentChange,
} from './content-events.js';

describe('content change events', () => {
  it('parses a valid payload and rejects malformed ones', () => {
    expect(parseContentChange('{"documentId":"doc-1"}')).toEqual({
      documentId: 'doc-1',
    });
    expect(parseContentChange(undefined)).toBeNull();
    expect(parseContentChange('')).toBeNull();
    expect(parseContentChange('not-json')).toBeNull();
    expect(parseContentChange('[]')).toBeNull();
    expect(parseContentChange('{"documentId":42}')).toBeNull();
    expect(parseContentChange('{"documentId":""}')).toBeNull();
  });

  it('delivers only to current subscribers', () => {
    const source = new MemoryContentEventSource();
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribe = source.subscribe(first);

    source.publish({ documentId: 'doc-1' });
    expect(first).toHaveBeenCalledWith({ documentId: 'doc-1' });

    unsubscribe();
    source.publish({ documentId: 'doc-2' });
    expect(first).toHaveBeenCalledTimes(1);

    source.subscribe(second);
    source.publish({ documentId: 'doc-3' });
    expect(second).toHaveBeenCalledWith({ documentId: 'doc-3' });
  });
});
