import {
  BadRequestException,
  ForbiddenException,
  Body,
  Controller,
  Get,
  Post,
  Render,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AuthenticatedRequest, AuthService } from './auth.service';
import { ChangePassword, ZitadelIdentity } from './auth.interface';
import { ConfigService } from '../config/config.service';
import { Public } from './public.decorator';
import { cookieOptions } from './security-settings';
import { View } from './access';
import { FLOW_MS, ZitadelService } from './zitadel.service';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly service: AuthService,
    private readonly config: ConfigService,
    private readonly zitadel: ZitadelService,
  ) {}

  @Public()
  @Get('login')
  @Render('login')
  login() {
    return { zitadelEnabled: this.zitadel.enabled };
  }

  @Public()
  @Post('login')
  async loginSubmit(
    @Body() body,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    const token = await this.service.login(
      body.username,
      body.password,
      request.ip || 'unknown',
    );
    if (!token)
      return response
        .status(401)
        .render('login', { ...this.login(), error: true });
    response.cookie('token', token, cookieOptions(this.config, request));
    return response.redirect('/');
  }

  @Public()
  @Post('zitadel')
  async start(@Req() req: Request, @Res() res: Response) {
    try {
      const { handle, url } = await this.zitadel.begin();
      res.cookie('lasso_oidc', handle, {
        ...cookieOptions(this.config, req),
        sameSite: 'lax',
        path: '/auth/zitadel/callback',
        maxAge: FLOW_MS,
      });
      return res.redirect(303, url);
    } catch {
      return res.status(503).render('login', {
        ...this.login(),
        oidcError: 'Вход через ZITADEL недоступен.',
      });
    }
  }

  @Public()
  @Get('zitadel/callback')
  async callback(@Req() req: Request, @Res() res: Response) {
    res.clearCookie('lasso_oidc', { path: '/auth/zitadel/callback' });
    res.setHeader('Referrer-Policy', 'no-referrer');
    let identity: ZitadelIdentity | null;
    try {
      identity = await this.zitadel.finish(
        req.cookies?.lasso_oidc,
        req.originalUrl,
      );
    } catch {
      return res.status(401).render('login', {
        ...this.login(),
        oidcError: 'Не удалось подтвердить вход через ZITADEL. Повторите вход.',
      });
    }
    const token = this.service.loginZitadel(identity);
    if (!token)
      return res.status(403).render('login', {
        ...this.login(),
        oidcError:
          'Нет доступа к Lasso. Проверьте назначение роли в проекте и организации ZITADEL.',
      });
    res.cookie('token', token, cookieOptions(this.config, req));
    // Завершаем межсайтовую навигацию перед запросом с SameSite=Strict.
    return res.render('signed-in');
  }

  @View()
  @Get('profile')
  @Render('userprofile')
  userProfile(@Req() request: AuthenticatedRequest) {
    return { username: request.auth.username };
  }

  @View()
  @Post('password/update')
  async changePassword(
    @Body() body: ChangePassword,
    @Req() request: AuthenticatedRequest,
    @Res() response: Response,
  ) {
    if (request.auth.provider !== 'local')
      throw new ForbiddenException('Пароль управляется в ZITADEL');
    if (typeof body.newpass !== 'string' || body.newpass !== body.passconfirm) {
      throw new BadRequestException('Пароли не совпадают');
    }
    // Имя пользователя берётся только из проверенной сессии, не из формы.
    const changed = await this.service.changePassword(
      request.auth.username,
      body.oldpass,
      body.newpass,
      request.ip || 'unknown',
    );
    if (!changed) throw new UnauthorizedException('Неверный старый пароль');
    this.clearCookies(request, response);
    return response.redirect('/auth/login');
  }

  @View()
  @Post('logout')
  logout(@Req() request: AuthenticatedRequest, @Res() response: Response) {
    this.service.revoke(request.auth);
    this.clearCookies(request, response);
    return response.redirect('/auth/login');
  }

  private clearCookies(request: Request, response: Response): void {
    const options = cookieOptions(this.config, request);
    delete options.maxAge;
    response.clearCookie('token', options);
    response.clearCookie('csrf', options);
  }
}
