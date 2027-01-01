import { describe, expect, it } from 'vitest';
import { parseDocIdFromPath } from '../../src/path';

const DOC_ID = '11111111-1111-4111-8111-111111111111';

describe('parseDocIdFromPath', () => {
  it('extracts the docId from /ws/{docId} and ignores the query string', () => {
    expect(parseDocIdFromPath(`/ws/${DOC_ID}`)).toBe(DOC_ID);
    expect(parseDocIdFromPath(`/ws/${DOC_ID}?token=abc.def.ghi`)).toBe(DOC_ID);
    expect(parseDocIdFromPath('/ws/doc-1')).toBe('doc-1');
  });

  it('percent-decodes the segment', () => {
    expect(parseDocIdFromPath('/ws/doc%2D1')).toBe('doc-1');
    expect(parseDocIdFromPath('/ws/hello%20world')).toBe('hello world');
    // A percent-encoded slash is a single raw segment; the decoded value is
    // rejected later by UUID validation (not by the path parser).
    expect(parseDocIdFromPath('/ws/a%2Fb')).toBe('a/b');
  });

  it('returns null for anything that is not exactly one segment under /ws/', () => {
    const invalid = [
      undefined,
      '',
      '/',
      '/ws',
      '/ws/',
      '/ws//',
      '/ws/a/b',
      `/ws/${DOC_ID}/`,
      `/ws/${DOC_ID}/extra`,
      `/other/${DOC_ID}`,
      `/healthz`,
      '/ws/%E0%A4%A', // malformed percent-encoding
    ];
    for (const url of invalid) {
      expect(parseDocIdFromPath(url), String(url)).toBeNull();
    }
  });
});
