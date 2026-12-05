import {describe, expect, it, vi, type MockInstance} from 'vitest';
import yauzl from 'yauzl';
import yazl from 'yazl';

import {FlowdocError, type FlowdocErrorCode} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {makeRawZip} from './zip.test-helpers.js';
import {openFlowdocZip, readFlowdocZip, writeFlowdocZip} from './zip.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

async function expectFlowdocError(
  promise: Promise<unknown>,
  code: FlowdocErrorCode,
  match?: RegExp,
  label?: string,
): Promise<FlowdocError> {
  const error = await promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (rejection: unknown) => rejection,
  );
  expect(error, label).toBeInstanceOf(FlowdocError);
  expect((error as FlowdocError).code, label).toBe(code);
  if (match) {
    expect((error as FlowdocError).message, label).toMatch(match);
  }
  return error as FlowdocError;
}

describe('writeFlowdocZip / readFlowdocZip', () => {
  it('round-trips entries and preserves bytes', async () => {
    const bytes = await writeFlowdocZip(
      [
        {path: 'manifest.json', bytes: Buffer.from('{}')},
        {path: 'assets/a.png', bytes: Buffer.from([1, 2, 3]), compress: false},
      ],
      limits,
    );
    const files = await readFlowdocZip(bytes, limits);
    expect([...files.keys()]).toEqual(['manifest.json', 'assets/a.png']);
    expect(files.get('assets/a.png')).toEqual(Buffer.from([1, 2, 3]));
  });

  it('rejects traversal, absolute, backslash, NUL, and dot paths', async () => {
    const paths = [
      '../evil',
      '/etc/passwd',
      'assets\\x',
      'a\0b',
      'assets/./x',
      'assets//x',
    ];
    for (const path of paths) {
      const zip = makeRawZip([{path, bytes: Buffer.from('x')}]);
      await expect(readFlowdocZip(zip, limits), path).rejects.toThrow(
        FlowdocError,
      );
    }
  });

  it('rejects symlinks, directories, duplicates, encryption, and bad methods', async () => {
    await expect(
      readFlowdocZip(
        makeRawZip([{path: 'a', bytes: Buffer.from('x'), mode: 0o120777}]),
        limits,
      ),
    ).rejects.toThrow(/symlink/i);
    await expect(
      readFlowdocZip(
        makeRawZip([{path: 'a', bytes: Buffer.from('x'), directory: true}]),
        limits,
      ),
    ).rejects.toThrow(/directory/i);
    await expect(
      readFlowdocZip(
        makeRawZip([
          {path: 'a', bytes: Buffer.from('1')},
          {path: 'a', bytes: Buffer.from('2')},
        ]),
        limits,
      ),
    ).rejects.toThrow(/duplicate/i);
    await expect(
      readFlowdocZip(
        makeRawZip([{path: 'a', bytes: Buffer.from('x'), encrypted: true}]),
        limits,
      ),
    ).rejects.toThrow(/encrypted/i);
    await expect(
      readFlowdocZip(
        makeRawZip([{path: 'a', bytes: Buffer.from('x'), method: 99}]),
        limits,
      ),
    ).rejects.toThrow(/compression/i);
  });

  it('enforces entry count, size, total, and compression-ratio limits', async () => {
    const zip = makeRawZip([
      {path: 'a', bytes: Buffer.from('1')},
      {path: 'b', bytes: Buffer.from('2')},
    ]);
    await expect(
      readFlowdocZip(zip, {...limits, maxEntries: 1}),
    ).rejects.toThrow(/entries/i);
    await expect(
      readFlowdocZip(zip, {...limits, maxEntryBytes: 0}),
    ).rejects.toThrow(/size/i);
    await expect(
      readFlowdocZip(zip, {...limits, maxTotalUncompressedBytes: 1}),
    ).rejects.toThrow(/total/i);
    const zeros = makeRawZip([{path: 'a', bytes: Buffer.alloc(1_000_000)}]);
    await expect(
      readFlowdocZip(zeros, {...limits, maxCompressionRatio: 5}),
    ).rejects.toThrow(/ratio/i);
  });

  it('rejects empty and truncated zips', async () => {
    await expect(readFlowdocZip(Buffer.alloc(0), limits)).rejects.toThrow(
      /ZIP/i,
    );
    const valid = await writeFlowdocZip(
      [{path: 'a', bytes: Buffer.from('x')}],
      limits,
    );
    await expect(
      readFlowdocZip(valid.subarray(0, valid.length - 10), limits),
    ).rejects.toThrow(/ZIP/i);
  });
});

