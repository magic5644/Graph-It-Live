/**
 * TOON (Token-Oriented Object Notation) Format
 * 
 * A compact serialization format designed to reduce token consumption
 * for large structured data in LLM contexts.
 * 
 * Format Structure:
 * - Header: objectName(key1,key2,key3)
 * - Data: One line per object: [value1,value2,value3]
 * - Arrays: Nested arrays joined with pipe | delimiter
 * 
 * Example:
 * ```
 * files(file,deps)
 * [main.ts,[fs|path]]
 * [utils.ts,[os]]
 * ```
 * 
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import { encode } from 'gpt-tokenizer/encoding/cl100k_base';

/**
 * Options for TOON serialization
 */
export interface ToonOptions {
  /** Name of the object type (default: 'data') */
  objectName?: string;
  /** Whether to escape special characters (default: true) */
  escapeValues?: boolean;
}

/** Characters written with a backslash: delimiters, the backslash itself, and control characters. */
const ESCAPED_CHARACTERS = /[\\,[\]|\p{Cc}]/gu;
/** Characters after a backslash that stand for themselves: backslash, comma, brackets, pipe. */
const ESCAPED_DELIMITERS = String.raw`\,[]|`;
const ESCAPED_CODE_POINT = /^\{([0-9a-fA-F]{1,6})\}/;

/**
 * Escape special characters in TOON values: `\`, `,`, `[`, `]`, `|` get a backslash,
 * newline and carriage return become `\n` and `\r`, other control characters `\u{XXXX}`,
 * so a value always stays on its own line.
 */
function escapeValue(value: string): string {
  return value.replaceAll(ESCAPED_CHARACTERS, (character) => {
    if (character === '\n') return String.raw`\n`;
    if (character === '\r') return String.raw`\r`;
    if (/\p{Cc}/u.test(character)) {
      const hex = (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
      return String.raw`\u{${hex}}`;
    }
    return `\\${character}`;
  });
}

/** Character a `\u{XXXX}` sequence at `value[index]` (the `u`) stands for, with the sequence length. */
function readCodePointEscape(value: string, index: number): { text: string; length: number } | null {
  const match = ESCAPED_CODE_POINT.exec(value.slice(index + 1, index + 10));
  if (!match) return null;
  const codePoint = Number.parseInt(match[1], 16);
  return codePoint <= 0x10ffff ? { text: String.fromCodePoint(codePoint), length: 1 + match[0].length } : null;
}

/**
 * Unescape special characters in TOON values, in one left-to-right pass.
 * An unknown escape such as `\a` is kept as written.
 */
function unescapeValue(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    const next = value[index + 1];
    if (character !== '\\' || next === undefined) {
      result += character;
      continue;
    }
    const codePoint = next === 'u' ? readCodePointEscape(value, index + 1) : null;
    if (codePoint) {
      result += codePoint.text;
      index += codePoint.length;
    } else if (next === 'n' || next === 'r') {
      result += next === 'n' ? '\n' : '\r';
      index += 1;
    } else if (ESCAPED_DELIMITERS.includes(next)) {
      result += next;
      index += 1;
    } else {
      result += character;
    }
  }
  return result;
}

/**
 * Convert any value to TOON string representation
 */
function valueToToon(value: unknown, options: ToonOptions): string {
  if (value === null || value === undefined) {
    return '';
  }

  if (Array.isArray(value)) {
    // Join array items with pipe delimiter
    return value.map(item => valueToToon(item, options)).join('|');
  }

  if (typeof value === 'object') {
    // Convert object to JSON string
    const jsonStr = JSON.stringify(value);
    return options.escapeValues ? escapeValue(jsonStr) : jsonStr;
  }

  // Primitive values (string, number, boolean)
  if (typeof value === 'string') {
    return options.escapeValues ? escapeValue(value) : value;
  }

  // Numbers and booleans can be safely converted (objects are already handled above)
  const strValue = String(value);
  return options.escapeValues ? escapeValue(strValue) : strValue;
}

/**
 * Check if a string contains unescaped pipe characters
 */
