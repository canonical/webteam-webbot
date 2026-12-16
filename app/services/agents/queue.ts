// Runs reviews in the background: at most `limit` at a time, and one at a
// time per pull request, so two people asking at once does not double the
// cost. Reviews are held in memory, so a restart drops the ones in flight.
export class ReviewQueue {
  private running = new Set<string>();
  private waiting: { key: string; task: () => Promise<void> }[] = [];
  private active = 0;

  constructor(
    private limit: number,
    private onError: (key: string, error: unknown) => void,
  ) {}

  // False when a review of this pull request is already queued or running.
  add(key: string, task: () => Promise<void>): boolean {
    if (this.running.has(key) || this.waiting.some((job) => job.key === key)) {
      return false;
    }
    this.waiting.push({ key, task });
    this.next();
    return true;
  }

  get size(): number {
    return this.active + this.waiting.length;
  }

  private next(): void {
    while (this.active < this.limit && this.waiting.length > 0) {
      const job = this.waiting.shift()!;
      this.active += 1;
      this.running.add(job.key);
      job
        .task()
        .catch((error) => this.onError(job.key, error))
        .finally(() => {
          this.active -= 1;
          this.running.delete(job.key);
          this.next();
        });
    }
  }
}
