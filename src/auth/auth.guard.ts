import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Response } from 'express';
import { ACCESS } from './access';
import { Role } from './auth.interface';
import { Reflector } from '@nestjs/core';
import { AuthenticatedRequest, AuthService } from './auth.service';
import { CsrfService } from './csrf.service';
import { PUBLIC_ROUTE } from './public.decorator';

const CHECKED = Symbol('http-security-checked');

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly csrf: CsrfService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const request = context
      .switchToHttp()
      .getRequest<AuthenticatedRequest & { [CHECKED]?: boolean }>();
    if (request[CHECKED]) return true;
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!isPublic) {
      request.auth = await this.auth.authenticateRequest(request);
      const { role, hasPassword } = request.auth;
      const isAdmin = role === 'admin';
      const canOperate = isAdmin || role === 'operator';
      const required = this.reflector.getAllAndOverride<Role>(ACCESS, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (
        !isAdmin &&
        required !== 'monitor' &&
        !(required === 'operator' && canOperate)
      )
        throw new ForbiddenException('Недостаточно прав');
      Object.assign(context.switchToHttp().getResponse<Response>().locals, {
        role,
        isAdmin,
        canOperate,
        hasPassword,
      });
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method))
      this.csrf.assert(request);
    request[CHECKED] = true;
    return true;
  }
}
