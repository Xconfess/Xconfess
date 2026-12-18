import {
  BadRequestException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthService } from './auth.service';
import type { LoginDto } from './dto/login.dto';
import type { UserService } from '../user/user.service';

type PasswordLoginAuthService = Pick<AuthService, 'validateUser' | 'login'>;

/**
 * Single password-login flow shared by `POST /api/auth/login` and the legacy
 * `POST /api/users/login` alias (#2527), so both routes return the same
 * status codes, bodies and error mapping by construction.
 *
 * Returns either the login payload (`access_token`, `user`,
 * `anonymousUserId`) or, for accounts with TOTP enabled, the second-factor
 * challenge `{ twoFactorRequired: true, userId }`.
 */
export async function performPasswordLogin(
  authService: PasswordLoginAuthService,
  loginDto: LoginDto,
): Promise<any> {
  try {
    const validated = await authService.validateUser(
      loginDto.email,
      loginDto.password,
    );

    if (!validated) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // AuthService keeps its UserService private; this mirrors the lookup the
    // auth controller has always performed for the 2FA branch.
    const { userService } = authService as unknown as {
      userService: Pick<UserService, 'findByEmail'>;
    };
    const dbUser = await userService.findByEmail(loginDto.email);
    if (dbUser && dbUser.totpEnabled) {
      return { twoFactorRequired: true, userId: dbUser.id };
    }

    const result = await authService.login(loginDto.email, loginDto.password);
    if (!result) {
      throw new UnauthorizedException('Invalid credentials');
    }
    return result;
  } catch (error) {
    if (error instanceof HttpException) {
      throw error;
    }
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    throw new BadRequestException('Login failed: ' + errorMessage);
  }
}
