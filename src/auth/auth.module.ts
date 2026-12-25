import { Global, Module } from '@nestjs/common';
import { AuthService } from './auth.service';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule } from '../config/config.module';
import { ConfigService } from '../config/config.service';
import { AuthController } from './auth.controller';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth.guard';
import { CsrfService } from './csrf.service';
import { LoginRateLimiter } from './login-rate-limiter';
import { AuthExceptionFilter } from './auth-exception.filter';
import { requireSecret } from './security-settings';
import { ZitadelService } from './zitadel.service';
@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        secret: requireSecret(configService),
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [
    ZitadelService,
    AuthService,
    CsrfService,
    LoginRateLimiter,
    AuthGuard,
    { provide: APP_GUARD, useExisting: AuthGuard },
    { provide: APP_FILTER, useClass: AuthExceptionFilter },
  ],
  controllers: [AuthController],
  exports: [AuthService, CsrfService, AuthGuard],
})
export class AuthModule {}
