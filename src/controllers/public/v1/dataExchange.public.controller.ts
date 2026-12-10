import { NextFunction, Request, Response } from 'express';
import { restfulResponse } from '../../../libs/api/RESTfulResponse';
import { DataExchange } from '../../../utils/types/dataExchange';
import { DataExchangeStatusEnum } from '../../../utils/enums/dataExchangeStatusEnum';
import { assertPublicProxy, assertPublicUrl } from '../../../utils/ssrfGuard';
import { assertEndpointIsParty } from '../../../utils/contractTrust';
import { Logger } from '../../../libs/loggers';
import {
    EXCHANGE_HANDSHAKE_HEADER,
    exchangeGuardMode,
    generateExchangeSecret,
    isExchangeSecret,
    sameExchangeSecret,
} from '../../../utils/exchangeKey';
import {
    assertTrustedCatalogUrl,
    assertTrustedContractUrl,
    peerGuardOptions,
} from '../../../utils/trustedOrigins';

const UPDATABLE_FIELDS = [
    'consumerDataExchange',
    'providerDataExchange',
    'status',
    'payload',
    'error',
    'providerData',
];

/**
 * Refuses exchange fields pointing outside of the trusted contract manager and catalog, or to internal endpoints
 * @param payload
 */
const assertExchangeTargets = async (payload: any) => {
    if (payload?.contract !== undefined) {
        await assertTrustedContractUrl(payload.contract);
    }

    for (const endpoint of [
        payload?.consumerEndpoint,
        payload?.providerEndpoint,
    ]) {
        if (endpoint) {
            await assertPublicUrl(endpoint, await peerGuardOptions());
        }
    }

    for (const proxy of [payload?.consumerProxy, payload?.providerProxy]) {
        await assertPublicProxy(proxy, await peerGuardOptions());
    }

    for (const element of [
        ...(payload?.resources ?? []),
        ...(payload?.purposes ?? []),
    ]) {
        if (element?.resource) await assertTrustedCatalogUrl(element.resource);
        if (element?.serviceOffering) {
            await assertTrustedCatalogUrl(element.serviceOffering);
        }
    }
};

/**
 * Generates the exchange key when the creator sent a handshake token and is a party of the contract.
 * The key is never taken from the request, it is only delivered through the callback to the endpoint declared in the catalog.
 * @param payload
 * @param handshake
 */
const issueExchangeKey = async (
    payload: any,
    handshake: unknown
): Promise<string | undefined> => {
    if (payload?.consumerDataExchange && payload?.providerDataExchange) {
        return undefined;
    }

    const mode = exchangeGuardMode();
    const requested = isExchangeSecret(handshake);
    if (!requested && mode !== 'enforce') return undefined;

    try {
        await assertEndpointIsParty(
            payload?.contract,
            payload?.consumerEndpoint ?? payload?.providerEndpoint,
            payload?.consumerEndpoint
                ? payload?.consumerProxy
                : payload?.providerProxy
        );
    } catch (e) {
        if (mode === 'enforce') throw e;
        Logger.error({
            message: `Exchange key not issued: ${e.message}`,
            location: 'createDataExchange',
        });
        return undefined;
    }

    return requested ? generateExchangeSecret() : undefined;
};

/**
 * Stores the exchange key delivered by the peer, only once and only with the handshake token this connector sent
 * @param id
 * @param offered
 * @param handshake
 */
const acceptExchangeKey = async (
    id: string,
    offered: unknown,
    handshake: unknown
): Promise<boolean> => {
    const dataExchange = await DataExchange.findById(id)
        .select('+exchangeKey +exchangeHandshake')
        .lean();

    if (
        !dataExchange ||
        dataExchange.exchangeKey ||
        !isExchangeSecret(offered) ||
        !sameExchangeSecret(handshake, dataExchange.exchangeHandshake)
    ) {
        return false;
    }

    const updated = await DataExchange.updateOne(
        {
            _id: id,
            exchangeKey: null,
            exchangeHandshake: dataExchange.exchangeHandshake,
        },
        { $set: { exchangeKey: offered }, $unset: { exchangeHandshake: 1 } }
    );

    return updated.modifiedCount === 1;
};

/**
 * create a data exchange
 * @param req
 * @param res
 * @param next
 */
export const createDataExchange = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const { exchangeKey, exchangeHandshake, ...payload } = req.body ?? {};
        await assertExchangeTargets(payload);
        const issuedKey = await issueExchangeKey(payload, exchangeHandshake);
        const dataExchange = await DataExchange.create({
            ...payload,
            exchangeKey: issuedKey,
        });
        await dataExchange.syncWithParticipant(
            issuedKey ? exchangeHandshake : undefined
        );
        return restfulResponse(res, 200, dataExchange);
    } catch (err) {
        if (err.statusCode) {
            return restfulResponse(res, err.statusCode, {
                error: err.message,
            });
        }
        next(err);
    }
};

