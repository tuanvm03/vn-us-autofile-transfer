import { JWT_EXPIRES_IN_SECONDS, USER_ROLES, type JwtClaims, type UserRole } from '@autofile/shared';
import { SignJWT, jwtVerify } from 'jose';
import { AppHttpError } from './http.js';

const JWT_ISSUER = 'vn-us-autofile-api';
const JWT_AUDIENCE = 'vn-us-autofile-clients';
const MIN_SECRET_LENGTH = 32;

function getSecretKeyBytes(secret: string): Uint8Array {
  if (!secret || secret.trim().length < MIN_SECRET_LENGTH) {
    throw new AppHttpError(
      500,
      'SERVER_MISCONFIGURED',
      `JWT_SECRET environment variable must be configured with at least ${MIN_SECRET_LENGTH} characters.`,
    );
  }
  return new TextEncoder().encode(secret);
}

export async function signAccessToken(
  claims: Omit<JwtClaims, 'iat' | 'exp'>,
  jwtSecret: string,
  expiresInSeconds: number = JWT_EXPIRES_IN_SECONDS,
): Promise<string> {
  const key = getSecretKeyBytes(jwtSecret);
  const nowSec = Math.floor(Date.now() / 1000);

  return new SignJWT({
    username: claims.username,
    fullName: claims.fullName,
    role: claims.role,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(claims.sub)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + expiresInSeconds)
    .sign(key);
}

export async function verifyAccessToken(token: string, jwtSecret: string): Promise<JwtClaims> {
  const key = getSecretKeyBytes(jwtSecret);

  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });

    const sub = payload.sub;
    const username = payload.username;
    const fullName = payload.fullName;
    const role = payload.role;

    if (
      typeof sub !== 'string' ||
      !sub ||
      typeof username !== 'string' ||
      typeof fullName !== 'string' ||
      typeof role !== 'string' ||
      !(USER_ROLES as readonly string[]).includes(role)
    ) {
      throw new AppHttpError(401, 'INVALID_TOKEN_CLAIMS', 'JWT token claims are malformed.');
    }

    return {
      sub,
      username,
      fullName,
      role: role as UserRole,
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch (err) {
    if (err instanceof AppHttpError) {
      throw err;
    }
    throw new AppHttpError(401, 'INVALID_OR_EXPIRED_TOKEN', 'Authentication token is invalid or expired.');
  }
}
