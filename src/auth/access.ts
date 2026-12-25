import { SetMetadata } from '@nestjs/common';
import { Role } from './auth.interface';

export const ACCESS = Symbol('minimumRole');
export const View = () => SetMetadata<symbol, Role>(ACCESS, 'monitor');
export const Operate = () => SetMetadata<symbol, Role>(ACCESS, 'operator');
