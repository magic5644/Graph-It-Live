/**
 * AST Worker Thread - Isolates ts-morph from main extension bundle
 * 
 * This worker runs in a separate thread to avoid bundling ts-morph (12MB+) 
 * in extension.js and mcpWorker.js. All AST-based analysis (SymbolAnalyzer, 
 * SignatureAnalyzer) is delegated here.
 * 
 * ## WASM Parser Usage in Worker Threads
 *
 * This worker uses WASM-based parsers (PythonSymbolAnalyzer, RustSymbolAnalyzer) 
 * for symbol extraction from Python and Rust files. The parsers require the 
 * `extensionPath` to locate WASM files in the dist/ directory.
 *
 * **Current Implementation:**
 * - Worker receives `extensionPath` via `WorkerData`
 * - Passes `extensionPath` to symbol analyzer constructors
 * - Symbol analyzers initialize WASM from extension's dist/ directory
 * - WASM files: tree-sitter.wasm, tree-sitter-python.wasm, tree-sitter-rust.wasm
 *
 * **Known Limitations:**
 * - web-tree-sitter has known compatibility issues in Node.js Worker Thread contexts
 * - WASM initialization may fail with LinkError in some environments
 * - If WASM fails, symbol extraction errors will be caught and returned to caller
 *
 * **Alternative Approach (if WASM issues persist):**
 * If WASM parsing proves unreliable in worker threads, consider delegating parsing
 * to the extension host via message passing:
 * 1. Worker sends file path and content to extension host
 * 2. Extension host performs symbol analysis (WASM works reliably in Electron)
 * 3. Extension host sends extracted symbols back to worker
 * 4. Worker returns symbols to caller
 *
 * This would add message passing overhead but ensure reliable parsing.
 *
 * @see Requirements 5.3 - Support Electron Environment (workers delegate to extension host)
 * 
 * CRITICAL: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import { parentPort, workerData } from 'node:worker_threads';
import { getLogger } from '../../shared/logger';
import { detectLanguageFromExtension } from '../../shared/utils/languageDetection';
import { isCSharpFile, isPythonFile, SignatureAnalyzer } from '../SignatureAnalyzer';
import { initCSharpSignatures } from '../languages/csharpSignatureParser';
import { initPythonSignatures } from '../languages/pythonSignatureParser';
import { SymbolAnalyzer } from '../SymbolAnalyzer';
import { NameUseSymbolAnalyzer, type NameUseLanguage } from '../languages/NameUseSymbolAnalyzer';
import { PythonSymbolAnalyzer } from '../languages/PythonSymbolAnalyzer';
import { RustSymbolAnalyzer } from '../languages/RustSymbolAnalyzer';
import { SpiderError } from '../types';
import type { WorkerRequest, WorkerResponse } from './AstWorkerProtocol';

// Worker data
interface WorkerData {
  /** Workspace root: bounds the external `<template src>` files a Vue template analysis reads. */
  rootDir?: string;
  /**
   * Path to the VS Code extension directory.
   * Required for WASM parser initialization (locating .wasm files in dist/).
   *
   * **IMPORTANT:** This must be provided by the extension host when creating the worker.
   * Without it, WASM parsers (PythonSymbolAnalyzer, RustSymbolAnalyzer) cannot 
   * initialize and symbol extraction for Python/Rust files will fail.
   *
   * Example: context.extensionPath from VS Code extension activation
   *
   * @see Requirements 5.3 - Support Electron Environment
   */
  extensionPath?: string;
}

const data = workerData as WorkerData;
const extensionPath = data.extensionPath ?? process.cwd();

// Initialize analyzers
const log = getLogger('AstWorker');
const symbolAnalyzer = new SymbolAnalyzer(data.rootDir, { maxFiles: 100 });

// Initialize WASM-based symbol analyzers with extensionPath
// The extensionPath is required for Python and Rust analyzers to locate WASM files
// in the extension's dist/ directory (tree-sitter-python.wasm, tree-sitter-rust.wasm)
// If extensionPath is not provided, WASM initialization will fail and symbol extraction
// for Python/Rust files will throw errors (caught in handleMessage)
const pythonSymbolAnalyzer = new PythonSymbolAnalyzer(undefined, extensionPath);
const rustSymbolAnalyzer = new RustSymbolAnalyzer(undefined, extensionPath);
// Go, Java: exports and written names for the dead-code scan (ADR-699), created on first use.
const nameUseAnalyzers = new Map<NameUseLanguage, NameUseSymbolAnalyzer>();
function nameUseAnalyzer(language: NameUseLanguage): NameUseSymbolAnalyzer {
  let analyzer = nameUseAnalyzers.get(language);
  if (!analyzer) {
    analyzer = new NameUseSymbolAnalyzer(language, extensionPath, data.rootDir);
    nameUseAnalyzers.set(language, analyzer);
  }
  return analyzer;
}
const signatureAnalyzer = new SignatureAnalyzer(data.rootDir);

/**
 * Detect language based on file extension
 */
