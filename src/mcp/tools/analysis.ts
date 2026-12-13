import { MAX_CSHARP_ID_CHARS } from "../../analyzer/languages/csharpLimits";
import { shownText } from "../../analyzer/callgraph/csharpSymbolTools";
import { visibleText } from "../../analyzer/utils/skippedFiles";
import { getRelativePath } from "../shared/helpers";
import { CSHARP_FILE } from "./csharpCallGraph";
import { validateFileExists } from "../../shared/pathSecurity";
import { workerState } from "../shared/state";
import type {
    AnalyzeDependenciesParams,
    AnalyzeDependenciesResult,
    VerifyDependencyUsageParams,
    VerifyDependencyUsageResult,
} from "../types";
import { enrichDependency } from "../types";

/**
 * Analyze dependencies of a single file
 */
export async function executeAnalyzeDependencies(
  params: AnalyzeDependenciesParams,
): Promise<AnalyzeDependenciesResult> {
  const { filePath } = params;
  const spider = workerState.getSpider();
  const config = workerState.getConfig();

  // Validate file exists
  await validateFileExists(filePath);

  const dependencies = await spider.analyze(filePath);

  return {
    filePath,
    dependencyCount: dependencies.length,
    dependencies: dependencies.map((dep) =>
      enrichDependency(dep, config.rootDir),
    ),
  };
}

/**
 * Verify if a dependency is actually used
 */
export async function executeVerifyDependencyUsage(
  params: VerifyDependencyUsageParams,
): Promise<VerifyDependencyUsageResult> {
  const { sourceFile, targetFile } = params;
  const spider = workerState.getSpider();

  // Validate file exists
  await validateFileExists(sourceFile);
  await validateFileExists(targetFile);
  if (CSHARP_FILE.test(sourceFile)) return verifyCsharpUsage(sourceFile, targetFile);

  const isUsed = await spider.verifyDependencyUsage(sourceFile, targetFile);

  return {
    sourceFile,
    targetFile,
    isUsed,
    usedSymbolCount: isUsed ? undefined : 0, // We don't have count yet, but if unused it's 0
  };
}

/** Most used symbols a C# answer lists. */
const MAX_USED_SYMBOLS = 20;

/** A `using` alone is not a use: the symbols are the target's types the source's binder-proven uses reach. */
async function verifyCsharpUsage(sourceFile: string, targetFile: string): Promise<VerifyDependencyUsageResult> {
  const { rootDir } = workerState.getConfig();
  if (!CSHARP_FILE.test(targetFile)) {
    throw new Error(`verify_dependency_usage on C# file needs C# target; got ${visibleText(getRelativePath(targetFile, rootDir))}.`);
  }
  const { usedSymbols, usedSymbolCount } = await workerState.getSpider().getSymbolUsesBetween(sourceFile, targetFile);
  const omitted = usedSymbols.length - MAX_USED_SYMBOLS;
  return {
    sourceFile,
    targetFile,
    isUsed: usedSymbolCount > 0,
    usedSymbolCount,
    ...(usedSymbolCount > 0 ? { usedSymbols: usedSymbols.slice(0, MAX_USED_SYMBOLS).map((symbol) => shownText(symbol, MAX_CSHARP_ID_CHARS)) } : {}),
    ...(omitted > 0 ? { usedSymbolsOmitted: omitted } : {}),
  };
}