describe('readFlowdocZip central directory validation', () => {
  it('validates every entry before inflating any of them', async () => {
    const zip = makeRawZip([
      {path: 'good.txt', bytes: Buffer.from('hello')},
      {path: 'evil.txt', bytes: Buffer.from('x'), mode: 0o120777},
    ]);
    const realFromBufferPromise = yauzl.fromBufferPromise;
    const openReadStreamSpies: MockInstance[] = [];
    const fromBufferPromiseSpy = vi.spyOn(yauzl, 'fromBufferPromise');

    fromBufferPromiseSpy.mockImplementation(
      async (buffer: Buffer, options?: yauzl.Options) => {
        const zipfile = await realFromBufferPromise(buffer, options);
        openReadStreamSpies.push(vi.spyOn(zipfile, 'openReadStream'));
        return zipfile;
      },
    );

    try {
      await expect(readFlowdocZip(zip, limits)).rejects.toThrow(/symlink/i);
      expect(openReadStreamSpies).toHaveLength(1);
      expect(openReadStreamSpies[0].mock.calls).toHaveLength(0);
    } finally {
      fromBufferPromiseSpy.mockRestore();
    }
  });

  it('rejects FIFO, device, and socket entries', async () => {
    const modes: Array<[string, number]> = [
      ['FIFO', 0o010600],
      ['character device', 0o020600],
      ['block device', 0o060600],
      ['socket', 0o140600],
    ];
    for (const [label, mode] of modes) {
      const zip = makeRawZip([{path: 'a', bytes: Buffer.from('x'), mode}]);
      await expectFlowdocError(
        readFlowdocZip(zip, limits),
        'UnexpectedEntry',
        /regular/i,
        label,
      );
    }
  });

  it('rejects entries without a regular Unix file type', async () => {
    const zip = makeRawZip([{path: 'a', bytes: Buffer.from('x'), mode: 0}]);
    await expectFlowdocError(
      readFlowdocZip(zip, limits),
      'UnexpectedEntry',
      /regular/i,
    );
  });

  it('rejects names that collide after NFC normalization', async () => {
    const zip = makeRawZip([
      {path: 'e\u0301vil.txt', bytes: Buffer.from('1')},
      {path: '\u00e9vil.txt', bytes: Buffer.from('2')},
    ]);
    await expectFlowdocError(
      readFlowdocZip(zip, limits),
      'DuplicateEntry',
      /duplicate/i,
    );
  });

  it('rejects entries that declare zero compressed bytes with data', async () => {
    const zip = makeRawZip([
      {
        path: 'a',
        bytes: Buffer.from('x'),
        declaredCompressedSize: 0,
        declaredUncompressedSize: 1,
      },
    ]);
    await expectFlowdocError(
      readFlowdocZip(zip, limits),
      'PayloadTooLarge',
      /ratio/i,
    );
  });

  it('accepts a stored zero-size entry as an empty file', async () => {
    const zip = makeRawZip([
      {path: 'empty.txt', bytes: Buffer.alloc(0), method: 0},
    ]);
    const files = await readFlowdocZip(zip, limits);
    expect(files.get('empty.txt')).toEqual(Buffer.alloc(0));
  });

  it('rejects stored entries with inconsistent sizes before the ratio check', async () => {
    // Error-code precedence: yauzl validates stored (method 0) entries while
    // reading the central directory and rejects inconsistent declared sizes
    // with InvalidZip before our infinite-ratio (PayloadTooLarge) check can
    // run. Either way the entry is refused before any inflation.
    const zip = makeRawZip([
      {
        path: 'a',
        bytes: Buffer.from('x'),
        method: 0,
        declaredCompressedSize: 0,
        declaredUncompressedSize: 1,
      },
    ]);
    await expectFlowdocError(readFlowdocZip(zip, limits), 'InvalidZip', /mismatch/i);
  });

  it('rejects entries whose inflated data exceeds the declared size', async () => {
    const zip = makeRawZip([
      {path: 'a', bytes: Buffer.alloc(1024), declaredUncompressedSize: 1},
    ]);
    await expectFlowdocError(
      readFlowdocZip(zip, limits),
      'InvalidZip',
      /bytes/i,
    );
  });

  it('rejects a corrupted central directory record', async () => {
    const zip = Buffer.from(makeRawZip([{path: 'a', bytes: Buffer.from('x')}]));
    const centralDirectoryOffset = zip.indexOf(
      Buffer.from([0x50, 0x4b, 0x01, 0x02]),
    );
    expect(centralDirectoryOffset).toBeGreaterThan(0);
    zip[centralDirectoryOffset + 3] ^= 0xff;
    await expectFlowdocError(
      readFlowdocZip(zip, limits),
      'InvalidZip',
      /central directory/i,
    );
  });

  it('rejects a corrupted local file header', async () => {
    const valid = await writeFlowdocZip(
      [{path: 'a', bytes: Buffer.from('x')}],
      limits,
    );
    const corrupted = Buffer.from(valid);
    corrupted[3] ^= 0xff;
    await expectFlowdocError(
      readFlowdocZip(corrupted, limits),
      'InvalidZip',
      /local file header/i,
    );
  });

  it('rejects drive-prefixed paths', async () => {
    const zip = makeRawZip([{path: 'C:evil', bytes: Buffer.from('x')}]);
    await expectFlowdocError(
      readFlowdocZip(zip, limits),
      'InvalidEntryPath',
      /path/i,
    );
  });
});

