import * as vscode from 'vscode';
import type { ArchitectureExportTarget } from '@/shared/architecture-types';
import { relativizeWorkspacePaths } from '@/shared/path';
import { validateReviewCallGraphTarget } from '@/shared/reviewTarget';
import type { GraphProvider } from '../GraphProvider';
import type { VsCodeLogger } from '../extensionLogger';
import type { CommandCoordinator } from './CommandCoordinator';

interface CommandRegistrationServiceOptions {
  provider: GraphProvider;
  commandCoordinator: CommandCoordinator;
  logger: VsCodeLogger;
}

/**
 * Centralizes VS Code command registration to keep extension.ts lean
 * and ensure consistent error handling/logging.
 */
export class CommandRegistrationService {
  private readonly provider: GraphProvider;
  private readonly commandCoordinator: CommandCoordinator;
  private readonly logger: VsCodeLogger;

  constructor(options: CommandRegistrationServiceOptions) {
    this.provider = options.provider;
    this.commandCoordinator = options.commandCoordinator;
    this.logger = options.logger;
  }

  registerAll(): vscode.Disposable[] {
    return [
      this.registerShowGraphCommand(),
      this.registerForceReindexCommand(),
      this.registerExpandAllCommand(),
      this.registerRefreshGraphCommand(),
      this.registerToggleViewModeCommand(), // Backward compatibility
      this.registerSetViewModeFileCommand(),
      this.registerSetViewModeListCommand(),
      this.registerSetViewModeSymbolCommand(),
      this.registerSetViewModeArchitectureCommand(),
      this.registerExportArchitectureDiagramCommands(),
      this.registerShowReverseDependenciesCommand(),
      this.registerHideReverseDependenciesCommand(),
      this.registerToggleUnusedFilterCommands(),
      this.registerShowIndexStatusCommand(),
      this.registerReviewCallGraphCommand(),
      this.registerGetContextCommand(), // For E2E testing
      this.registerArchitectureControlsCommand(), // For E2E testing
      this.registerCallGraphClickCommand(), // For E2E testing
      this.registerFileGraphExpandCommand(), // For E2E testing
      this.registerFileGraphToggleGroupCommand(), // For E2E testing
      this.registerProjectProblemsCommand(), // For E2E testing
      this.registerFileUpdatesIdleCommand(), // For E2E testing
    ];
  }

  private registerShowGraphCommand(): vscode.Disposable {
    return vscode.commands.registerCommand('graph-it-live.showGraph', async () => {
      try {
        await vscode.commands.executeCommand('graph-it-live.graphView.focus');
      } catch (error) {
        this.handleCommandError('graph-it-live.showGraph', error, 'Graph-It-Live: Could not focus the graph');
      }
    });
  }

  private registerToggleUnusedFilterCommands(): vscode.Disposable {
    const d1 = this.registerProviderCommand(
      'graph-it-live.enableUnusedFilter',
      async () => {
        await this.commandCoordinator.handleEnableUnusedFilter();
      },
      'Graph-It-Live: Enable filter failed'
    );
    const d2 = this.registerProviderCommand(
      'graph-it-live.disableUnusedFilter',
      async () => {
        await this.commandCoordinator.handleDisableUnusedFilter();
      },
      'Graph-It-Live: Disable filter failed'
    );
    return vscode.Disposable.from(d1, d2);
  }

