/**
 * AstWorkerHost - Manages the AST Worker Thread lifecycle
 * 
 * Provides a Promise-based API for communicating with the AstWorker.
 * Handles worker spawning, message routing, and error handling.
 * 
 * CRITICAL: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { getLogger } from '../../shared/logger';
import type {
  InterfaceMemberInfo,
  SignatureComparisonResult,
  SignatureInfo,
  TypeAliasInfo,
} from '../SignatureAnalyzer';
import { SpiderError, type NameUses, type SymbolDependency, type SymbolInfo } from '../types';
import type { WorkerRequest, WorkerResponse } from './AstWorkerProtocol';

const log = getLogger('AstWorkerHost');

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Host for the AST Worker - provides a Promise-based API
 */
export class AstWorkerHost {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private readonly workerPath: string;
  private readonly extensionPath?: string;
  private readonly rootDir?: string;
  private isStopping = false;
  private isDisposed = false;
  private stopPromise: Promise<void> | null = null;
  private build: string | undefined;

  /**
   * @param workerPath - Absolute path to the compiled astWorker.js bundle
   * @param extensionPath - Absolute path to the extension directory (for WASM files)
   * @param rootDir - Workspace root, bounding the external Vue `<template src>` files the worker reads
   */
  constructor(workerPath?: string, extensionPath?: string, rootDir?: string) {
    this.extensionPath = extensionPath;
    this.rootDir = rootDir;
    // Default to dist/astWorker.js relative to __dirname
    // When running from dist/extension.js: __dirname = dist/, so look for ./astWorker.js
    // When running from src/analyzer/ast/: __dirname = src/analyzer/ast/, so look for ../../../dist/astWorker.js
    // When running from tests: __dirname = out-webview/tests/analyzer/, so look for ../../../dist/astWorker.js
    
    if (workerPath) {
      this.workerPath = workerPath;
    } else {
      // Try multiple paths in order of likelihood
      const possiblePaths = [
        // Same directory (when bundled, all files are in dist/)
        path.join(__dirname, 'astWorker.js'),
        // From src/analyzer/ast/ -> dist/
        path.join(__dirname, '../../../dist/astWorker.js'),
        // From out-webview/src/analyzer/ast/ -> dist/
        path.join(__dirname, '../../../../dist/astWorker.js'),
        // Absolute fallback to project root
        path.join(process.cwd(), 'dist/astWorker.js'),
      ];

      let foundPath = '';
      for (const candidatePath of possiblePaths) {
        if (fs.existsSync(candidatePath)) {
          foundPath = candidatePath;
          break;
        }
      }

      // If still not found, use the most common path and let it fail with a clear error
      this.workerPath = foundPath || path.join(process.cwd(), 'dist/astWorker.js');
    }
  }

  /**
   * Content hash of the worker bundle: identifies the analyzer that produced an analysis, in every
   * build (a local build keeps version 0.0.0-dev). "missing" when the bundle cannot be read.
   */
  public buildId(): string {
    if (this.build === undefined) {
      try {
        this.build = createHash('sha256').update(fs.readFileSync(this.workerPath)).digest('hex');
      } catch {
        this.build = 'missing';
      }
    }
    return this.build;
  }

  /**
   * Initialize the worker thread
   */
  public async start(): Promise<void> {
    if (this.isDisposed) throw new Error('AstWorker has been stopped');
    if (this.worker || this.isStopping) {
      log.warn('AstWorker already started');
      return;
    }

    log.info(`Starting AstWorker from ${this.workerPath}`);

    try {
      this.worker = new Worker(this.workerPath, {
        workerData: { extensionPath: this.extensionPath, rootDir: this.rootDir },
        // Not the parent's flags: under a debugger its --inspect-brk holds the worker before its first line.
        execArgv: [],
      });

      this.worker.on('message', (response: WorkerResponse) => {
        this.handleResponse(response);
      });

      this.worker.on('error', (error: Error) => {
        log.error('AstWorker error:', error);
        // Reject all pending requests
        for (const [id, pending] of this.pendingRequests) {
          pending.reject(new Error(`AstWorker crashed: ${error.message}`));
          this.pendingRequests.delete(id);
        }
      });

      this.worker.on('exit', (code: number) => {
        // terminate() always exits with code 1 — suppress during intentional shutdown
        if (code !== 0 && !this.isStopping) {
          log.error(`AstWorker exited with code ${code}`);
        }
        this.worker = null;
        if (!this.stopPromise) this.isStopping = false;
      });

      log.info('AstWorker started successfully');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error(`Failed to start AstWorker: ${message}`);
      throw new Error(`Failed to start AstWorker: ${message}`, { cause: error });
    }
  }

