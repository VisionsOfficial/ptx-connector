import { NextFunction, Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import { restfulResponse } from '../../libs/api/RESTfulResponse';
import { Logger } from '../../libs/loggers';
import { DataExchange } from '../../utils/types/dataExchange';
import {
    EXCHANGE_KEY_HEADER,
    exchangeGuardMode,
    sameExchangeSecret,
} from '../../utils/exchangeKey';

const asId = (value: unknown): string | undefined =>
    typeof value === 'string' && value ? value : undefined;

/**
 * Finds the local data exchange a request targets, from the identifier its peer knows it by
 * @param req
 */
const findTargetedExchange = async (req: Request) => {
    const consumerDataExchange = asId(req.body?.consumerDataExchange);
    const providerDataExchange =
        asId(req.body?.providerDataExchange) ??
        asId(req.headers['x-provider-data-exchange']);
    const id = asId(req.params?.id);

    const filter = consumerDataExchange
        ? { consumerDataExchange }
        : providerDataExchange
        ? { providerDataExchange }
        : id && isValidObjectId(id)
        ? { _id: id }
        : null;

    if (!filter) return null;

    return DataExchange.findOne(filter).select('+exchangeKey').lean();
};

/**
 * Tells why a request can not act on a data exchange, undefined when it presents the key of this exchange
 * @param req
 */
const refusalReason = async (
    req: Request
): Promise<{ status: number; error: string } | undefined> => {
    const dataExchange = await findTargetedExchange(req);
    if (!dataExchange) {
        return { status: 404, error: 'Data exchange not found' };
    }

    if (!dataExchange.exchangeKey) {
        return { status: 403, error: 'Data exchange has no exchange key' };
    }

    const presented = req.headers[EXCHANGE_KEY_HEADER];
    if (!presented) {
        return { status: 401, error: 'Missing exchange key' };
    }

    if (!sameExchangeSecret(presented, dataExchange.exchangeKey)) {
        return { status: 403, error: 'Invalid exchange key' };
    }
};

/**
 * Exchange security middleware.
 * When ENABLE_EXCHANGE_GUARD is on, the request must present the key of the data exchange it targets;
 * report mode only logs what would have been refused.
 */
export const exchangeGuard = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    const mode = exchangeGuardMode();
    if (mode === 'off') return next();

    try {
        const refusal = await refusalReason(req);
        if (!refusal) return next();

        Logger.error({
            message: `Exchange guard (${mode}): ${refusal.error} on ${req.method} ${req.originalUrl}`,
            location: 'exchangeGuard',
        });

        if (mode === 'report') return next();

        return restfulResponse(res, refusal.status, { error: refusal.error });
    } catch (e) {
        next(e);
    }
};