  private registerForceReindexCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.forceReindex',
      async () => {
        await this.commandCoordinator.handleForceReindex();
      },
      'Graph-It-Live: Re-index failed'
    );
  }

  private registerExpandAllCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.expandAllNodes',
      async () => {
        await this.commandCoordinator.handleExpandAll();
      },
      'Graph-It-Live: Toggle expand all failed'
    );
  }

  private registerRefreshGraphCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.refreshGraph',
      async () => {
        await this.commandCoordinator.handleRefreshGraph();
      },
      'Graph-It-Live: Refresh failed'
    );
  }
  /**
   * Register toggleViewMode command for backward compatibility
   * Toggles between file and symbol views (skips list view)
   */
  private registerToggleViewModeCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.toggleViewMode',
      async () => {
        await this.commandCoordinator.handleToggleViewMode();
      },
      'Graph-It-Live: Toggle view mode failed'
    );
  }
  private registerSetViewModeFileCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.setViewModeFile',
      async () => {
        await this.commandCoordinator.handleSetViewModeFile();
      },
      'Graph-It-Live: Switch to file view failed'
    );
  }

  private registerSetViewModeListCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.setViewModeList',
      async () => {
        await this.commandCoordinator.handleSetViewModeList();
      },
      'Graph-It-Live: Switch to list view failed'
    );
  }

  private registerSetViewModeSymbolCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.setViewModeSymbol',
      async () => {
        await this.commandCoordinator.handleSetViewModeSymbol();
      },
      'Graph-It-Live: Switch to symbol view failed'
    );
  }

  private registerSetViewModeArchitectureCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.setViewModeArchitecture',
      async () => {
        await this.commandCoordinator.handleSetViewModeArchitecture();
      },
      'Graph-It-Live: Switch to architecture view failed'
    );
  }

  /** Export / Copy Architecture Diagram: the webview names its drawn level, as its toolbar buttons do. */
  private registerExportArchitectureDiagramCommands(): vscode.Disposable {
    const register = (commandId: string, target: ArchitectureExportTarget) =>
      vscode.commands.registerCommand(commandId, () => {
        if (this.provider.getViewMode() !== 'architecture') {
          void vscode.window.showInformationMessage('Graph-It-Live: switch the graph to the Architecture view to export its diagram.');
          return;
        }
        this.provider.setArchitectureControls({ exportDiagram: { target } });
      });
    return vscode.Disposable.from(
      register('graph-it-live.exportArchitectureDiagram', 'file'),
      register('graph-it-live.copyArchitectureDiagram', 'clipboard'),
    );
  }

  private registerShowReverseDependenciesCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.showReverseDependencies',
      async () => {
        await this.commandCoordinator.handleShowReverseDependencies();
      },
      'Graph-It-Live: Show reverse dependencies failed'
    );
  }

  private registerHideReverseDependenciesCommand(): vscode.Disposable {
    return this.registerProviderCommand(
      'graph-it-live.hideReverseDependencies',
      async () => {
        await this.commandCoordinator.handleHideReverseDependencies();
      },
      'Graph-It-Live: Hide reverse dependencies failed'
    );
  }

  private registerShowIndexStatusCommand(): vscode.Disposable {
    return vscode.commands.registerCommand('graph-it-live.showIndexStatus', async () => {
      try {
        await this.commandCoordinator.handleShowIndexStatus();
      } catch (error) {
        this.handleCommandError(
          'graph-it-live.showIndexStatus',
          error,
          'Graph-It-Live: Could not get index status'
        );
      }
    });
  }

  private registerReviewCallGraphCommand(): vscode.Disposable {
    return vscode.commands.registerCommand('graph-it-live.reviewCallGraph', async (target: unknown) => {
      let value: ReturnType<typeof validateReviewCallGraphTarget>;
      try {
        value = validateReviewCallGraphTarget(target);
      } catch (error) {
        this.handleCommandError('graph-it-live.reviewCallGraph', error, 'Graph-It-Live: Invalid review link');
        return;
      }
      try {
        await this.provider.showReviewCallGraph(value.file, value.symbol, value.depth);
      } catch (error) {
        this.handleCommandError('graph-it-live.reviewCallGraph', error, 'Graph-It-Live: Could not open the review call graph');
      }
    });
  }

  /**
   * Registers a test helper command to get context key values
   * This is needed for E2E testing as VS Code doesn't expose context keys directly
   */
  private registerGetContextCommand(): vscode.Disposable {
    const architecture = () => this.provider.getArchitectureE2EState();
    // Context keys are stored in VS Code's internal state, so GraphProvider tracks the ones tests read.
    const getters = new Map<string, () => unknown>([
      ['graph-it-live.viewMode', () => this.provider.getViewMode()],
      ['graph-it-live.graphViewResolved', () => this.provider.isGraphViewResolved()],
      ['graph-it-live.reverseDependenciesVisible', () => this.provider.getReverseDependenciesVisible()],
      ['graph-it-live.callGraphRenderCount', () => this.provider.getCallGraphRenderCount()],
      ['graph-it-live.callGraphNodeCount', () => this.provider.getCallGraphNodeCount()],
      ['graph-it-live.callGraphEdgeCount', () => this.provider.getCallGraphEdgeCount()],
      ['graph-it-live.callGraphCycleCount', () => this.provider.getCallGraphCycleCount()],
      ['graph-it-live.callGraph', () => this.provider.getCallGraphE2EGraph()],
      ['graph-it-live.fileGraphNodeMetadata', () => this.provider.getFileGraphNodeMetadata()],
      ['graph-it-live.fileGraphRoot', () => this.provider.getFileGraphRoot()],
      ['graph-it-live.emptyState', () => this.provider.getEmptyState()],
      ['graph-it-live.fileGraphTypeOnly', () => this.provider.getFileGraphTypeOnly()],
      ['graph-it-live.fileGraphCycles', () => this.provider.getFileGraphCycles()],
      ['graph-it-live.fileGraphEdges', () => this.provider.getFileGraphEdges()],
      ['graph-it-live.viewUnsupported', () => this.provider.getViewUnsupported()],
      ['graph-it-live.architectureRenderCount', () => architecture()?.renderCount ?? 0],
      ['graph-it-live.architectureGroupCount', () => architecture()?.groupCount ?? 0],
      ['graph-it-live.architectureGroupEdgeCount', () => architecture()?.groupEdgeCount ?? 0],
      ['graph-it-live.architectureRevision', () => architecture()?.revision],
      ['graph-it-live.architectureBuildCount', () => architecture()?.buildCount ?? 0],
      ['graph-it-live.architectureCommunityMode', () => architecture()?.communityMode],
      ['graph-it-live.architectureStale', () => architecture()?.stale ?? false],
      ['graph-it-live.architectureOverlappingGroups', () => architecture()?.overlappingGroups ?? 0],
      ['graph-it-live.architectureOverflowingLabels', () => architecture()?.overflowingLabels ?? 0],
      ['graph-it-live.architecturePositions', () => architecture()?.positions],
      ['graph-it-live.architectureUnit', () => architecture()?.unit],
      ['graph-it-live.architectureFolder', () => architecture()?.folder],
      ['graph-it-live.architectureUnitLevel', () => architecture()?.unitLevel],
      ['graph-it-live.architectureGroupLevel', () => architecture()?.groupLevel],
      ['graph-it-live.architectureViolationEdges', () => architecture()?.violationEdges ?? 0],
      ['graph-it-live.architectureRulesPanel', () => architecture()?.rules ?? []],
      ['graph-it-live.architectureRoles', () => architecture()?.roles ?? []],
      ['graph-it-live.architectureResizeCount', () => architecture()?.resizeCount ?? 0],
      ['graph-it-live.architectureViewSize', () => architecture()?.viewSize],
      ['graph-it-live.architectureInteractionCount', () => architecture()?.interactionCount ?? 0],
      ['graph-it-live.architectureInteraction', () => architecture()?.interaction],
      ['graph-it-live.architectureDetailCount', () => architecture()?.detailCount ?? 0],
      ['graph-it-live.architectureDetail', () => architecture()?.detail],
      ['graph-it-live.architectureMatrixCount', () => architecture()?.matrixCount ?? 0],
      ['graph-it-live.architectureMatrix', () => architecture()?.matrix],
      ['graph-it-live.architectureDotnetPackages', () => architecture()?.dotnetPackages ?? {}],
      ['graph-it-live.architectureProjectWarnings', () => architecture()?.projectWarnings ?? []],
      ['graph-it-live.architectureRendered', () => architecture()?.rendered],
      ['graph-it-live.architectureDependentsGroupCount', () => architecture()?.dependents?.highlightedGroups ?? 0],
      ['graph-it-live.architectureDependents', () => architecture()?.dependents],
      ['graph-it-live.symbolView', () => this.provider.getSymbolViewE2EState()],
      ['graph-it-live.flowDiagram', () => this.provider.getFlowE2EState()],
    ]);
    // Unknown keys return undefined.
    return vscode.commands.registerCommand('getContext', (key: string) => getters.get(key)?.());
  }

  /** E2E test helper: drives the architecture view's controls and clicks, which tests cannot reach in the webview. */
  private registerArchitectureControlsCommand(): vscode.Disposable {
    return vscode.commands.registerCommand(
      'graph-it-live.e2eArchitectureControls',
      (controls: Parameters<GraphProvider['setArchitectureControls']>[0]) => this.provider.setArchitectureControls(controls)
    );
  }

  /** E2E test helper: clicks a call-graph node, which tests cannot reach in the webview. */
  private registerCallGraphClickCommand(): vscode.Disposable {
    return vscode.commands.registerCommand(
      'graph-it-live.e2eCallGraphClick',
      (nodeId: unknown) => (typeof nodeId === 'string' ? this.provider.clickCallGraphNode(nodeId) : false)
    );
  }

  /** E2E test helper: clicks the expand button of a file graph node, which tests cannot reach in the webview; returns whether it had one (#958). */
  private registerFileGraphExpandCommand(): vscode.Disposable {
    return vscode.commands.registerCommand(
      'graph-it-live.e2eFileGraphExpand',
      (nodeId: unknown) => (typeof nodeId === 'string' ? this.provider.clickFileGraphExpand(nodeId) : false)
    );
  }

  /** E2E test helper: toggles a folder group of the file graph; returns the webview's read-out (groups, visible file nodes) or undefined without a view (#960). */
  private registerFileGraphToggleGroupCommand(): vscode.Disposable {
    return vscode.commands.registerCommand('graph-it-live.e2eFileGraphToggleGroup', (groupId: unknown) => {
      if (typeof groupId !== 'string' || groupId.length === 0) throw new TypeError('e2eFileGraphToggleGroup needs a group id (string)');
      return this.provider.toggleFileGraphGroup(groupId);
    });
  }

  /** E2E test helper: the project-problems toast the extension raised; `'pick'` clicks its button (a native toast is out of reach) (#960). */
  private registerProjectProblemsCommand(): vscode.Disposable {
    return vscode.commands.registerCommand('graph-it-live.e2eProjectProblems', (action?: unknown) => {
      if (action !== undefined && action !== 'pick') throw new TypeError("e2eProjectProblems accepts only 'pick' or no argument");
      return this.provider.projectProblems(action);
    });
  }

  /** E2E test helper: resolves once the queued file events are processed, so tests wait on it instead of sleeping. */
  private registerFileUpdatesIdleCommand(): vscode.Disposable {
    return vscode.commands.registerCommand('graph-it-live.e2eFileUpdatesIdle', () => this.provider.fileChangeScheduler?.whenIdle());
  }

  private registerProviderCommand(
    commandId: string,
    handler: () => Promise<void>,
    errorMessage: string
  ): vscode.Disposable {
    return vscode.commands.registerCommand(commandId, async () => {
      try {
        await handler();
      } catch (error) {
        this.handleCommandError(commandId, error, errorMessage);
      }
    });
  }

  /** One notification naming what failed and why, with workspace-relative paths (#770). */
  private handleCommandError(commandId: string, error: unknown, userMessage: string): void {
    this.logger.error(`${commandId} failed:`, error);
    const cause = error instanceof Error ? error.message : String(error);
    const root = this.provider.getWorkspaceRoot();
    vscode.window.showErrorMessage(`${userMessage}: ${root ? relativizeWorkspacePaths(cause, root) : cause}`);
  }
}
