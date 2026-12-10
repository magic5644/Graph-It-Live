/** Text XML accepts, read as stored: lone surrogates, control characters, bidi overrides and the noncharacters U+FFFE/U+FFFF replaced with U+FFFD. */
export const sanitizeText = (text: string) => text.toWellFormed().replaceAll(/[\p{Cc}\u202A-\u202E\u2066-\u2069\uFFFE\uFFFF]/gu, String.fromCodePoint(0xfffd));
