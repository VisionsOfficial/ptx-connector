import { expect } from 'chai';
import { NodeSignal, NodeSupervisor } from 'dpcp-library/lib';
import {
    purgeServiceChains,
    serviceChainRetentionMs,
    stopServiceChainPurge,
} from '../../libs/loaders/serviceChainPurge';

const RETENTION = 1000;

describe('Service chain purge', () => {
    let supervisor: NodeSupervisor;
    let state: any;

    const deploy = async (data: unknown) => {
        const chainId = supervisor.createChain([
            { services: [], location: 'local', chainId: '' },
        ] as any);
        supervisor.getChain(chainId).dataRef = data as any;
        const nodeId = (await supervisor.handleRequest({
            signal: NodeSignal.NODE_CREATE,
            params: { services: [], chainId, index: 0, count: 1 },
        } as any)) as string;
        return { chainId, nodeId };
    };

    beforeEach(() => {
        stopServiceChainPurge();
        supervisor = NodeSupervisor.retrieveService();
        state = supervisor as any;
        state.chains.clear();
        state.childChains.clear();
        state.nodes.clear();
    });

    after(() => stopServiceChainPurge());

    it('should find the state of the library where it is expected', () => {
        expect(state.chains).to.be.instanceOf(Map);
        expect(state.childChains).to.be.instanceOf(Map);
        expect(state.nodes).to.be.instanceOf(Map);
    });

    it('should keep a chain during the retention', async () => {
        const { chainId, nodeId } = await deploy({ secret: 'payload' });

        expect(purgeServiceChains(supervisor, 0, RETENTION)).to.equal(0);
        expect(purgeServiceChains(supervisor, 999, RETENTION)).to.equal(0);

        expect(supervisor.getChain(chainId).dataRef).to.deep.equal({
            secret: 'payload',
        });
        expect(supervisor.getNodes().has(nodeId)).to.equal(true);
    });

    it('should release a chain, its data and its nodes after the retention', async () => {
        const { chainId, nodeId } = await deploy({ secret: 'payload' });
        state.childChains.set(chainId, ['child']);

        purgeServiceChains(supervisor, 0, RETENTION);
        expect(purgeServiceChains(supervisor, 1000, RETENTION)).to.equal(1);

        expect(supervisor.getChain(chainId)).to.equal(undefined);
        expect(supervisor.getNodes().has(nodeId)).to.equal(false);
        expect(state.childChains.has(chainId)).to.equal(false);
    });

    it('should only release the chains that are old enough', async () => {
        const old = await deploy('old');
        purgeServiceChains(supervisor, 0, RETENTION);
        const recent = await deploy('recent');
        purgeServiceChains(supervisor, 600, RETENTION);

        expect(purgeServiceChains(supervisor, 1000, RETENTION)).to.equal(1);
        expect(supervisor.getChain(old.chainId)).to.equal(undefined);
        expect(supervisor.getNodes().has(old.nodeId)).to.equal(false);
        expect(supervisor.getChain(recent.chainId)).to.not.equal(undefined);
        expect(supervisor.getNodes().has(recent.nodeId)).to.equal(true);

        expect(purgeServiceChains(supervisor, 1600, RETENTION)).to.equal(1);
        expect(supervisor.getChain(recent.chainId)).to.equal(undefined);
    });

    it('should release the nodes of a chain this connector only hosts a node of', async () => {
        const nodeId = (await supervisor.handleRequest({
            signal: NodeSignal.NODE_CREATE,
            params: { services: [], chainId: 'remote', index: 1, count: 2 },
        } as any)) as string;

        purgeServiceChains(supervisor, 0, RETENTION);
        expect(purgeServiceChains(supervisor, 1000, RETENTION)).to.equal(1);
        expect(supervisor.getNodes().has(nodeId)).to.equal(false);
    });

    it('should read the retention from SERVICE_CHAIN_RETENTION', () => {
        const previous = process.env.SERVICE_CHAIN_RETENTION;
        try {
            process.env.SERVICE_CHAIN_RETENTION = '120';
            expect(serviceChainRetentionMs()).to.equal(120000);
            process.env.SERVICE_CHAIN_RETENTION = 'never';
            expect(serviceChainRetentionMs()).to.equal(3600000);
            process.env.SERVICE_CHAIN_RETENTION = '0';
            expect(serviceChainRetentionMs()).to.equal(3600000);
        } finally {
            if (previous === undefined) {
                delete process.env.SERVICE_CHAIN_RETENTION;
            } else {
                process.env.SERVICE_CHAIN_RETENTION = previous;
            }
        }
    });
});
