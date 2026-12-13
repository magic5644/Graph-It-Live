/** Shared result types of the signature comparison; a module of its own so the C# comparison needs no import of SignatureAnalyzer. */

/**
 * Types of breaking changes that can be detected
 */
export type BreakingChangeType =
  | 'parameter-added-required'     // New required parameter added
  | 'parameter-removed'            // Parameter removed
  | 'parameter-type-changed'       // Parameter type changed
  | 'parameter-optional-to-required' // Optional param became required
  | 'return-type-changed'          // Return type changed
  | 'visibility-reduced'           // public → private/protected
  | 'member-removed'               // Interface/class member removed
  | 'member-renamed'               // Interface/class member renamed
  | 'member-type-changed'          // Interface/class member type changed
  | 'member-optional-to-required'  // Optional member became required
  | 'type-alias-changed'           // Type alias definition changed
  | 'member-added'                 // Union or enum gained members: exhaustive consumers stop compiling
  | 'symbol-moved'                 // Removed here, declared by another changed file (review_pr)
  | 'parameter-modifier-changed'   // C#: ref/out/in/ref readonly/scoped/params/this added, removed or changed
  | 'modifier-changed';            // C#: static, abstract, sealed, virtual, required, readonly, type kind, generic constraints

/**
 * Represents a detected breaking change
 */
export interface BreakingChange {
  type: BreakingChangeType;
  symbolName: string;
  description: string;
  severity: 'error' | 'warning';
  oldValue?: string;
  newValue?: string;
  line?: number;
  /**
   * Set when the removed parameter could be omitted (optional, defaulted or rest):
   * only a call passing at least this many arguments breaks.
   */
  breaksCallsWithArgs?: number;
}

/**
 * Result of signature comparison
 */
export interface SignatureComparisonResult {
  symbolName: string;
  hasBreakingChanges: boolean;
  breakingChanges: BreakingChange[];
  nonBreakingChanges: string[];
}
