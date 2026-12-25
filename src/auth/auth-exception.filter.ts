import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  UnauthorizedException,
} from '@nestjs/common';
import { Request, Response } from 'express';

@Catch(UnauthorizedException)
export class AuthExceptionFilter implements ExceptionFilter {
  catch(exception: UnauthorizedException, host: ArgumentsHost): void {
    const request = host.switchToHttp().getRequest<Request>();
    const response = host.switchToHttp().getResponse<Response>();
    if (
      request.method === 'GET' &&
      request.headers.accept?.includes('text/html')
    ) {
      response.redirect('/auth/login');
      return;
    }
    response.status(401).json(exception.getResponse());
  }
}
