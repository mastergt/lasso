import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

@Injectable()
export class LoginRateLimiter {
  private readonly attempts = new Map<
    string,
    { count: number; until: number }
  >();
  private readonly window = 15 * 60 * 1000;

  public consume(ip: string, username: string): void {
    const now = Date.now();
    for (const [key, value] of this.attempts) {
      if (value.until <= now) this.attempts.delete(key);
    }
    for (const [key, maximum] of [
      [`ip:${ip}`, 30],
      [`user:${username}`, 10],
    ] as const) {
      let attempt = this.attempts.get(key);
      if (!attempt) {
        if (this.attempts.size >= 10000) this.reject();
        attempt = { count: 0, until: now + this.window };
        this.attempts.set(key, attempt);
      }
      if (attempt.count >= maximum) this.reject();
      attempt.count++;
    }
  }

  public success(username: string): void {
    this.attempts.delete(`user:${username}`);
  }

  private reject(): never {
    throw new HttpException(
      'Слишком много попыток входа; повторите позже',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
