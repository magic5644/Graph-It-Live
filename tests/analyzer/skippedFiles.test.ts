import { describe, expect, it } from 'vitest';
import { SpiderError, SpiderErrorCode } from '@/analyzer/types';
import { describeSkippedFiles, isSkipError, relativeSkippedFiles, skipReason, skipSentence } from '@/analyzer/utils/skippedFiles';

const MB = 1024 * 1024;
const tooLarge = (sizes?: { sizeBytes: number; limitBytes: number }) => new SpiderError('File too large', SpiderErrorCode.FILE_TOO_LARGE, { ...sizes });
const timedOut = (timeoutMs?: number) => new SpiderError('File read timed out', SpiderErrorCode.TIMEOUT, { timeoutMs });

describe('skipSentence', () => {
  it('names size and limit', () => {
    expect(skipSentence(tooLarge({ sizeBytes: Math.round(6.3 * MB), limitBytes: 5 * MB }), 'Foo.cs')).toBe('Foo.cs is too large to analyse (6.3MB, limit 5.0MB)');
  });

  it('no-size and no-ms fallbacks never invent a number', () => {
    expect(skipSentence(tooLarge(), 'Foo.cs')).toBe('Foo.cs is too large to analyse');
    // A size without its limit is half a statement: no parenthesis either.
    expect(skipSentence(new SpiderError('x', SpiderErrorCode.FILE_TOO_LARGE, { sizeBytes: 10 }), 'Foo.cs')).toBe('Foo.cs is too large to analyse');
    expect(skipSentence(timedOut(), 'Foo.cs')).toBe('Foo.cs timed out while being read');
  });

  it('timeout in seconds from 1000 ms, ms under 1000 prints ms', () => {
    expect(skipSentence(timedOut(30_000), 'Foo.cs')).toBe('Foo.cs took longer than 30 s to read');
    expect(skipSentence(timedOut(1500), 'Foo.cs')).toBe('Foo.cs took longer than 1.5 s to read');
    expect(skipSentence(timedOut(1000), 'Foo.cs')).toBe('Foo.cs took longer than 1 s to read');
    expect(skipSentence(timedOut(999), 'Foo.cs')).toBe('Foo.cs took longer than 999 ms to read');
  });

  it('escapes ESC, U+202E and newline in the name (A9)', () => {
    const sentence = skipSentence(tooLarge(), 'a\u001B[31m\u202Eb\nc.cs');
    expect(sentence).toBe(String.raw`a\u{1B}[31m\u{202E}b\u{A}c.cs is too large to analyse`);
    expect(sentence).not.toMatch(/[\u001B\u202E\n]/u);
  });

  it('caps a 5,000-char name at 200 chars before escaping (A9, A15a)', () => {
    expect(skipSentence(tooLarge(), `${'x'.repeat(5000)}.cs`)).toBe(`${'x'.repeat(200)} is too large to analyse`);
    // A control character at the cut is escaped whole or cut whole, never half an escape.
    const atCut = skipSentence(timedOut(), `${'x'.repeat(199)}\u202E${'y'.repeat(10)}`);
    expect(atCut).toBe(String.raw`${'x'.repeat(199)}\u{202E} timed out while being read`);
  });
});

describe('isSkipError', () => {
  it('is true only for a SpiderError coded FILE_TOO_LARGE or TIMEOUT', () => {
    expect(isSkipError(tooLarge())).toBe(true);
    expect(isSkipError(timedOut())).toBe(true);
    expect(isSkipError(new SpiderError('x', SpiderErrorCode.PARSE_ERROR))).toBe(false);
    expect(isSkipError(new SpiderError('outside the workspace', SpiderErrorCode.PERMISSION_DENIED))).toBe(false);
  });

  it('never reads a code from a plain error message (A13)', () => {
    expect(isSkipError(new Error('File path is outside workspace: /ws/timeout/a.cs'))).toBe(false);
    expect(isSkipError(new Error('too large'))).toBe(false);
    expect(isSkipError(Object.assign(new Error('EFBIG'), { code: 'EFBIG' }))).toBe(false);
    expect(isSkipError(undefined)).toBe(false);
    expect(isSkipError({ code: SpiderErrorCode.TIMEOUT })).toBe(false);
  });
});

describe('skipReason', () => {
  it("TIMEOUT is 'timed out'; too large unchanged", () => {
    expect(skipReason(timedOut(30_000), '/ws/a.cs')).toBe('timed out');
    expect(skipReason(tooLarge(), '/ws/a.cs')).toBe('too large');
  });

  it("describeSkippedFiles words it; 'timed out' survives relativeSkippedFiles", () => {
    const files = relativeSkippedFiles([{ file: '/ws/src/a.cs', reason: skipReason(timedOut(), '/ws/src/a.cs') }], '/ws');
    expect(files).toEqual([{ file: 'src/a.cs', reason: 'timed out' }]);
    expect(describeSkippedFiles(files)).toBe('1 file skipped: src/a.cs (timed out). The other files are still indexed.');
  });
});

describe('describeSkippedFiles count', () => {
  it('a total above the listed entries is counted in the "more" part', () => {
    const listed = Array.from({ length: 50 }, (_, index) => ({ file: `f${index}.cs`, reason: 'too large' }));
    expect(describeSkippedFiles(listed, 120)).toBe('120 files skipped: f0.cs (too large), f1.cs (too large), f2.cs (too large), f3.cs (too large), f4.cs (too large), and 115 more. The other files are still indexed.');
  });

  it('default count is the list length, zero is null', () => {
    expect(describeSkippedFiles([{ file: 'a.cs', reason: 'too large' }, { file: 'b.cs', reason: 'timed out' }])).toBe('2 files skipped: a.cs (too large), b.cs (timed out). The other files are still indexed.');
    expect(describeSkippedFiles([])).toBeNull();
  });
});
