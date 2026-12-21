import { CSHARP_FILE, verifyCsharpUsage } from "./csharpCallGraph";
import { isSkipError, skipSentence } from "../../analyzer/utils/skippedFiles";
import { SpiderError } from "../../analyzer/types";
import { toWorkspaceRelativePath, validateFileExists } from "../../shared/pathSecurity";
import { isProjectFamilyFile } from "../../shared/constants";
import { projectNotesField } from "../shared/helpers";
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

  // A solution, project or props file: its project links (the code reader returns none), with what the model warns about (#958).
  if (isProjectFamilyFile(filePath)) {
    const { links, notes } = await spider.getProjectLinks(filePath);
    return {
      filePath,
      dependencyCount: links.length,
      dependencies: links.map((dep) => enrichDependency(dep, config.rootDir)),
      ...projectNotesField(notes.problems, notes.info),
    };
  }

  // Strict: a file too large or timed out is an error here, never an empty list that reads as "no imports" (#960).
  const dependencies = await spider.analyze(filePath, { strict: true }).catch((error: unknown) => {
    if (!isSkipError(error)) throw error;
    throw new SpiderError(
      `Cannot analyse dependencies: ${skipSentence(error, toWorkspaceRelativePath(filePath, config.rootDir))}.`,
      error.code,
    );
  });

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
  if (CSHARP_FILE.test(sourceFile)) return verifyCsharpUsage(spider, sourceFile, targetFile, workerState.getConfig().rootDir);

  const isUsed = await spider.verifyDependencyUsage(sourceFile, targetFile);

  return {
    sourceFile,
    targetFile,
    isUsed,
    usedSymbolCount: isUsed ? undefined : 0, // We don't have count yet, but if unused it's 0
  };
}
