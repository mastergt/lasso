import { Body, Controller, Get, Post, Render, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { LoggerService } from '../logger/logger.service';
import { AuthService } from './auth.service';
import { AuthGuard } from './auth.guard';
import { ChangePassword } from './auth.interface';

@Controller('auth')
export class AuthController {
    private readonly prefix = '[AuthController]'
    constructor(
        private readonly logger: LoggerService,
        private readonly service: AuthService
    ) { }
    @Get('login')
    @Render('login')
    login(@Req() request: Request, @Res() res: Response) {
        this.logger.debug(`render login form`, this.prefix)
    }
    // Тут теперь - проверка авторизации и редирект.
    @Post('login')
    async loginSubmit(@Body() body, @Res() res: Response) {
        this.logger.debug(`user try to login `, this.prefix)
        this.logger.trace(body, this.prefix, '[loginSubmit]')
        let token = await this.service.login(body.username, body.password);
        if (token) {
            this.logger.debug(`login ${body.username} success`, this.prefix, '[loginSubmit]')
            this.logger.trace(token, this.prefix, '[loginSubmit]')
            res.cookie('token', token)
            return res.redirect('/')
        } else {
            this.logger.error(`failed to login ${body.username}`, this.prefix, '[loginSubmit]')
            return res.render('login', { error: 'error' })
        }

    }
    // Отрисовка профиля пользователя (для смены пароля) 
    @UseGuards(AuthGuard)
    @Get('profile')
    @Render('userprofile')
    userProfile(@Req() request: Request, @Res() res: Response) {
        this.logger.debug(`render login form`, this.prefix)
        let username;
        let tokenData = this.service.extractToken(request);
        this.logger.debug(tokenData);
        return { username: tokenData.username }

    }
    // Смена пользовательского пароля. Проверить старый пароль. Если ОК. - Сменить на новый. и logout
    @Post('password/update')
    async changePassword(@Body() body: ChangePassword, @Res() res: Response) {
        this.logger.debug(`user try to change password `, this.prefix, '[changePassword]')
        this.logger.trace(body, this.prefix, '[changePassword]')
        if (body.newpass != body.passconfirm) {
            return res.render('userprofile', { error: 'пароли не совпадают', username: body.username })
        }
        if (body.newpass.length < 4) {
            return res.render('userprofile', { error: 'Слишком короткий пароль', username: body.username })
        }
        let token = await this.service.login(body.username, body.oldpass);
        if (!token) {
            return res.render('userprofile', { error: 'неверный старый пароль', username: body.username })
        } else {
            let tryUpdatePass: boolean = await this.service.updateUserPassword(body.username, body.newpass)
            if (tryUpdatePass) {
                return res.render('userprofile', { success: 'пароль успешно обновлен.' })
            } else {
                return res.render('userprofile', { error: 'произошла мистическая, неизвестная ошибка...' })
            }
        }


    }
    @Get('logout')
    logout(@Req() request: Request, @Res({ passthrough: true }) res: Response) {
        this.logger.debug(`user is logout`, this.prefix)
        this.logger.trace(request.cookies, this.prefix, '[logout]')
        res.clearCookie('token')
        return res.redirect('/auth/login');
    }
}
