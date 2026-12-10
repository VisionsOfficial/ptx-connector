import crypto from 'crypto';

export const EXCHANGE_KEY_HEADER = 'x-exchange-key';
export const EXCHANGE_HANDSHAKE_HEADER = 'x-exchange-handshake';

export type ExchangeGuardMode = 'off' | 'report' | 'enforce';

const MIN_SECRET_LENGTH = 32;

/**
 * Mode of the exchange guard from ENABLE_EXCHANGE_GUARD: true or enforce refuses, report only logs, anything else is off
 */
export const exchangeGuardMode = (): ExchangeGuardMode => {
    const value = (process.env.ENABLE_EXCHANGE_GUARD ?? '')
        .trim()
        .toLowerCase();
    if (value === 'true' || value === 'enforce') return 'enforce';
    if (value === 'report') return 'report';
    return 'off';
};

/**
 * Random secret used as exchange key or as handshake token
 */
export const generateExchangeSecret = (): string =>
    crypto.randomBytes(32).toString('base64url');

/**
 * A secret received from a peer must be a string long enough to be unguessable
 */
export const isExchangeSecret = (value: unknown): value is string =>
    typeof value === 'string' && value.length >= MIN_SECRET_LENGTH;

const digest = (value: string) =>
    crypto.createHash('sha256').update(value).digest();

/**
 * Constant time comparison of two secrets, false when one of them is missing
 */
export const sameExchangeSecret = (a: unknown, b: unknown): boolean => {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) {
        return false;
    }
    return crypto.timingSafeEqual(digest(a), digest(b));
};
