import { logger } from "./logger";
import type { ResolveInput } from "./media-types";

type QueueItem = {
  key: string;
  input: ResolveInput;
};

export class PrefetchQueue {
  private readonly pending: QueueItem[] = [];
  private readonly keys = new Set<string>();
  private active = 0;

  constructor(
    private readonly concurrency: number,
    private readonly maxQueueSize: number,
  ) {}

  enqueue(
    inputs: Array<{ key: string; input: ResolveInput }>,
    runner: (input: ResolveInput) => Promise<void>,
  ) {
    let accepted = 0;
    let skipped = 0;

    for (const item of inputs) {
      if (
        this.keys.has(item.key) ||
        this.pending.length >= this.maxQueueSize
      ) {
        skipped += 1;
        continue;
      }
      this.pending.push(item);
      this.keys.add(item.key);
      accepted += 1;
    }
    this.drain(runner);
    return { accepted, skipped, queue_depth: this.pending.length };
  }

  get depth() {
    return this.pending.length;
  }

  private drain(runner: (input: ResolveInput) => Promise<void>) {
    while (this.active < this.concurrency && this.pending.length > 0) {
      const item = this.pending.shift();
      if (!item) return;
      this.active += 1;
      void runner(item.input)
        .catch((error) => logger.warn({ err: error }, "Background prefetch failed"))
        .finally(() => {
          this.active -= 1;
          this.keys.delete(item.key);
          this.drain(runner);
        });
    }
  }
}