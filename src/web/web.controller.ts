import { Body, Controller, Get, Post, Render, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { Request, Response } from 'express';
import { LoggerService } from '../logger/logger.service';
import { WebService } from './web.service';
import { AuthGuard } from '../auth/auth.guard';
import { FrontStream, Stream } from '../streams/stream.interface';
import { createReadStream } from 'fs';
import { join } from 'path';
import { FileInterceptor } from '@nestjs/platform-express';

@Controller()
export class WebController {
    private readonly prefix = '[WebController]'
    constructor(
        private readonly logger: LoggerService,
        private readonly service: WebService
    ) { }
    @Get()
    @UseGuards(AuthGuard)
    @Render('index')
    async index() {
        this.logger.debug(`render index`)
        let streams: FrontStream[] = await this.service.makeFrontStreamList();
        // this.logger.trace(streams, this.prefix, '[index]')
        return { streams: streams }
    }
    @Get('db.json')
    @UseGuards(AuthGuard)
    backupConfig(@Res() res: Response) {
        try {
            const file = createReadStream(join(__dirname, '..', '..', 'db.json'));
            return file.pipe(res);
        } catch (error) {
            this.logger.error(error);
        }
    }
    @Post('upload/config')
    @Render('uploadconf')
    @UseInterceptors(FileInterceptor('file'))
    uploadConfig(@UploadedFile() file: Express.Multer.File) {
        console.log(file.buffer.toString());
        let res: boolean = this.service.rewriteConfig(file.buffer);
        return { isSuccess: res };
    }
}