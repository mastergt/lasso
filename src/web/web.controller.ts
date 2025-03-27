import { Body, Controller, Get, Post, Query, Render, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { Request, Response } from 'express';
import { LoggerService } from '../logger/logger.service';
import { WebService } from './web.service';
import { AuthGuard } from '../auth/auth.guard';
import { FrontStream, Stream } from '../streams/stream.interface';
import { createReadStream } from 'fs';
import { join } from 'path';
import { FileInterceptor } from '@nestjs/platform-express';
import { SortParams } from './web.interface';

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
    async index(@Query() data: SortParams) {
        this.logger.debug(`render index`)
        let streams: FrontStream[] = await this.service.makeFrontStreamList();
        if (!data.field) {
            streams = streams.sort((a, b) => a.number - b.number); // Сортировка по умолчанию.
        }
        let order: boolean = false;
        if (data.order == 'asc') order = true;
        streams = this.service.sorter(streams, data.field, order);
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