describe('openFlowdocZip selective extraction', () => {
  it('reads only requested entries and never inflates undeclared ones', async () => {
    const zipBytes = makeRawZip([
      {path: 'manifest.json', bytes: Buffer.from('{}')},
      {path: 'assets/bomb.bin', bytes: Buffer.alloc(64)},
    ]);
    const realFromBufferPromise = yauzl.fromBufferPromise;
    const openReadStreamSpies: MockInstance[] = [];
    const fromBufferPromiseSpy = vi.spyOn(yauzl, 'fromBufferPromise');
    fromBufferPromiseSpy.mockImplementation(
      async (buffer: Buffer, options?: yauzl.Options) => {
        const zipfile = await realFromBufferPromise(buffer, options);
        openReadStreamSpies.push(vi.spyOn(zipfile, 'openReadStream'));
        return zipfile;
      },
    );

    try {
      const zip = await openFlowdocZip(zipBytes, limits);
      try {
        expect(zip.paths).toEqual(['manifest.json', 'assets/bomb.bin']);
        expect(zip.has('manifest.json')).toBe(true);
        expect(zip.has('assets/other.bin')).toBe(false);
        expect((await zip.read('manifest.json')).toString()).toBe('{}');
        await expectFlowdocError(
          zip.read('assets/missing.bin'),
          'MissingEntry',
          /contain/i,
        );
      } finally {
        await zip.close();
      }
      await expectFlowdocError(
        zip.read('manifest.json'),
        'InternalStateUnavailable',
        /closed/i,
      );
      expect(openReadStreamSpies).toHaveLength(1);
      expect(openReadStreamSpies[0].mock.calls).toHaveLength(1);
      const openedEntry = openReadStreamSpies[0].mock.calls[0][0] as yauzl.Entry;
      expect(openedEntry.fileName).toBe('manifest.json');
    } finally {
      fromBufferPromiseSpy.mockRestore();
    }
  });

  it('rejects entries outside the allowed set before inflating anything', async () => {
    const zipBytes = makeRawZip([
      {path: 'manifest.json', bytes: Buffer.from('{}')},
      {path: 'evil.bin', bytes: Buffer.from('x')},
    ]);
    const realFromBufferPromise = yauzl.fromBufferPromise;
    const openReadStreamSpies: MockInstance[] = [];
    const fromBufferPromiseSpy = vi.spyOn(yauzl, 'fromBufferPromise');
    fromBufferPromiseSpy.mockImplementation(
      async (buffer: Buffer, options?: yauzl.Options) => {
        const zipfile = await realFromBufferPromise(buffer, options);
        openReadStreamSpies.push(vi.spyOn(zipfile, 'openReadStream'));
        return zipfile;
      },
    );

    try {
      await expectFlowdocError(
        readFlowdocZip(zipBytes, limits, ['manifest.json']),
        'UnexpectedEntry',
        /unexpected/i,
      );
      expect(openReadStreamSpies).toHaveLength(1);
      expect(openReadStreamSpies[0].mock.calls).toHaveLength(0);
    } finally {
      fromBufferPromiseSpy.mockRestore();
    }
  });

  it('reads the full archive when every entry is declared', async () => {
    const zipBytes = await writeFlowdocZip(
      [
        {path: 'manifest.json', bytes: Buffer.from('{}')},
        {path: 'document.json', bytes: Buffer.from('{}')},
      ],
      limits,
    );
    const files = await readFlowdocZip(zipBytes, limits, [
      'document.json',
      'manifest.json',
    ]);
    expect([...files.keys()]).toEqual(['manifest.json', 'document.json']);
  });
});

