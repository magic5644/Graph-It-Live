import { normalizePath } from '../../shared/path';
import { getExtensionLogger } from '../extensionLogger';

/** Logger instance for FileChangeScheduler */
const log = getExtensionLogger('FileChangeScheduler');

export type EventType = 'create' | 'change' | 'delete';

/** Holds idle while the end of a burst is handled; NUL never occurs in a path. */
const BURST_END_KEY = '\u0000burst-end';

interface ScheduledJob {
  filePath: string;
  eventType: EventType;
  timerId: NodeJS.Timeout | null;
  inFlight: boolean;
  needsReschedule: boolean;
}

interface FileChangeSchedulerOptions {
  processHandler: (filePath: string, eventType: EventType) => Promise<void>;
  debounceDelay?: number;
  /** Runs once after the last event of a burst; idle waits for it. */
  onBurstEnd?: () => Promise<void>;
}

/**
 * FileChangeScheduler coalesces file change events from multiple sources
 * (editor saves, file system watcher) into a single processing pipeline.
 * 
 * Key features:
 * - Per-file debouncing (not global)
 * - Coalescing: the later of delete and create wins; change never replaces them
 * - Re-schedules once if new event arrives during processing
 * - No event loss - all events eventually processed
 * - Cross-platform path normalization
 */
export class FileChangeScheduler {
  private readonly jobs = new Map<string, ScheduledJob>();
  private readonly failures = new Map<string, unknown>();
  private readonly idleWaiters = new Set<{ resolve: () => void; reject: (error: unknown) => void }>();
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly debounceDelay: number;
  private readonly processHandler: (filePath: string, eventType: EventType) => Promise<void>;
  private readonly onBurstEnd?: () => Promise<void>;
  /** An event was handled since the last burst end. */
  private burstOpen = false;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(options: FileChangeSchedulerOptions) {
    this.processHandler = options.processHandler;
    this.onBurstEnd = options.onBurstEnd;
    this.debounceDelay = options.debounceDelay ?? 300; // 300ms default
  }

  /**
   * Enqueue a file change event. A delete or create arriving during the debounce
   * window replaces the current scheduled event.
   * If processing is in-flight, marks for re-schedule after completion.
   */
  enqueue(filePath: string, eventType: EventType): void {
    if (this.disposed) return;
    const normalizedPath = normalizePath(filePath);
    const existing = this.jobs.get(normalizedPath);

    // Case 1: Processing in-flight - mark for re-schedule
    if (existing?.inFlight) {
      log.debug(
        `Job in-flight for ${normalizedPath}, marking for re-schedule with ${eventType}`
      );
      
      if (this.shouldReplaceEvent(eventType)) {
        existing.eventType = eventType;
      }
      existing.needsReschedule = true;
      return;
    }

    // Case 2: Timer pending - coalesce into one event
    if (existing?.timerId) {
      const nextEventType = this.shouldReplaceEvent(eventType)
        ? eventType
        : existing.eventType;
      log.debug(
        `Debounce reset for ${normalizedPath}: ${existing.eventType} -> ${nextEventType}`
      );
      clearTimeout(existing.timerId);
      this.scheduleJob(normalizedPath, nextEventType);
      return;
    }

    // Case 3: New job
    log.debug(`Scheduling ${eventType} for ${normalizedPath}`);
    this.scheduleJob(normalizedPath, eventType);
  }

