import { isValidObjectId } from 'mongoose';
import { DataExchange } from '../../utils/types/dataExchange';
import { EXCHANGE_KEY_HEADER } from '../../utils/exchangeKey';

/**
 * Adds the exchange key of a local data exchange to the request sent to its peer connector
 * @param dataExchangeId The id of the local data exchange
 * @param config The axios configuration of the request
 */
export const withExchangeKey = async (
    dataExchangeId: string,
    config: any = {}
) => {
    if (!isValidObjectId(dataExchangeId)) return config;

    const dataExchange = await DataExchange.findById(dataExchangeId)
        .select('+exchangeKey')
        .lean();

    if (!dataExchange?.exchangeKey) return config;

    return {
        ...config,
        headers: {
            ...(config?.headers ?? {}),
            [EXCHANGE_KEY_HEADER]: dataExchange.exchangeKey,
        },
    };
};