function hasUnescapedPipe(str: string): boolean {
  let escaped = false;
  
  // Using for-of loop with entries to track escape sequences
  for (const [, char] of Array.from(str).entries()) {
    if (escaped) {
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === '|') {
      return true;
    }
  }
  
  return false;
}

/**
 * Split string by unescaped pipe characters
 */
function splitByUnescapedPipe(str: string): string[] {
  const parts: string[] = [];
  let currentPart = '';
  let escaped = false;
  
  // Using for-of loop with entries to track escape sequences
  for (const [, char] of Array.from(str).entries()) {
    if (escaped) {
      currentPart += char;
      escaped = false;
    } else if (char === '\\') {
      currentPart += char;
      escaped = true;
    } else if (char === '|') {
      parts.push(currentPart);
      currentPart = '';
    } else {
      currentPart += char;
    }
  }
  
  parts.push(currentPart);
  return parts;
}

/**
 * Parse a single TOON value (non-array)
 */
function parseSingleValue(unescaped: string): unknown {
  // Try to parse as JSON (for objects)
  if (unescaped.startsWith('{') || unescaped.startsWith('[')) {
    try {
      return JSON.parse(unescaped);
    } catch {
      // Not valid JSON, return as string
      return unescaped;
    }
  }

  // Try to parse as number
  if (/^-?\d+\.?\d*$/.test(unescaped)) {
    return Number.parseFloat(unescaped);
  }

  // Try to parse as boolean
  if (unescaped === 'true') {
    return true;
  }
  if (unescaped === 'false') {
    return false;
  }

  // Return as string
  return unescaped;
}

/**
 * Parse TOON value back to original type
 */
function toonToValue(toonStr: string, options: ToonOptions): unknown {
  if (toonStr === '') {
    return '';  // Empty string is empty string, not null
  }

  // Check if it contains UNESCAPED pipes (array delimiter)
  if (hasUnescapedPipe(toonStr)) {
    // Split by unescaped pipes and recursively parse each part
    const parts = splitByUnescapedPipe(toonStr);
    return parts.map(item => toonToValue(item, { ...options, escapeValues: options.escapeValues }));
  }

  // Unescape the value
  const unescaped = options.escapeValues ? unescapeValue(toonStr) : toonStr;

  // Parse single value
  return parseSingleValue(unescaped);
}

/**
 * Convert a JSON array of objects to TOON format
 * 
 * @param data - Array of objects to convert
 * @param options - Serialization options
 * @returns TOON-formatted string
 * 
 * @example
 * ```typescript
 * const data = [
 *   { file: 'main.ts', deps: ['fs', 'path'] },
 *   { file: 'utils.ts', deps: ['os'] }
 * ];
 * const toon = jsonToToon(data, { objectName: 'files' });
 * // Returns:
 * // files(file,deps)
 * // [main.ts,[fs|path]]
 * // [utils.ts,[os]]
 * ```
 */
export function jsonToToon(data: unknown[], options: ToonOptions = {}): string {
  const opts: Required<ToonOptions> = {
    objectName: options.objectName ?? 'data',
    escapeValues: options.escapeValues ?? true,
  };

  // Empty array
  if (data.length === 0) {
    return `${opts.objectName}()\n`;
  }

  const firstItem = data[0];
  if (typeof firstItem !== 'object' || firstItem === null || Array.isArray(firstItem)) {
    throw new Error('TOON format requires an array of objects');
  }

  // Union of keys across rows: optional fields absent from the first row
  // (e.g. parentSymbolId on a later method) must not be dropped.
  const keys = [...new Set(data.flatMap(item =>
    typeof item === 'object' && item !== null ? Object.keys(item) : [],
  ))];

  // Build header
  const header = `${opts.objectName}(${keys.join(',')})`;
  
  // Build data lines
  const lines = data.map(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error('All items must be objects');
    }

    const values = keys.map(key => {
      const value = (item as Record<string, unknown>)[key];
      return valueToToon(value, opts);
    });

    return `[${values.join(',')}]`;
  });

  return [header, ...lines].join('\n');
}

/**
 * Parse TOON header line to extract keys
 */
