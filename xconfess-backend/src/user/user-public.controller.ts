import {
  Body,
  Controller,
  forwardRef,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RegisterDto } from '../auth/dto/register.dto';
import { LoginDto } from '../auth/dto/login.dto';
import { AuthService } from '../auth/auth.service';
import { RateLimit } from '../auth/guard/rate-limit.decorator';
import { performPasswordLogin } from '../auth/password-login';
import { CryptoUtil } from '../common/crypto.util';
import { UserResponse } from './dto/user-response.dto';
import { User } from './entities/user.entity';
import { UserService } from './user.service';

@ApiTags('Users')
@Controller('users')
export class UserPublicController {
  constructor(
    private readonly userService: UserService,
    @Inject(forwardRef(() => AuthService))
    private readonly authService: AuthService,
  ) {}

  @Post('register')
  @ApiOperation({ summary: 'Create a new xConfess account' })
  @ApiBody({ type: RegisterDto })
  @ApiResponse({
    status: 201,
    description: 'Account created.',
  })
  async register(
    @Body() dto: RegisterDto,
    @Req() req: Request,
  ): Promise<{ user: UserResponse }> {
    // Set by RequestIdMiddleware; forwarded so registration failures are
    // traceable from the frontend x-request-id to backend logs (#1730).
    const requestId = (req as Request & { requestId?: string }).requestId;
    const user = await this.userService.create(
      dto.email,
      dto.password,
      dto.username,
      requestId,
    );

    return { user: this.toUserResponse(user) };
  }

  /**
   * Legacy alias of `POST /api/auth/login`, kept because it is part of the
   * documented API (docs/API_INTEGRATION.md, API_DOCUMENTATION.md) and used by
   * existing clients (#2527). It runs the exact same login flow, with the
   * same throttle and rate-limit settings, so status codes, bodies and error
   * mapping cannot drift between the two routes.
   */
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @RateLimit(5, 300)
  @ApiOperation({
    summary: 'Log in with email and password (legacy alias of POST /auth/login)',
  })
  @ApiBody({ type: LoginDto })
  @ApiResponse({
    status: 200,
    description:
      'Login successful. Same response contract as POST /auth/login.',
  })
  @ApiResponse({ status: 401, description: 'Invalid credentials.' })
  @ApiResponse({ status: 429, description: 'Too many login attempts.' })
  async login(@Body() loginDto: LoginDto): Promise<any> {
    return performPasswordLogin(this.authService, loginDto);
  }

  private toUserResponse(user: User): UserResponse {
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      is_active: user.is_active,
      email: CryptoUtil.decrypt(user.emailEncrypted, user.emailIv, user.emailTag),
      notificationPreferences: user.notificationPreferences || {},
      privacy: {
        isDiscoverable: user.isDiscoverable(),
        canReceiveReplies: user.canReceiveReplies(),
        showReactions: user.shouldShowReactions(),
        dataProcessingConsent: user.hasDataProcessingConsent(),
      },
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }
}