/**
 * get all data exchanges
 * @param req
 * @param res
 * @param next
 */
export const getDataExchanges = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const dataExchanges = await DataExchange.find();
        return restfulResponse(res, 200, dataExchanges);
    } catch (err) {
        next(err);
    }
};

/**
 * get a data exchange by id
 * @param req
 * @param res
 * @param next
 */
export const getDataExchangeById = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const dataExchange = await DataExchange.findById(req.params.id);
        if (!dataExchange) {
            return restfulResponse(res, 404, {
                error: 'Data exchange not found',
            });
        }
        return restfulResponse(res, 200, dataExchange);
    } catch (err) {
        next(err);
    }
};

/**
 * update the synchronisation fields of a data exchange (ids, status, error, provider data)
 * @param req
 * @param res
 * @param next
 */
export const updateDataExchange = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        if (
            req.body?.exchangeKey !== undefined &&
            !(await acceptExchangeKey(
                req.params.id,
                req.body.exchangeKey,
                req.headers[EXCHANGE_HANDSHAKE_HEADER]
            ))
        ) {
            return restfulResponse(res, 403, {
                error: 'Exchange key rejected',
            });
        }

        const update: { [key: string]: unknown } = {};
        for (const field of UPDATABLE_FIELDS) {
            if (req.body?.[field] !== undefined) {
                update[field] = req.body[field];
            }
        }

        const dataExchange = await DataExchange.findByIdAndUpdate(
            req.params.id,
            update
        );

        if (!dataExchange) {
            return restfulResponse(res, 404, {
                error: 'Data exchange not found',
            });
        }

        return restfulResponse(res, 200, dataExchange);
    } catch (err) {
        next(err);
    }
};

/**
 * update a data exchange
 * @param req
 * @param res
 * @param next
 */
export const updateDataExchangeDataProcessing = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const { id, index } = req.params;

        const dataExchange = await DataExchange.findById(req.params.id);

        if (!dataExchange) {
            return restfulResponse(res, 404, {
                error: 'Data exchange not found',
            });
        }

        dataExchange.serviceChain.services[parseInt(index)].completed = true;

        if (parseInt(index) === dataExchange.serviceChain.services.length - 1) {
            await dataExchange?.updateStatus(
                DataExchangeStatusEnum.IMPORT_SUCCESS
            );
        }

        await dataExchange.save();

        return restfulResponse(res, 200, dataExchange);
    } catch (err) {
        next(err);
    }
};

/**
 * change the status of the data exchange to error and return a restfull response
 * @param req
 * @param res
 */
export const error = async (req: Request, res: Response) => {
    const { origin, payload } = req.body;
    const dataExchange = await dataExchangeError(
        req.params.id,
        origin,
        payload
    );
    return restfulResponse(res, 200, dataExchange);
};

/**
 * change the status of the data exchange to success and return a restfull response
 * @param req
 * @param res
 */
export const success = async (req: Request, res: Response) => {
    const { origin } = req.body;
    const dataExchange = await dataExchangeSuccess(req.params.id, origin);
    return restfulResponse(res, 200, dataExchange);
};

/**
 * All the data exchange Error that can occur in the process
 * @param id
 * @param origin
 * @param payload
 */
export const dataExchangeError = async (
    id: string,
    origin: string,
    payload?: string
) => {
    try {
        let status;

        switch (origin) {
            case 'provider':
                status = DataExchangeStatusEnum.PROVIDER_EXPORT_ERROR;
                break;
            case 'consumer':
                status = DataExchangeStatusEnum.CONSUMER_IMPORT_ERROR;
                break;
            default:
                status = DataExchangeStatusEnum.UNDEFINED_ERROR;
                break;
        }

        return await DataExchange.findByIdAndUpdate(id, {
            status: status,
            updatedAt: new Date().getDate(),
            payload,
        });
    } catch (err) {
        throw error;
    }
};

/**
 * all the data exchange success that can occur in the process
 * @param id
 * @param origin
 */
export const dataExchangeSuccess = async (id: string, origin: string) => {
    try {
        let status;

        switch (origin) {
            case 'provider':
                status = DataExchangeStatusEnum.EXPORT_SUCCESS;
                break;
            case 'consumer':
                status = DataExchangeStatusEnum.IMPORT_SUCCESS;
                break;
            default:
                status = DataExchangeStatusEnum.UNDEFINED_ERROR;
                break;
        }

        return await DataExchange.findByIdAndUpdate(
            id,
            {
                status: status,
                updatedAt: new Date(),
            },
            { new: true }
        );
    } catch (err) {
        throw error;
    }
};
