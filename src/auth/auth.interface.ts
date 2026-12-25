export const roles = ['monitor', 'operator', 'admin'] as const;
export type Role = (typeof roles)[number];
export interface ZitadelIdentity {
  subject: string;
  login?: string;
  role: Role;
  expires: number;
}
export interface User {
  username: string;
  password?: string;
  zitadel_id?: string;
  role?: Role;
}

export interface JwtPayload {
  provider: 'local' | 'zitadel';
  login?: string;
  username: string;
  role: Role;
  hasPassword: boolean;
  credentialVersion: string;
  jti: string;
  exp: number;
  auth?: string[];
  iat?: number;
}

export interface ChangePassword {
  username: string;
  oldpass: string;
  newpass: string;
  passconfirm: string;
}
