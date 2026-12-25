import { execFile } from 'child_process';

export class ProcessService {
  // Не передаём URI в аргументах grep. Ошибка проверки не означает свободный выход.
  collect(output: string, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        'ps',
        ['-eww', '-o', 'comm=', '-o', 'args='],
        {
          signal,
          timeout: 3000,
          killSignal: 'SIGKILL',
          maxBuffer: 8 * 1024 * 1024,
        },
        (error, stdout) => {
          if (error)
            return reject(new Error('Не удалось проверить процессы FFmpeg'));
          const busy = stdout
            .split('\n')
            .some(
              (line) =>
                /^\s*ffmpeg\S*\s/.test(line) &&
                line
                  .split(/\s+/)
                  .some(
                    (arg) =>
                      arg === output || arg.endsWith(`|[f=mpegts]${output}`),
                  ),
            );
          resolve(busy ? 'ffmpeg' : '');
        },
      );
    });
  }
}