function parseHeader(headerLine: string): string[] {
  const headerRegex = /^(\w+)\((.*)\)$/;
  const headerMatch = headerRegex.exec(headerLine);
  
  if (!headerMatch) {
    throw new Error(`Invalid TOON header: ${headerLine}`);
  }

  return headerMatch[2] ? headerMatch[2].split(',') : [];
}

/**
 * Split data line by unescaped commas
 */
function splitDataLine(content: string): string[] {
  const values: string[] = [];
  let currentValue = '';
  let escaped = false;
  
  // Using for-of loop with entries to track escape sequences
  for (const [, char] of Array.from(content).entries()) {
    if (escaped) {
      currentValue += char;
      escaped = false;
    } else if (char === '\\') {
      currentValue += char;
      escaped = true;
    } else if (char === ',') {
      values.push(currentValue);
      currentValue = '';
    } else {
      currentValue += char;
    }
  }
  
  // Add the last value
  values.push(currentValue);
  return values;
}

/**
 * Parse a single data line into an object
 */
function parseDataLine(line: string, keys: string[], options: Required<ToonOptions>, lineNumber: number): Record<string, unknown> {
  if (!line.startsWith('[') || !line.endsWith(']')) {
    throw new Error(`Invalid TOON data line: ${line}`);
  }

  const content = line.slice(1, -1); // Remove brackets
  const values = splitDataLine(content);

  // Check if number of values matches number of keys
  if (values.length !== keys.length) {
    throw new Error(
      `Value count mismatch at line ${lineNumber}: expected ${keys.length} values, got ${values.length}`
    );
  }

  // Build object
  const obj: Record<string, unknown> = {};
  for (let k = 0; k < keys.length; k++) {
    obj[keys[k]] = toonToValue(values[k], options);
  }

  return obj;
}

/**
 * Parse TOON format back to JSON array of objects
 * 
 * @param toonStr - TOON-formatted string
 * @param options - Parsing options
 * @returns Array of objects
 * 
 * @example
 * ```typescript
 * const toon = `files(file,deps)
 * [main.ts,[fs|path]]
 * [utils.ts,[os]]`;
 * const data = toonToJson(toon);
 * // Returns:
 * // [
 * //   { file: 'main.ts', deps: ['fs', 'path'] },
 * //   { file: 'utils.ts', deps: ['os'] }
 * // ]
 * ```
 */
export function toonToJson(toonStr: string, options: ToonOptions = {}): unknown[] {
  const opts: Required<ToonOptions> = {
    objectName: options.objectName ?? 'data',
    escapeValues: options.escapeValues ?? true,
  };

  const lines = toonStr.trim().split('\n');
  
  if (lines.length === 0) {
    return [];
  }

  // Parse header line
  const keys = parseHeader(lines[0]);
  
  // Empty dataset
  if (keys.length === 0) {
    return [];
  }

  // Parse data lines
  const result: unknown[] = [];
  
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    
    if (!line) {
      continue; // Skip empty lines
    }

    result.push(parseDataLine(line, keys, opts, i + 1));
  }

  return result;
}

/**
 * Count the tokens of a string with the cl100k_base encoding: exact for that
 * OpenAI tokenizer, an estimate for other models. Replaces the previous
 * chars/4 heuristic.
 *
 * @param str - String to tokenize
 * @returns Number of tokens (0 for an empty string)
 */
export function estimateTokens(str: string): number {
  if (str.length === 0) return 0;
  return encode(str).length;
}

/**
 * Estimate token savings when using TOON vs JSON
 *
 * @param jsonStr - JSON string to compare
 * @param toonStr - TOON string to compare
 * @returns Object with token counts and savings percentage
 */
export function estimateTokenSavings(jsonStr: string, toonStr: string): {
  jsonTokens: number;
  toonTokens: number;
  savings: number;
  savingsPercent: number;
} {
  const jsonTokens = estimateTokens(jsonStr);
  const toonTokens = estimateTokens(toonStr);
  const savings = jsonTokens - toonTokens;
  // Guard against division by zero when jsonStr has no tokens.
  const savingsPercent = jsonTokens === 0 ? 0 : (savings / jsonTokens) * 100;

  return {
    jsonTokens,
    toonTokens,
    savings,
    savingsPercent,
  };
}
