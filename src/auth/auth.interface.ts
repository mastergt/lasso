export interface JwtPayload {
    username: string;
    // cryptoPass: string;
    auth?: string[];
    iat?: number
}

export interface ChangePassword {
    username: string;
    oldpass: string;
    newpass: string;
    passconfirm: string;
}