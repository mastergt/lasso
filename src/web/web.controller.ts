import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Query,
  Render,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Response } from 'express';
import { LoggerService } from '../logger/logger.service';
import { WebService } from './web.service';
import { AuthGuard } from '../auth/auth.guard';
import { FrontStream } from '../streams/stream.interface';
import { MAX_IMPORT } from '../db/configuration';
import { FileInterceptor } from '@nestjs/platform-express';
import { SortParams } from './web.interface';
import { Operate, View } from '../auth/access';
import { AuthenticatedRequest } from '../auth/auth.service';

@Controller()
export class WebController {
  private readonly prefix = '[WebController]';
  constructor(
    private readonly logger: LoggerService,
    private readonly service: WebService,
  ) {}
  @View()
  @Get()
  @UseGuards(AuthGuard)
  @Render('index')
  async index(@Query() data: SortParams) {
    this.logger.debug(`render index`);
    let streams: FrontStream[] = await this.service.makeFrontStreamList();
    if (!data.field) {
      streams = streams.sort((a, b) => a.number - b.number); // Сортировка по умолчанию.
    }
    return { streams: streams };
  }
  @Get('db.json')
  @UseGuards(AuthGuard)
  async backupConfig(@Res() res: Response) {
    const bytes = await this.service.backupConfig();
    return res
      .set('Cache-Control', 'no-store')
      .attachment('db.json')
      .send(bytes);
  }
  @Post('upload/config')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_IMPORT, files: 1, fields: 1, fieldSize: 4096 },
    }),
  )
  async uploadConfig(@UploadedFile() file: Express.Multer.File) {
    if (!file?.buffer)
      throw new BadRequestException('Не выбран файл конфигурации');
    return { isSuccess: await this.service.rewriteConfig(file.buffer) };
  }
  @Operate()
  @Post('all/stream/start')
  async allStreamsStart(@Req() req: AuthenticatedRequest) {
    this.logger.info(`start ALL streams`, this.prefix, '[allStreamsStart]');
    await this.service.startAllStreams(req.auth);
    return 'ok';
  }
  @Operate()
  @Post('all/stream/stop')
  async allStreamsStop(@Req() req: AuthenticatedRequest) {
    this.logger.info(`stop ALL streams`, this.prefix, '[allStreamsStop]');
    await this.service.stopAllStreams(req.auth);
    return 'ok';
  }
}
