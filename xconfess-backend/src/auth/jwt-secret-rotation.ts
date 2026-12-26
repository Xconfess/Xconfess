import { ConfigService } from '@nestjs/config';
import { JwtModuleOptions, JwtSecretRequestType } from '@nestjs/jwt';
import * as jwt from 'jsonwebtoken';

export const JWT_PREVIOUS_SECRET_KEY = 'JWT_PREVIOUS_SECRET';
export const JWT_ROTATION_OVERLAP_SECONDS_KEY =
  'JWT_SECRET_ROTATION_OVERLAP_SECONDS';
export const DEFAULT_JWT_ROTATION_OVERLAP_SECONDS = 24 * 60 * 60;

type SecretProviderDone = (
  error: Error | null,
  secret?: string | Buffer,
) => void;

function readOverlapSeconds(configService: ConfigService): number {
  const configured = configService.get<number | string>(
    JWT_ROTATION_OVERLAP_SECONDS_KEY,
    DEFAULT_JWT_ROTATION_OVERLAP_SECONDS,
  );
  const parsed =
    typeof configured === 'number' ? configured : Number(configured);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_JWT_ROTATION_OVERLAP_SECONDS;
}

function isSignedWith(token: string, secret: string): boolean {
  try {
    jwt.verify(token, secret, {
      ignoreExpiration: true,
      ignoreNotBefore: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds the key selection shared by both providers below: the current secret,
 * or the previous one while its rotation overlap is still open. Throws when no
 * configured key signed the token.
 */
function createVerificationSecretResolver(
  configService: ConfigService,
): (rawToken: string) => string {
  const currentSecret = configService.get<string>('JWT_SECRET');
  const previousSecret = configService.get<string>(JWT_PREVIOUS_SECRET_KEY);
  const overlapSeconds = readOverlapSeconds(configService);

  return (rawToken) => {
    if (!currentSecret) {
      throw new Error('JWT_SECRET is not configured');
    }

    if (isSignedWith(rawToken, currentSecret)) {
      return currentSecret;
    }

    if (previousSecret && isSignedWith(rawToken, previousSecret)) {
      const decoded = jwt.decode(rawToken) as jwt.JwtPayload | null;
      const issuedAt = typeof decoded?.iat === 'number' ? decoded.iat : 0;
      const ageSeconds = Math.max(0, Date.now() / 1000 - issuedAt);
      if (ageSeconds <= overlapSeconds) {
        return previousSecret;
      }
      throw new Error('JWT signing key has retired');
    }

    throw new Error('JWT token was not signed by a configured key');
  };
}

/** Callback-style provider for passport-jwt's `secretOrKeyProvider`. */
export function createJwtSecretProvider(configService: ConfigService) {
  const resolveSecret = createVerificationSecretResolver(configService);

  return (
    _request: unknown,
    rawToken: string,
    done: SecretProviderDone,
  ): void => {
    let secret: string;
    try {
      secret = resolveSecret(rawToken);
    } catch (error) {
      done(
        error instanceof Error ? error : new Error('JWT secret resolution failed'),
      );
      return;
    }
    done(null, secret);
  };
}

/**
 * Return-style provider for `JwtModule` / `JwtService`, which never pass a
 * callback. Tokens are always signed with the current secret; verification
 * also accepts the previous one during the rotation overlap.
 */
export function createJwtModuleSecretProvider(
  configService: ConfigService,
): NonNullable<JwtModuleOptions['secretOrKeyProvider']> {
  const resolveSecret = createVerificationSecretResolver(configService);

  return (requestType, tokenOrPayload) => {
    if (requestType === JwtSecretRequestType.SIGN) {
      const currentSecret = configService.get<string>('JWT_SECRET');
      if (!currentSecret) {
        throw new Error('JWT_SECRET is not configured');
      }
      return currentSecret;
    }
    return resolveSecret(tokenOrPayload.toString());
  };
}