  /**
   * Dispose all pending timers
   */
  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeAndWait();
    return this.disposePromise;
  }

  private async disposeAndWait(): Promise<void> {
    this.disposed = true;
    log.debug(`Disposing FileChangeScheduler with ${this.jobs.size} pending jobs`);
    
    for (const job of this.jobs.values()) {
      if (job.timerId) {
        clearTimeout(job.timerId);
      }
      if (!job.inFlight) this.jobs.delete(job.filePath);
    }
    for (const waiter of this.idleWaiters) waiter.reject(new Error('File updates were disposed.'));
    this.idleWaiters.clear();
    this.failures.clear();
    await Promise.allSettled(this.activeTasks);
    this.jobs.clear();
    this.failures.clear();
  }

  /**
   * A created folder: `list` returns its files, each enqueued as a create. On Linux, files written right after their
   * folder is created get no event of their own (the folder is not watched yet). Idle waits for the listing too (#960).
   */
  async enqueueListed(folderPath: string, list: () => Thenable<string[]>): Promise<void> {
    if (this.disposed) return;
    // NUL never occurs in a path: the listing never coalesces with a file job.
    const key = `\u0000list:${normalizePath(folderPath)}`;
    this.jobs.set(key, { filePath: key, eventType: 'create', timerId: null, inFlight: true, needsReschedule: false });
    try {
      for (const file of await list()) this.enqueue(file, 'create');
    } catch (error) {
      this.failures.set(key, error);
      log.debug(`Error listing ${folderPath}:`, error);
    } finally {
      this.jobs.delete(key);
      await this.track(this.endBurst());
    }
  }

  /** Observe completion without changing per-file debounce or coalescing semantics. */
  async whenIdle(): Promise<void> {
    if (this.jobs.size) await new Promise<void>((resolve, reject) => this.idleWaiters.add({ resolve, reject }));
    if (this.failures.size) {
      const failure = this.failures.values().next().value;
      this.failures.clear();
      throw failure;
    }
  }

  /**
   * Get the number of pending jobs (for testing)
   */
  getPendingCount(): number {
    return this.jobs.size;
  }

  private track(task: Promise<void>): Promise<void> {
    this.activeTasks.add(task);
    void task.finally(() => this.activeTasks.delete(task)).catch(() => {});
    return task;
  }

  private scheduleJob(normalizedPath: string, eventType: EventType): void {
    const timerId = setTimeout(() => {
      void this.track(this.executeJob(normalizedPath));
    }, this.debounceDelay);

    this.jobs.set(normalizedPath, {
      filePath: normalizedPath,
      eventType,
      timerId,
      inFlight: false,
      needsReschedule: false,
    });
  }

  private async executeJob(normalizedPath: string): Promise<void> {
    if (this.disposed) {
      this.jobs.delete(normalizedPath);
      return;
    }
    const job = this.jobs.get(normalizedPath);
    if (!job) {
      return; // Job was cancelled
    }

    // Mark as in-flight
    job.inFlight = true;
    job.timerId = null;

    const eventType = job.eventType;
    log.debug(`Processing ${eventType} for ${normalizedPath}`);

    try {
      await this.processHandler(normalizedPath, eventType);
      this.failures.delete(normalizedPath);
    } catch (error) {
      this.failures.set(normalizedPath, error);
      log.debug(`Error processing ${eventType} for ${normalizedPath}:`, error);
      // Don't throw - we want to continue processing other files
    }

    // Check if re-schedule is needed
    const currentJob = this.jobs.get(normalizedPath);
    if (currentJob?.needsReschedule && !this.disposed) {
      log.debug(`Re-scheduling ${currentJob.eventType} for ${normalizedPath}`);
      this.jobs.delete(normalizedPath);
      this.scheduleJob(normalizedPath, currentJob.eventType);
    } else {
      this.jobs.delete(normalizedPath);
    }
    await this.endBurst();
  }

  /** Runs the burst hook when no job is left, again when other events were handled meanwhile, then settles idle. */
  private async endBurst(): Promise<void> {
    this.burstOpen = true;
    // The running hook sees `burstOpen` when it ends.
    if (this.jobs.has(BURST_END_KEY)) return;
    while (this.onBurstEnd && this.burstOpen && this.jobs.size === 0 && !this.disposed) {
      this.burstOpen = false;
      this.jobs.set(BURST_END_KEY, { filePath: BURST_END_KEY, eventType: 'change', timerId: null, inFlight: true, needsReschedule: false });
      try {
        // eslint-disable-next-line no-await-in-loop -- one hook at a time: a later burst waits for the one before
        await this.onBurstEnd();
      } catch (error) {
        this.failures.set(BURST_END_KEY, error);
        log.debug('Error at the end of a burst:', error);
      }
      this.jobs.delete(BURST_END_KEY);
    }
    this.settleIdle();
  }

  private settleIdle(): void {
    if (this.jobs.size === 0) {
      const hasFailure = this.failures.size > 0;
      const failure = this.failures.values().next().value;
      for (const waiter of this.idleWaiters) {
        if (hasFailure) waiter.reject(failure);
        else waiter.resolve();
      }
      this.idleWaiters.clear();
      this.failures.clear();
    }
  }

  /**
   * Between delete and create the later event wins: the file's last state on disk (#600, git checkout, atomic save).
   * A change never replaces either: a file created then written is still new, macOS reports one write as create
   * then change (#433), and create also re-resolves its importers.
   */
  private shouldReplaceEvent(incoming: EventType): boolean {
    return incoming !== 'change';
  }
}
