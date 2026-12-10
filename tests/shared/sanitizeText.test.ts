import { describe, expect, it } from 'vitest';
import { sanitizeText as diagramSanitize } from '@/analyzer/diagram/architectureDiagram';
import { sanitizeText } from '@/shared/sanitizeText';

describe('sanitizeText', () => {
  it('replaces control, bidi and noncharacters, and lone surrogates', () => {
    expect(sanitizeText('a\u001b[2J\u202Eb\uFFFE\ud800')).toBe('a�[2J�b��');
    expect(sanitizeText('plain/path.cs')).toBe('plain/path.cs');
  });
  it('is the very function the diagrams use (one sanitizer)', () => {
    expect(diagramSanitize).toBe(sanitizeText);
  });
});
