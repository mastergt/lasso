import { Body, Controller, Get, Post, Render, Req } from '@nestjs/common';
import { AuthenticatedRequest } from '../auth/auth.service';
import { CommandJournal } from './command-journal';
import { HttpSettings } from './http-settings';
import { HttpStreamer } from './http-streamer';

// Глобальный AuthGuard: без @View/@Operate — только администраторы.
@Controller('streaming')
export class HttpStreamerController {
  constructor(
    private readonly server: HttpStreamer,
    private readonly journal: CommandJournal,
  ) {}
  @Get()
  @Render('streaming')
  page() {
    return {};
  }
  @Get('status')
  status() {
    return this.server.status();
  }
  @Post()
  async change(
    @Req() req: AuthenticatedRequest,
    @Body('action') action: string,
    @Body('settings') settings: HttpSettings,
  ) {
    let ok = false;
    try {
      await this.server.change(action, settings);
      ok = true;
    } finally {
      await this.journal.streaming(req.auth, action, ok);
    }
    return this.server.status();
  }
}
