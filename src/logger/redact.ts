const SENSITIVE =
  /^(?:password|pass|oldpass|newpass|passconfirm|token|access[_-]?token|refresh[_-]?token|api[_-]?key|passphrase|jwt|jwtSecret|secret|clientSecret|passCipher|authorization|cookie|headers|params|credentialVersion|csrf|_csrf)$/i;

export function redactText(text: string): string {
  return text
    .replace(/(\b[a-z][a-z0-9]*-[a-z0-9-]+:[ \t]+)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(
      /(\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)\S+(\s+HTTP\/\d(?:\.\d)?)/gi,
      '$1[REDACTED_PATH]$2',
    )
    .replace(/((?:authorization|cookie)\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, (raw) => {
      try {
        const url = new URL(raw);
        // Токены могут находиться не только в query, но и в пути URL.
        return `${url.protocol}//${url.host}/[REDACTED]`;
      } catch {
        return '[REDACTED_URL]';
      }
    })
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
      '[REDACTED_JWT]',
    )
    .replace(/\bscrypt\$v1\$[a-f0-9]{32}\$[a-f0-9]{128}/g, '[REDACTED_HASH]')
    .replace(
      /((?:password|oldpass|newpass|passconfirm|token|api[_-]?key|passphrase|secret|authorization|cookie|csrf)["']?\s*[:=]\s*["']?)[^\s,;"'}]+/gi,
      '$1[REDACTED]',
    )
    .replace(/((?:Bearer|Basic)\s+)[^\s,;]+/gi, '$1[REDACTED]');
}

export class SafeLogBuffer {
  private pending = '';
  private dropping = false;
  constructor(private readonly emit: (line: string) => void) {}

  public write(chunk: Buffer | string): void {
    const parts = String(chunk).split(/[\r\n]/);
    for (let i = 0; i < parts.length; i++) {
      if (!this.dropping) this.pending += parts[i];
      if (this.pending.length > 65536) {
        this.pending = '';
        this.dropping = true;
      }
      if (i < parts.length - 1) this.flush();
    }
  }

  public flush(): void {
    if (this.dropping) this.emit('[Log line omitted: too long]');
    else if (this.pending) this.emit(redactText(this.pending));
    this.pending = '';
    this.dropping = false;
  }
}

export function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Buffer.isBuffer(value)) return redactText(value.toString());
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error)
    return {
      name: value.name,
      message: redactText(value.message),
      stack: value.stack ? redactText(value.stack) : undefined,
    };
  if (Array.isArray(value)) return value.map((item) => redact(item, seen));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE.test(key) ? '[REDACTED]' : redact(item, seen),
    ]),
  );
}