  /**
   * Stop the worker thread
   */
  public stop(): Promise<void> {
    this.isDisposed = true;
    if (this.stopPromise) return this.stopPromise;
    const worker = this.worker;
    if (!worker) return Promise.resolve();

    log.debug('Stopping AstWorker');

    // Reject all pending requests
    for (const [id, pending] of this.pendingRequests) {
      pending.reject(new Error('AstWorker stopped'));
      this.pendingRequests.delete(id);
    }

    this.isStopping = true;
    this.stopPromise = worker.terminate().then(() => undefined).finally(() => {
      if (this.worker === worker) this.worker = null;
      this.isStopping = false;
      this.stopPromise = null;
      log.debug('AstWorker stopped');
    });
    return this.stopPromise;
  }

  /**
   * Analyze a file to extract symbols and dependencies
   */
  public async analyzeFile(
    filePath: string,
    content: string
  ): Promise<{ symbols: SymbolInfo[]; dependencies: SymbolDependency[]; nameUses?: NameUses; overflow?: number }> {
    const result = await this.sendRequest({
      type: 'analyzeFile',
      id: 0, // will be set by sendRequest
      filePath,
      content,
    });
    return result as { symbols: SymbolInfo[]; dependencies: SymbolDependency[]; nameUses?: NameUses; overflow?: number };
  }

  /**
   * Get internal export dependency graph
   */
  public async getInternalExportDependencyGraph(
    filePath: string,
    content: string
  ): Promise<Map<string, Set<string>>> {
    const result = await this.sendRequest({
      type: 'getInternalExportDeps',
      id: 0,
      filePath,
      content,
    });
    // Convert plain object back to Map<string, Set<string>>
    const obj = result as Record<string, string[]>;
    return new Map(Object.entries(obj).map(([k, v]) => [k, new Set(v)]));
  }

  /**
   * Extract function/method signatures
   */
  public async extractSignatures(filePath: string, content: string): Promise<SignatureInfo[]> {
    const result = await this.sendRequest({
      type: 'extractSignatures',
      id: 0,
      filePath,
      content,
    });
    return result as SignatureInfo[];
  }

  /**
   * Extract interface members
   */
  public async extractInterfaceMembers(
    filePath: string,
    content: string
  ): Promise<Map<string, InterfaceMemberInfo[]>> {
    const result = await this.sendRequest({
      type: 'extractInterfaceMembers',
      id: 0,
      filePath,
      content,
    });
    // Convert plain object back to Map
    const obj = result as Record<string, InterfaceMemberInfo[]>;
    return new Map(Object.entries(obj));
  }

  /**
   * Extract type aliases
   */
  public async extractTypeAliases(filePath: string, content: string): Promise<TypeAliasInfo[]> {
    const result = await this.sendRequest({
      type: 'extractTypeAliases',
      id: 0,
      filePath,
      content,
    });
    return result as TypeAliasInfo[];
  }

  /**
   * Compare two signatures
   */
  public async compareSignatures(
    oldSig: SignatureInfo,
    newSig: SignatureInfo
  ): Promise<SignatureComparisonResult> {
    const result = await this.sendRequest({
      type: 'compareSignatures',
      id: 0,
      oldSig,
      newSig,
    });
    return result as SignatureComparisonResult;
  }

  /**
   * Analyze breaking changes between old and new file content
   */
  public async analyzeBreakingChanges(
    filePath: string,
    oldContent: string,
    newContent: string,
    symbolName?: string
  ): Promise<SignatureComparisonResult[]> {
    const result = await this.sendRequest({
      type: 'analyzeBreakingChanges',
      id: 0,
      filePath,
      oldContent,
      newContent,
      symbolName,
    });
    return result as SignatureComparisonResult[];
  }

  /**
   * Reset the ts-morph project to free memory
   */
  public async reset(): Promise<void> {
    await this.sendRequest({
      type: 'reset',
      id: 0,
    });
  }

  /**
   * Get the number of files in the ts-morph project
   */
  public async getFileCount(): Promise<number> {
    const result = await this.sendRequest({
      type: 'getFileCount',
      id: 0,
    });
    return result as number;
  }

  /**
   * Send a request to the worker and wait for response
   */
  private async sendRequest(request: Partial<WorkerRequest> & { type: string }): Promise<unknown> {
    if (this.isDisposed) throw new Error('AstWorker has been stopped');
    // Auto-start worker on first request
    if (!this.worker) {
      await this.start();
    }
    if (this.isDisposed) throw new Error('AstWorker has been stopped');

    const id = this.nextId++;
    const fullRequest = { ...request, id } as WorkerRequest;

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      this.worker?.postMessage(fullRequest);
    });
  }

  /**
   * Handle response from worker
   */
  private handleResponse(response: WorkerResponse): void {
    const pending = this.pendingRequests.get(response.id);
    if (!pending) {
      log.warn(`Received response for unknown request ${response.id}`);
      return;
    }

    this.pendingRequests.delete(response.id);

    if (response.type === 'success') {
      pending.resolve(response.result);
    } else {
      // A coded error keeps its code across the worker: no surface guesses a reason from the message.
      const error = response.code ? new SpiderError(response.error, response.code) : new Error(response.error);
      if (response.stack) {
        error.stack = response.stack;
      }
      pending.reject(error);
    }
  }
}
