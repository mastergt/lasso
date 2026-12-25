import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { EventEmitter } from 'events';
import { Request } from 'express';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '../config/config.service';
import { DbService } from '../db/db.service';
import { JwtPayload, User, roles, ZitadelIdentity } from './auth.interface';
import { ZitadelService } from './zitadel.service';
import { hashPassword, verifyPassword } from './password';
import { LoginRateLimiter } from './login-rate-limiter';
import { requireSecret, SESSION_SECONDS } from './security-settings';

export interface AuthenticatedRequest extends Request {
  auth: JwtPayload;
}

@Injectable()
export class AuthService {
  public readonly sessions = new EventEmitter();
  private readonly secret: string;
  private readonly revoked = new Map<string, number>();

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly db: DbService,
    private readonly limiter: LoginRateLimiter,
    private readonly zitadel: ZitadelService,
  ) {
    this.secret = requireSecret(config);
  }

  private credentialVersion(user: User): string {
    return createHmac('sha256', this.secret)
      .update(
        JSON.stringify([
          user.username,
          user.password,
          user.role,
          user.zitadel_id,
          this.config.get('ZITADEL_ISSUER'),
        ]),
      )
      .digest('hex');
  }

  public async login(
    username: unknown,
    password: unknown,
    ip: string,
  ): Promise<string | null> {
    if (
      typeof username !== 'string' ||
      !username ||
      username.length > 128 ||
      typeof password !== 'string' ||
      !password ||
      password.length > 1024
    ) {
      throw new BadRequestException('Некорректные данные входа');
    }
    this.limiter.consume(ip, username);
    const users: User[] = await this.db.storage.getData('/users');
    const user = users.find((row) => row.username === username);
    const valid = await verifyPassword(
      password,
      user?.password,
      this.config.get('allowLegacyPasswords') !== 'false',
    );
    if (!user || !valid) return null;
    this.limiter.success(username);
    return this.issue(
      {
        provider: 'local',
        username: user.username,
        credentialVersion: this.credentialVersion(user),
      },
      SESSION_SECONDS,
    );
  }

  private zitadelVersion() {
    return createHmac('sha256', this.secret)
      .update(
        JSON.stringify(
          [
            'ZITADEL_ISSUER',
            'ZITADEL_CLIENT_ID',
            'ZITADEL_PROJECT_ID',
            'ZITADEL_ORG_ID',
          ].map((key) => this.config.get(key)),
        ),
      )
      .digest('hex');
  }

  loginZitadel(identity: ZitadelIdentity | null) {
    if (!this.zitadel.enabled || !identity || !roles.includes(identity.role))
      return null;
    const ttl = Math.min(
      SESSION_SECONDS,
      identity.expires - Math.floor(Date.now() / 1000),
    );
    if (!Number.isSafeInteger(ttl) || ttl <= 0) return null;
    return this.issue(
      {
        provider: 'zitadel',
        username: `ZITADEL:${identity.subject}`,
        login: identity.login,
        role: identity.role,
        credentialVersion: this.zitadelVersion(),
      },
      ttl,
    );
  }

  private issue(
    payload: Pick<
      JwtPayload,
      'username' | 'provider' | 'credentialVersion' | 'login'
    > & {
      role?: JwtPayload['role'];
    },
    expiresIn: number,
  ) {
    return this.jwt.sign(payload, {
      algorithm: 'HS256',
      secret: this.secret,
      expiresIn,
      issuer: 'lasso',
      audience: 'lasso-ui',
      jwtid: randomUUID(),
    });
  }

  public async authenticateToken(token: unknown): Promise<JwtPayload> {
    try {
      if (typeof token !== 'string' || token.length > 4096) throw new Error();
      const payload = this.jwt.verify<JwtPayload>(token, {
        algorithms: ['HS256'],
        secret: this.secret,
        issuer: 'lasso',
        audience: 'lasso-ui',
      });
      if (
        typeof payload.username !== 'string' ||
        typeof payload.jti !== 'string' ||
        !Number.isInteger(payload.exp) ||
        payload.exp <= Math.floor(Date.now() / 1000) ||
        typeof payload.credentialVersion !== 'string' ||
        !/^[a-f0-9]{64}$/.test(payload.credentialVersion)
      ) {
        throw new Error();
      }
      for (const [id, exp] of this.revoked) {
        if (exp <= Date.now() / 1000) this.revoked.delete(id);
      }
      if (this.revoked.has(payload.jti)) throw new Error();
      if (payload.provider === 'zitadel') {
        if (
          !this.zitadel.enabled ||
          !roles.includes(payload.role) ||
          payload.credentialVersion !== this.zitadelVersion()
        )
          throw new Error();
        return { ...payload, hasPassword: false };
      }
      if (payload.provider !== 'local') throw new Error();
      const users: User[] = await this.db.storage.getData('/users');
      const user = users.find((row) => row.username === payload.username);
      if (
        !user ||
        !timingSafeEqual(
          Buffer.from(payload.credentialVersion, 'hex'),
          Buffer.from(this.credentialVersion(user), 'hex'),
        )
      )
        throw new Error();
      return {
        ...payload,
        role: user.role ?? 'monitor',
        hasPassword: !!user.password,
      };
    } catch {
      throw new UnauthorizedException('Сессия недействительна или истекла');
    }
  }

  public authenticateRequest(request: Request): Promise<JwtPayload> {
    return this.authenticateToken(request.cookies?.token);
  }

  public revoke(payload: JwtPayload): void {
    this.revoked.set(payload.jti, payload.exp);
    this.sessions.emit('revoke', { jti: payload.jti });
  }

  public async changePassword(
    username: string,
    oldPassword: unknown,
    newPassword: unknown,
    ip: string,
  ): Promise<boolean> {
    if (
      typeof newPassword !== 'string' ||
      newPassword.length < 8 ||
      newPassword.length > 1024
    ) {
      throw new BadRequestException(
        'Новый пароль должен содержать от 8 до 1024 символов',
      );
    }
    this.limiter.consume(ip, username);
    return this.db.mutations.run(async () => {
      const users: User[] = await this.db.storage.getData('/users');
      const index = users.findIndex((user) => user.username === username);
      if (
        index < 0 ||
        !(await verifyPassword(
          oldPassword,
          users[index].password,
          this.config.get('allowLegacyPasswords') !== 'false',
        ))
      )
        return false;
      const updated = {
        ...users[index],
        password: await hashPassword(newPassword),
      };
      await this.db.storage.push(`/users[${index}]`, updated, true);
      this.limiter.success(username);
      this.sessions.emit('revoke', { username });
      return true;
    });
  }
}
