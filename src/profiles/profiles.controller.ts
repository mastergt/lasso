import {
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Post,
  Query,
  Render,
  Res,
  UseGuards,
} from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { AuthGuard } from '../auth/auth.guard';
import { Response } from 'express';
import { ProfilesService } from './profiles.service';
import { FrontProfile, Profile } from './profiles.interface';

@Controller('profiles')
export class ProfilesController {
  private readonly prefix = '[StreamsController]';
  constructor(
    private readonly logger: LoggerService,
    private readonly service: ProfilesService,
  ) {}
  @UseGuards(AuthGuard)
  @Render('profiles')
  @Get()
  async renderProfiles(): Promise<any> {
    this.logger.debug(
      'start render ffmpeg profiles',
      this.prefix,
      '[renderProfiles]',
    );
    const profileNames: string[] = await this.service.getProfileNames();
    this.logger.trace(profileNames, this.prefix, '[renderProfiles]');
    return { profileNames: profileNames };
  }
  @UseGuards(AuthGuard)
  @Render('profile_form')
  @Get('edit')
  async renderEditProfile(@Query('name') name: string) {
    let profile: Profile | FrontProfile = await this.service.findProfile(name);
    if (!profile) throw new NotFoundException('Профиль не найден');
    profile = this.service.convertProfileB2F(profile);
    return {
      isCreate: false,
      profile: profile,
    };
  }
  @UseGuards(AuthGuard)
  @Post('edit')
  async editProfile(@Body() frontProfile: FrontProfile, @Res() res: Response) {
    // Добавить - проверку формы!
    const backendProfile: Profile =
      this.service.convertProfileF2B(frontProfile);
    this.logger.trace(backendProfile, this.prefix, '[editProfile]');
    const saveRes = await this.service.saveProfile(backendProfile);
    // Добавить фичу перезапуска потоков, зависимых от этого профиля
    if (!saveRes) throw new NotFoundException('Профиль не найден');
    return res.redirect('/profiles');
  }
  @UseGuards(AuthGuard)
  @Render('profile_form')
  @Get('create')
  async renderCreateProfile(): Promise<any> {
    return {
      isCreate: true,
      profile: {},
    };
  }
  //Добавить проверку формы?
  @UseGuards(AuthGuard)
  @Post('create')
  async createProfile(@Body() profile: FrontProfile, @Res() res: Response) {
    this.logger.trace(profile, this.prefix, '[createProfile]');
    const backendProfile: Profile = this.service.convertProfileF2B(profile);
    const createRes = await this.service.createProfile(backendProfile);
    if (!createRes)
      throw new ConflictException('Профиль с таким именем уже существует');
    return res.redirect('/profiles');
  }
  @UseGuards(AuthGuard)
  @Post('clone/start')
  @Render('profile_form')
  async cloneProfileRender(@Body() frontProfile: FrontProfile) {
    const source = await this.service.findProfile(frontProfile.name);
    if (!source) throw new NotFoundException('Профиль не найден');
    frontProfile = this.service.convertProfileB2F(source);
    const found = frontProfile.name.match(/(#)(\d{0,})$/);
    if (!found) frontProfile.name = frontProfile.name + ' #2';
    else {
      if (found[2]) {
        frontProfile.name =
          frontProfile.name.replace(/\d{1,}$/, '') + (Number(found[2]) + 1);
      } else {
        frontProfile.name = frontProfile.name + ' #2';
      }
    }
    return {
      isCreate: true,
      profile: frontProfile,
    };
  }
  @UseGuards(AuthGuard)
  @Post('delete/unconfirm')
  async profileDelUnconfirm(@Body() body, @Res() res: Response) {
    this.logger.debug(`try ask to delete profile ${body.name}`, this.prefix);
    this.logger.trace(body, this.prefix, '[delete/unconfirm]');
    const profile = await this.service.findProfile(body.name);
    if (!profile) throw new NotFoundException('Профиль не найден');
    return res.render('profile_delete_unconfirm', { name: profile.name });
  }
  // Выводить список работающих потоков на этом профиле?
  @UseGuards(AuthGuard)
  @Post('delete/confirm')
  async profileDelСonfirm(@Body() body, @Res() res: Response) {
    this.logger.debug(`try to delete profile ${body.name}`, this.prefix);
    this.logger.trace(body, this.prefix, '[delete/confirm]');
    const deRes: boolean = await this.service.deteleProfile(body.name);
    if (!deRes) throw new NotFoundException('Профиль не найден');
    return res.redirect('/profiles');
  }
}