describe('writeFlowdocZip', () => {
  it('stores assets uncompressed and deflates other files', async () => {
    const assets = await writeFlowdocZip(
      [{path: 'assets/a.png', bytes: Buffer.alloc(64, 1)}],
      limits,
    );
    expect(assets.readUInt16LE(8)).toBe(0);
    const files = await writeFlowdocZip(
      [{path: 'document.json', bytes: Buffer.alloc(64, 1)}],
      limits,
    );
    expect(files.readUInt16LE(8)).toBe(8);
  });

  it('writes deterministic archives for identical input', async () => {
    const entries = [
      {path: 'manifest.json', bytes: Buffer.from('{}'.padEnd(4096, ' '))},
      {path: 'assets/a.png', bytes: Buffer.alloc(64, 7)},
    ];
    const first = await writeFlowdocZip(entries, limits);
    const second = await writeFlowdocZip(entries, limits);
    expect(second.equals(first)).toBe(true);
  });

  it('round-trips an empty archive', async () => {
    const bytes = await writeFlowdocZip([], limits);
    const files = await readFlowdocZip(bytes, limits);
    expect(files.size).toBe(0);
  });

  it('rejects invalid paths and duplicates', async () => {
    for (const path of ['../evil', '/etc/passwd', 'assets\\x', 'a\0b', 'C:x']) {
      await expect(
        writeFlowdocZip([{path, bytes: Buffer.from('x')}], limits),
        path,
      ).rejects.toThrow(FlowdocError);
    }
    await expectFlowdocError(
      writeFlowdocZip(
        [
          {path: 'a', bytes: Buffer.from('1')},
          {path: 'a', bytes: Buffer.from('2')},
        ],
        limits,
      ),
      'DuplicateEntry',
      /duplicate/i,
    );
  });

  it('enforces entry count, size, and total limits', async () => {
    await expect(
      writeFlowdocZip([{path: 'a', bytes: Buffer.from('x')}], {
        ...limits,
        maxEntries: 0,
      }),
    ).rejects.toThrow(/entries/i);
    await expect(
      writeFlowdocZip([{path: 'a', bytes: Buffer.from('xx')}], {
        ...limits,
        maxEntryBytes: 1,
      }),
    ).rejects.toThrow(/size/i);
    await expect(
      writeFlowdocZip(
        [
          {path: 'a', bytes: Buffer.from('x')},
          {path: 'b', bytes: Buffer.from('x')},
        ],
        {...limits, maxTotalUncompressedBytes: 1},
      ),
    ).rejects.toThrow(/total/i);
  });

  it('preflights the input size before building anything', async () => {
    const entries = Array.from({length: 100}, (_, index) => ({
      path: `f${index}.bin`,
      bytes: Buffer.alloc(10_000),
    }));
    const addBufferSpy = vi.spyOn(yazl.ZipFile.prototype, 'addBuffer');
    try {
      await expectFlowdocError(
        writeFlowdocZip(entries, {...limits, maxBytes: 5_000}),
        'PayloadTooLarge',
        /maximum archive size/i,
      );
      expect(addBufferSpy).not.toHaveBeenCalled();
    } finally {
      addBufferSpy.mockRestore();
    }
  });

  it('stops a stored build at the output cap before adding every entry', async () => {
    const entries = Array.from({length: 200}, (_, index) => ({
      path: `assets/f${index}.bin`,
      bytes: Buffer.alloc(45),
    }));
    const addBufferSpy = vi.spyOn(yazl.ZipFile.prototype, 'addBuffer');
    try {
      const error = await expectFlowdocError(
        writeFlowdocZip(entries, {...limits, maxBytes: 10_000}),
        'PayloadTooLarge',
        /maximum archive size.*after \d+ bytes/i,
      );
      const abortedAt = Number(/after (\d+) bytes/.exec(error.message)![1]);
      expect(abortedAt).toBeGreaterThan(10_000);
      expect(abortedAt).toBeLessThanOrEqual(10_000 + 1_024);
      expect(addBufferSpy.mock.calls.length).toBeGreaterThan(30);
      expect(addBufferSpy.mock.calls.length).toBeLessThan(entries.length);
    } finally {
      addBufferSpy.mockRestore();
    }
  });

  it('stops a deflated build at the output cap before adding every entry', async () => {
    const entries = Array.from({length: 600}, (_, index) => ({
      path: `f${index}`,
      bytes: Buffer.from([index % 256]),
    }));
    const addBufferSpy = vi.spyOn(yazl.ZipFile.prototype, 'addBuffer');
    try {
      const error = await expectFlowdocError(
        writeFlowdocZip(entries, {...limits, maxBytes: 8_000}),
        'PayloadTooLarge',
        /maximum archive size.*after \d+ bytes/i,
      );
      const abortedAt = Number(/after (\d+) bytes/.exec(error.message)![1]);
      expect(abortedAt).toBeGreaterThan(8_000);
      expect(abortedAt).toBeLessThanOrEqual(8_000 + 1_024);
      expect(addBufferSpy.mock.calls.length).toBeGreaterThan(50);
      expect(addBufferSpy.mock.calls.length).toBeLessThan(entries.length);
    } finally {
      addBufferSpy.mockRestore();
    }
  });
});
