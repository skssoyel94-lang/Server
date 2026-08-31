import { logger } from "./logger";

export class ResolverError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode = 500, code = "resolver_error") {
    super(message);
    this.name = "ResolverError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

type QueuedJob<T> = {
  task: (signal: AbortSignal) => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  controller: AbortController;
  deadline: number;
  started: boolean;
  settled: boolean;
  timer: NodeJS.Timeout;
};

export class ExtractionPool {
  private readonly queue: Array<QueuedJob<unknown>> = [];
  private active = 0;

  constructor(
    private readonly concurrency: number,
    private readonly maxQueueSize: number,
  ) {}

  get stats() {
    return {
      active: this.active,
      queued: this.queue.length,
      concurrency: this.concurrency,
      maxQueueSize: this.maxQueueSize,
    };
  }

  run<T>(
    task: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
  ): Promise<T> {
    if (this.queue.length >= this.maxQueueSize) {
      throw new ResolverError(
        "The resolver queue is full. Retry after active jobs finish.",
        429,
        "queue_full",
      );
    }

    const controller = new AbortController();
    const deadline = Date.now() + timeoutMs;

    return new Promise<T>((resolve, reject) => {
      const job: QueuedJob<T> = {
        task,
        resolve,
        reject,
        controller,
        deadline,
        started: false,
        settled: false,
        timer: setTimeout(() => {
          controller.abort();
          job.settled = true;
          if (!job.started) {
            const index = this.queue.indexOf(job as QueuedJob<unknown>);
            if (index >= 0) this.queue.splice(index, 1);
          }
          reject(
            new ResolverError(
              `Resolution exceeded the ${timeoutMs}ms timeout.`,
              504,
              "resolution_timeout",
            ),
          );
          this.drain();
        }, timeoutMs),
      };

      this.queue.push(job as QueuedJob<unknown>);
      this.drain();
    });
  }

  private drain() {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift();
      if (!job) return;

      if (job.settled || Date.now() >= job.deadline) {
        clearTimeout(job.timer);
        job.controller.abort();
        if (!job.settled) {
          job.settled = true;
          job.reject(
            new ResolverError(
              "The resolver queue wait exceeded the request timeout.",
              504,
              "queue_timeout",
            ),
          );
        }
        continue;
      }

      job.started = true;
      this.active += 1;
      void this.execute(job);
    }
  }

  private async execute<T>(job: QueuedJob<T>) {
    try {
      const value = await job.task(job.controller.signal);
      if (!job.settled) {
        job.settled = true;
        job.resolve(value);
      }
    } catch (error) {
      if (!job.settled) {
        job.settled = true;
        job.reject(error);
      } else {
        logger.warn({ err: error }, "Timed-out extraction finished with an error");
      }
    } finally {
      clearTimeout(job.timer);
      this.active -= 1;
      this.drain();
    }
  }
}