function detectLanguage(filePath: string): 'python' | 'rust' | 'typescript' | NameUseLanguage {
  const language = detectLanguageFromExtension(filePath);
  if (language === 'go' || language === 'java') {
    return language;
  }
  // A `.csproj` is a project file, not C# source.
  if (language === 'csharp' && /\.cs$/i.test(filePath)) {
    return 'csharp';
  }
  if (language === 'python') {
    return 'python';
  }
  if (language === 'rust') {
    return 'rust';
  }
  return 'typescript';
}

/** The C# and Python grammars load once per worker; reading and comparing signatures stays synchronous. */
async function loadSignatureGrammar(filePath: string): Promise<void> {
  if (isCSharpFile(filePath)) await initCSharpSignatures(extensionPath);
  if (isPythonFile(filePath)) await initPythonSignatures(extensionPath);
}

/**
 * Handle incoming messages from the parent thread
 */
async function handleMessage(message: WorkerRequest): Promise<void> {
  try {
    let result: unknown;

    switch (message.type) {
      case 'analyzeFile': {
        const language = detectLanguage(message.filePath);
        // Use language-specific analyzers for Python and Rust (WASM-based)
        // For TypeScript/JavaScript, use ts-morph-based SymbolAnalyzer
        //
        // **WASM Error Handling:**
        // If WASM initialization fails (e.g., missing .wasm files, LinkError in Node.js),
        // the analyzer will throw an error which is caught by the outer try-catch
        // and returned as an error response to the caller.
        //
        // **Parser Initialization:**
        // WASM parsers must be initialized before calling analyzeFileContent().
        // In test environments where WASM doesn't work, tests should mock the worker
        // or skip Python/Rust analysis tests.
        if (language === 'python') {
          await pythonSymbolAnalyzer.ensureInitialized();
          const { symbols, dependencies } = pythonSymbolAnalyzer.analyzeFileContent(
            message.filePath,
            message.content
          );
          result = { symbols, dependencies };
        } else if (language === 'rust') {
          await rustSymbolAnalyzer.ensureInitialized();
          const { symbols, dependencies } = rustSymbolAnalyzer.analyzeFileContent(
            message.filePath,
            message.content
          );
          result = { symbols, dependencies };
        } else if (language === 'go' || language === 'java' || language === 'csharp') {
          const analyzer = nameUseAnalyzer(language);
          await analyzer.ensureInitialized();
          result = analyzer.analyzeFileContent(message.filePath, message.content);
        } else {
          const { symbols, dependencies } = symbolAnalyzer.analyzeFileContent(
            message.filePath,
            message.content
          );
          result = { symbols, dependencies };
        }
        break;
      }

      case 'getInternalExportDeps': {
        const graph = symbolAnalyzer.getInternalExportDependencyGraph(
          message.filePath,
          message.content
        );
        // Convert Map to plain object for serialization
        result = Object.fromEntries(
          Array.from(graph.entries()).map(([k, v]) => [k, Array.from(v)])
        );
        break;
      }

      case 'extractSignatures': {
        await loadSignatureGrammar(message.filePath);
        result = signatureAnalyzer.extractSignatures(message.filePath, message.content);
        break;
      }

      case 'extractInterfaceMembers': {
        const members = signatureAnalyzer.extractInterfaceMembers(
          message.filePath,
          message.content
        );
        // Convert Map to plain object for serialization
        result = Object.fromEntries(members);
        break;
      }

      case 'extractTypeAliases': {
        result = signatureAnalyzer.extractTypeAliases(message.filePath, message.content);
        break;
      }

      case 'compareSignatures': {
        result = signatureAnalyzer.compareSignatures(message.oldSig, message.newSig);
        break;
      }

      case 'analyzeBreakingChanges': {
        await loadSignatureGrammar(message.filePath);
        result = signatureAnalyzer.analyzeBreakingChanges(
          message.filePath,
          message.oldContent,
          message.newContent,
          message.symbolName
        );
        break;
      }

      case 'reset': {
        symbolAnalyzer.reset();
        result = { success: true };
        break;
      }

      case 'getFileCount': {
        result = symbolAnalyzer.getFileCount();
        break;
      }

      default: {
        const exhaustive: never = message;
        throw new Error(`Unknown message type: ${JSON.stringify(exhaustive)}`);
      }
    }

    // Send success response
    const response: WorkerResponse = {
      type: 'success',
      id: message.id,
      result,
    };
    parentPort?.postMessage(response);
  } catch (error) {
    // Send error response
    const errorMessage = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    const response: WorkerResponse = {
      type: 'error',
      id: message.id,
      error: errorMessage,
      stack,
      ...(error instanceof SpiderError ? { code: error.code } : {}),
    };
    parentPort?.postMessage(response);
  }
}

// Listen for messages from parent thread
if (parentPort) {
  parentPort.on('message', (message: WorkerRequest) => {
    void handleMessage(message);
  });
} else {
  log.error('parentPort is null - worker not properly initialized');
  process.exit(1);
}

// Export types for use in AstWorkerHost
export type {
    InterfaceMemberInfo, SignatureComparisonResult, SignatureInfo, TypeAliasInfo
} from '../SignatureAnalyzer';
export type { SymbolDependency, SymbolInfo } from '../types';
export type { WorkerRequest, WorkerResponse };
