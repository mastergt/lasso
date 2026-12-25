// Общая очередь для составных CRUD-операций потоков и профилей.
// Ошибка одной операции не блокирует последующие.
export class MutationQueue {
  private tail: Promise<void> = Promise.resolve();

  public run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
