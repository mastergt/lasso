import { FfprobeResult } from './stream.interface';

type Consumer = (result: FfprobeResult) => void;
interface Task {
  timeout: number;
  uri: string;
  controller: AbortController;
  consumers: Set<Consumer>;
  running: boolean;
}

const cancelled: FfprobeResult = {
  isSuccess: false,
  data: [],
  reason: 'cancelled',
};

// Один процесс на URI. Удаление одного потока не отменяет проверку для остальных.
export class ProbeQueue {
  private readonly tasks = new Map<string, Task>();
  private readonly pending: Task[] = [];
  private active = 0;

  get metrics() {
    return {
      active: this.active,
      queued: this.pending.filter((task) => task.consumers.size > 0).length,
    };
  }

  constructor(
    private readonly run: (
      uri: string,
      signal: AbortSignal,
      timeout: number,
    ) => Promise<FfprobeResult>,
  ) {}

  cancel(uri: string) {
    const task = this.tasks.get(uri);
    if (!task) return;
    task.controller.abort();
    for (const finish of task.consumers) finish(cancelled);
    if (!task.running) this.tasks.delete(uri);
  }
  check(uri: string, signal: AbortSignal, timeout = 5): Promise<FfprobeResult> {
    if (signal.aborted) return Promise.resolve(cancelled);
    let task = this.tasks.get(uri);
    if (task?.controller.signal.aborted) return Promise.resolve(cancelled);
    if (!task) {
      task = {
        timeout,
        uri,
        controller: new AbortController(),
        consumers: new Set(),
        running: false,
      };
      this.tasks.set(uri, task);
      this.pending.push(task);
    }
    return new Promise((resolve) => {
      const finish = (result: FfprobeResult) => {
        signal.removeEventListener('abort', abort);
        task.consumers.delete(finish);
        resolve(result);
      };
      const abort = () => {
        finish(cancelled);
        if (task.consumers.size) return;
        task.controller.abort();
        if (!task.running) this.tasks.delete(uri);
      };
      signal.addEventListener('abort', abort, { once: true });
      task.consumers.add(finish);
      this.pump();
    });
  }

  private pump() {
    while (this.active < 4 && this.pending.length) {
      const task = this.pending.shift();
      if (!task.consumers.size) continue;
      this.active++;
      task.running = true;
      void this.execute(task);
    }
  }

  private async execute(task: Task) {
    let result: FfprobeResult;
    try {
      result = await this.run(task.uri, task.controller.signal, task.timeout);
    } catch {
      result = { isSuccess: false, data: [], reason: 'system' };
    }
    this.tasks.delete(task.uri);
    this.active--;
    for (const finish of task.consumers) finish(result);
    this.pump();
  }
}
