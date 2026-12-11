import { NodeSupervisor } from 'dpcp-library/lib';
import { Logger } from '../loggers';

const DEFAULT_RETENTION_SECONDS = 3600;
const MAX_SWEEP_INTERVAL_MS = 60 * 1000;

type SupervisedNode = {
    getConfig?: () => { chainId?: string } | null;
};

/**
 * State the dpcp-library supervisor keeps for every chain it has seen and never releases:
 * the chain configuration (with the signed consent), the data the chain was started with and the nodes with their output.
 */
type SupervisorState = {
    chains?: Map<string, unknown>;
    childChains?: Map<string, string[]>;
    nodes?: Map<string, SupervisedNode>;
};

const firstSeen = new Map<string, number>();
let sweeper: NodeJS.Timeout | undefined;

const asMap = <T>(value: unknown): Map<string, T> =>
    value instanceof Map ? value : new Map<string, T>();

/**
 * How long a service chain is kept in memory, from SERVICE_CHAIN_RETENTION in seconds (one hour by default).
 * It must stay longer than the longest chain, a suspended node needs its state to be resumed.
 */
export const serviceChainRetentionMs = (): number => {
    const seconds = Number(process.env.SERVICE_CHAIN_RETENTION);
    return (
        (Number.isFinite(seconds) && seconds > 0
            ? seconds
            : DEFAULT_RETENTION_SECONDS) * 1000
    );
};

/**
 * Releases the chains this connector has known for longer than the retention, with their nodes and data
 * @param supervisor The dpcp-library supervisor
 * @param now Current time in milliseconds
 * @param retentionMs Retention in milliseconds
 * @returns The number of chains released
 */
export const purgeServiceChains = (
    supervisor: NodeSupervisor,
    now: number = Date.now(),
    retentionMs: number = serviceChainRetentionMs()
): number => {
    const state = supervisor as unknown as SupervisorState;
    const chains = asMap<unknown>(state?.chains);
    const childChains = asMap<string[]>(state?.childChains);
    const nodes = asMap<SupervisedNode>(state?.nodes);

    const chainOf = (node: SupervisedNode) => node?.getConfig?.()?.chainId;

    const live = new Set<string>([...chains.keys(), ...childChains.keys()]);
    for (const node of nodes.values()) {
        const chainId = chainOf(node);
        if (chainId) live.add(chainId);
    }

    for (const chainId of live) {
        if (!firstSeen.has(chainId)) firstSeen.set(chainId, now);
    }

    const expired = new Set<string>();
    for (const [chainId, seenAt] of firstSeen) {
        if (!live.has(chainId)) {
            firstSeen.delete(chainId);
        } else if (now - seenAt >= retentionMs) {
            expired.add(chainId);
        }
    }

    if (expired.size === 0) return 0;

    for (const [nodeId, node] of nodes) {
        if (expired.has(chainOf(node))) nodes.delete(nodeId);
    }

    for (const chainId of expired) {
        chains.delete(chainId);
        childChains.delete(chainId);
        firstSeen.delete(chainId);
    }

    return expired.size;
};

/**
 * Starts the periodic release of finished service chains, once per process
 * @param supervisor The dpcp-library supervisor
 */
export const startServiceChainPurge = (supervisor: NodeSupervisor): void => {
    if (sweeper) return;

    sweeper = setInterval(() => {
        try {
            const released = purgeServiceChains(supervisor);
            if (released > 0) {
                Logger.info({
                    message: `Released ${released} service chain(s) from memory`,
                    location: 'serviceChainPurge',
                });
            }
        } catch (e) {
            Logger.error({
                message: `Service chain purge failed: ${(e as Error).message}`,
                location: 'serviceChainPurge',
            });
        }
    }, Math.min(serviceChainRetentionMs(), MAX_SWEEP_INTERVAL_MS));

    sweeper.unref();
};

/**
 * Stops the periodic release and forgets the chains seen so far
 */
export const stopServiceChainPurge = (): void => {
    if (sweeper) clearInterval(sweeper);
    sweeper = undefined;
    firstSeen.clear();
};
