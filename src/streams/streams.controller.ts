import { Body, Controller, Get, Param, Post, Put, Query, Render, Res, UseGuards } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { StreamsService } from './streams.service';
import e, { Response } from 'express';
import { FfmpegEngineService } from './ffmpeg.engine.service';
import { SaveStream, Stream, Ffmpeg, LogStreamInput, LogStream } from './stream.interface';
import { AuthGuard } from '../auth/auth.guard';
import { ProfilesService } from '../profiles/profiles.service';
import { error } from 'console';
import { OptionsService } from '../options/options.service';
/**
 * Контроллер для управления потоками. 
 * Задачи:
 * 1. Добавить поток. 
 * 2. Править поток.
 * 3. Удалить поток.
 * 4. Управление потоком (старт, стоп)
 */
@Controller('streams')
export class StreamsController {
    private readonly prefix = '[StreamsController]'
    constructor(
        private readonly logger: LoggerService,
        private readonly service: StreamsService,
        private readonly profileService: ProfilesService,
        private readonly options: OptionsService
    ) { }
    @UseGuards(AuthGuard)
    @Get('edit')
    async startEditStream(@Query('number') number: number, @Res() res: Response) {
        this.logger.trace(number, this.prefix, '[startEditStream]')
        this.logger.debug(`start find stream number: ${number}`, this.prefix, '[startEditStream]')
        let stream: Stream = await this.service.findStream(number);
        this.logger.trace(stream, this.prefix, '[startEditStream]')
        let profiles = await this.profileService.getProfileNames();
        return res.render('stream/form', {
            isCreate: false,
            stream: stream,
            profiles: profiles
        })
    }
    @UseGuards(AuthGuard)
    @Get('create')
    async startCreateStream(@Res() res: Response) {
        this.logger.debug(`start create stream`, this.prefix, '[startCreateStream]')
        let profiles = await this.profileService.getProfileNames();
        return res.render('stream/form', {
            isCreate: true,
            isNotSelected: true,
            stream: {},
            profiles: profiles
        })
    }
    /**
     * Сохранить изменения. Добавить проверку формы?
     */
    @UseGuards(AuthGuard)
    @Post('edit')
    async updateStream(@Body() stream: Stream, @Res() res: Response) {
        this.logger.trace(stream, this.prefix, '[updateStream]')
        this.logger.trace(stream.inputs, this.prefix, '[updateStream]')
        stream.inputs = stream.inputs.filter(input => {
            input.uri = input.uri.replace(/\s/g, '');
            if (input.uri) return true;
        })
        // После редактирования потоков - делаем все инпуты  неполоманными. Посмотрим надо ли оно потому будет.
        stream.inputs.map(str => {
            str.isBroken = false
            return str;
        })
        await this.service.updateStream(stream)
        return res.redirect('/');
    }
    @UseGuards(AuthGuard)
    @Get('logs')
    @Render('stream/logs')
    async renderLogsPage(@Query() data: Partial<Stream>,): Promise<LogStream> {
        this.logger.trace(data, this.prefix, '[renderLogsPage]')
        let stream = await this.service.findStream(data.number);
        let onlineStream = await this.service.findRunningStream(data.number)
        let logStreamInputs: LogStreamInput[] = []
        stream.inputs.forEach(inpt => { // Копирование объектов!
            logStreamInputs.push(Object.assign({}, inpt) as LogStreamInput);
        })
        this.logger.warn(logStreamInputs, this.prefix, '[renderLogsPage]')
        for (let el of logStreamInputs) {
            console.log(el);
            if (!el.isActive) {
                el.trclass = 'secondary'
                el.status = 'Выключен'
                el.buttonDisabled = true;
                continue;
            }
            if (el.isBroken) {
                el.trclass = 'danger'
                el.status = 'Сломан'
                el.buttonDisabled = true;
            }
            else {
                el.trclass = 'success'
                el.status = 'Рабочий, в резерве';
                el.buttonDisabled = false;
            }
            if (onlineStream)
                if (el.uri == onlineStream.uri) {
                    el.status = 'Рабочий, онлайн'
                    el.buttonDisabled = true;
                }
        }
        this.logger.trace(logStreamInputs, this.prefix, '[logStreamInputs]')
        return {
            name: stream.name,
            number: stream.number,
            inputs: logStreamInputs
        };
    }
    //Добавить проверку формы?
    @UseGuards(AuthGuard)
    @Post('create')
    async createStream(@Body() stream: Stream, @Res() res: Response) {
        this.logger.trace(stream, this.prefix, '[createStream]')
        stream.inputs = stream.inputs.filter(input => {
            input.uri = input.uri.replace(/\s/g, '');
            if (input.uri) return true;
        })
        let checkStreamRes = this.service.validateStream(stream);
        if (!checkStreamRes.isValid) {
            let profiles = await this.profileService.getProfileNames();
            return res.render('stream/form', {
                isCreate: true,
                isClone: true,
                stream: stream,
                profiles: profiles,
                error: checkStreamRes.message
            })
        }
        await this.service.createStream(stream)
        // Если опция автостарт - запустить поток.
        let isAutoStart = await this.options.isAutostartStream();
        if (isAutoStart) this.service.startStreamButton(stream.number);
        return res.redirect('/');
    }
    @UseGuards(AuthGuard)
    @Get(':number/status')
    streamStatus(@Param('number') number: number) {
        number = Number(number);
        let runningStream = this.service.findRunningStream(number);
        return runningStream.stats;
    }
    @UseGuards(AuthGuard)
    @Post('stop')
    async streamStopButton(@Body('number') number: number, @Res() res: Response) {
        this.logger.debug(`try to stop stream ${number}`, this.prefix);
        await this.service.stopStream(number)
        return res.redirect('/')
    }
    @UseGuards(AuthGuard)
    @Post('start')
    async streamStartButton(@Body('number') number: number, @Res() res: Response) {
        this.logger.debug(`try to start stream ${number}`, this.prefix);
        await this.service.startStreamButton(number)
        return res.redirect('/')
    }
    @UseGuards(AuthGuard)
    @Put('restart')
    async streamRestartButton(@Body('number') number: number, @Res() res: Response) {
        this.logger.debug(`try to REstart stream ${number}`, this.prefix);
        await this.service.stopStream(number);
        await this.service.delay(1000);
        await this.service.startStreamButton(number);
        return '';
    }
    @UseGuards(AuthGuard)
    @Post('delete/unconfirm')
    async streamDelUnconfirm(@Body() body, @Res() res: Response) {
        this.logger.debug(`try ask to delete stream ${body.number}`, this.prefix);
        this.logger.trace(body, this.prefix, '[delete/unconfirm]');
        return res.render('stream/delete_unconfirm', body);
    }
    @UseGuards(AuthGuard)
    @Post('delete/confirm')
    async streamDelСonfirm(@Body() body, @Res() res: Response) {
        this.logger.debug(`try to delete stream ${body.number}`, this.prefix);
        this.logger.trace(body, this.prefix, '[delete/confirm]');
        let deRes: boolean = await this.service.deteleStream(body.number)
        return res.redirect('/')
    }
    @UseGuards(AuthGuard)
    @Post('clone/start')
    @Render('stream/form')
    async cloneProfileRender(@Body() stream: Stream) {
        let newNumber: number = await this.service.detectUniqueFreeNumber();
        stream.number = newNumber;
        let profiles = await this.profileService.getProfileNames();
        return {
            isCreate: true,
            isClone: true,
            stream: stream,
            profiles: profiles
        }
    }
    /**
 * Немедленное переключение источника вещания.Механизм - ставим в бд приоритет 1 для этого uri и меняем в текущем стриме.
 */
    @UseGuards(AuthGuard)
    @Post('switch')
    // @Render('stream/logs')
    async switchUriStream(@Body() params: any, @Res() res: Response) {
        this.logger.trace(params, this.prefix, '[switchUriStream]')
        this.logger.info(`switch stream number ${params.number} to uri ${params.uri} by user command`);
        let switchRes = await this.service.topUriPriority(params.number, params.uri);
        if (switchRes) {
            let restartRes = await this.service.restartRunningStream(params.number);
            if (!restartRes) {
                this.logger.error(`failed to restart running stream ${params.number}`, this.prefix);
            }
        } // а если вдруг не получилось в бэке поменять? Не обработан сценарий!
        return res.redirect(`/streams/logs?number=${params.number}&name=${params.name}`)
    }
    /**
     * Создать задание на смену источника.
     * @param params 
     * @returns 
     * 
     */
    @UseGuards(AuthGuard)
    @Get('sheduler/create')
    async sheduleSwitchStream(@Query() params: any): Promise<boolean> {
        this.logger.debug(`start to shedule switch stream`, this.prefix, '[sheduleSwitchStream]')
        if (!params.number || !params.uri) {
            this.logger.error(`missing number or uri. Halt`, this.prefix, '[sheduleSwitchStream]');
            return false;
        }
        let curStream: Stream = await this.service.findStream(params.number);
        if (!curStream) {
            this.logger.error(`stream ${params.number} not found in DB!`, this.prefix, '[sheduleSwitchStream]')
            return false;
        }
        let index = curStream.inputs.findIndex(r => r.uri == params.uri);
        if (index == -1) {
            this.logger.warn(`${params.uri} for stream ${params.number} - not found`, this.prefix, '[sheduleSwitchStream]')
            return false
        }
        if (params.isFlap == 'true') { // Если до 1 флапа - просто обновить конфиг без рестарта. ВНИМАНИЕ!!!! Дубликат кода выше!!!
            this.logger.debug(`switch to first flap ${params.number}`, this.prefix, '[sheduleSwitchStream]')
            let input = curStream.inputs.splice(index, 1);
            this.logger.debug(input, this.prefix, '[sliced input]')
            curStream.inputs.unshift(input[0]);
            // Пересчитать priority
            let i = 1;
            curStream.inputs.forEach(input => {
                input.priority = i;
                i++;
            })
        } else { // а вот тут уже - полноценная смена источника по планировщику.
            //
            if (!params.time) {
                this.logger.error(`stream ${params.number}incorrect time`, this.prefix, '[sheduleSwitchStream]')
                return false;
            }
            this.logger.trace(params.time, this.prefix, '[sheduleSwitchStream]')
            curStream.inputs[index].scheduled = { at: params.time }
            this.service.updateStream(curStream);
        }
        this.logger.trace(params)
        return true;
    }
}
