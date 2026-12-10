import { expect } from 'chai';
import { startServer, AppServer } from '../../server';
import request from 'supertest';
import { config, setupEnvironment } from '../../config/environment';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import sinon from 'sinon';
import dns from 'dns';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import {
    getCatalogUri,
    getContractUri,
} from '../../libs/loaders/configuration';
import { DataExchange } from '../../utils/types/dataExchange';
import { Catalog } from '../../utils/types/catalog';
import { Configuration } from '../../utils/types/configuration';
import {
    EXCHANGE_HANDSHAKE_HEADER,
    EXCHANGE_KEY_HEADER,
    generateExchangeSecret,
} from '../../utils/exchangeKey';
dotenv.config({ path: '.env.test' });

describe('Exchange guard and exchange key handshake (PDC-001)', () => {
    let serverInstance: AppServer;
    let mongoServer: MongoMemoryServer;
    let mock: MockAdapter;
    let counter = 0;
    process.env.NODE_ENV = 'test';

    const consumerEndpoint = 'https://consumer-pdc.example/';
    const providerEndpoint = 'https://provider-pdc.example/';
    const attackerEndpoint = 'https://attacker.example/';
    const representationUrl = 'http://participant-api.internal:8080/data';
    const dataResourceId = '65f0c0ffee00000000000d01';
    const softwareResourceId = '65f0c0ffee00000000000d02';

    let ecosystemUrl: string;
    let providerParticipant: string;
    let consumerParticipant: string;
    let offering: string;
    let purpose: string;
    let dataResource: string;
    let softwareResource: string;

    const policies = (target: string) => [
        {
            description: 'CAN use data without any restrictions',
            permission: [
                {
                    action: 'use',
                    target,
                    constraint: [] as any[],
                    duty: [] as any[],
                },
            ],
            prohibition: [] as any[],
        },
    ];

    const ecosystemContract = () => ({
        _id: '65f0c0ffee00000000000c01',
        status: 'signed',
        rolesAndObligations: [] as any[],
        serviceChains: [] as any[],
        members: [] as any[],
        revokedMembers: [] as any[],
        serviceOfferings: [
            {
                participant: providerParticipant,
                serviceOffering: offering,
                policies: policies(offering),
            },
            {
                participant: consumerParticipant,
                serviceOffering: purpose,
                policies: policies(purpose),
            },
        ],
    });

    const mockDataspace = () => {
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mock.onGet(consumerParticipant).reply(200, {
            dataspaceEndpoint: consumerEndpoint,
        });
        mock.onGet(providerParticipant).reply(200, {
            dataspaceEndpoint: providerEndpoint,
        });
        mock.onGet(offering).reply(200, { dataResources: [dataResource] });
        mock.onGet(purpose).reply(200, {
            softwareResources: [softwareResource],
        });
        mock.onGet(dataResource).reply(200, {
            representation: {
                type: 'REST',
                method: 'none',
                url: representationUrl,
                mimeType: 'application/json',
            },
        });
        mock.onGet(representationUrl).reply(
            200,
            { secret: 'provider data' },
            { 'content-type': 'application/json', 'content-length': '26' }
        );
        mock.onPost(`${consumerEndpoint}consumer/import`).reply(200, {});
        mock.onPut(/\/dataexchanges\//).reply(200, {});
    };

    const nextId = () => {
        counter += 1;
        return `65f0c0ffee0000000000f${String(counter).padStart(3, '0')}`;
    };

    const exchangeBody = (overrides = {}) => ({
        consumerEndpoint,
        consumerDataExchange: nextId(),
        contract: ecosystemUrl,
        purposeId: purpose,
        resources: [{ serviceOffering: offering, resource: dataResource }],
        purposes: [{ serviceOffering: purpose, resource: softwareResource }],
        status: 'PENDING',
        ...overrides,
    });

    const storedKey = async (id: string) =>
        (
            await DataExchange.findById(id)
                .select('+exchangeKey +exchangeHandshake')
                .lean()
        )?.exchangeKey;

    const dataCalls = () => [
        ...mock.history.get.filter((r) => r.url === representationUrl),
        ...mock.history.post,
    ];

    before(async () => {
        mongoServer = await MongoMemoryServer.create();
        await mongoose.connect(mongoServer.getUri());
        setupEnvironment('test');
        serverInstance = await startServer(config.port);

        const contractOrigin = new URL(await getContractUri()).origin;
        const catalogOrigin = new URL(await getCatalogUri()).origin;
        ecosystemUrl = `${contractOrigin}/contracts/65f0c0ffee00000000000c01`;
        providerParticipant = `${catalogOrigin}/v1/catalog/participants/65f0c0ffee00000000000a01`;
        consumerParticipant = `${catalogOrigin}/v1/catalog/participants/65f0c0ffee00000000000a02`;
        offering = `${catalogOrigin}/v1/catalog/serviceofferings/65f0c0ffee00000000000b01`;
        purpose = `${catalogOrigin}/v1/catalog/serviceofferings/65f0c0ffee00000000000b02`;
        dataResource = `${catalogOrigin}/v1/catalog/dataresources/${dataResourceId}`;
        softwareResource = `${catalogOrigin}/v1/catalog/softwareresources/${softwareResourceId}`;
    });

    after(async () => {
        delete process.env.ENABLE_EXCHANGE_GUARD;
        serverInstance.server.close();
        await mongoose.connection.close();
        await mongoServer.stop();
    });

    beforeEach(async () => {
        delete process.env.ENABLE_EXCHANGE_GUARD;
        delete process.env.PDC_LOCAL_CATALOG_CHECK;
        delete process.env.SSRF_ALLOWED_HOSTS;
        mock = new MockAdapter(axios);
        sinon
            .stub(dns.promises, 'lookup')
            .resolves([{ address: '93.184.216.34', family: 4 }] as any);
        await DataExchange.deleteMany({});
        await Catalog.deleteMany({});
        await Catalog.create([
            {
                resourceId: dataResourceId,
                type: 'dataresources',
                endpoint: dataResource,
                enabled: true,
            },
            {
                resourceId: softwareResourceId,
                type: 'softwareresources',
                endpoint: softwareResource,
                enabled: true,
            },
        ]);
        mockDataspace();
    });

    afterEach(() => {
        mock.restore();
        sinon.restore();
    });

    describe('key issued by the connector that receives the exchange', () => {
        it('delivers a generated key to the catalog endpoint of the contract party, never in the response', async () => {
            const handshake = generateExchangeSecret();
            const body = exchangeBody({ exchangeHandshake: handshake });

            const response = await request(serverInstance.app)
                .post('/dataexchanges')
                .send(body);

            expect(response.status).to.equal(200);
            expect(JSON.stringify(response.body)).to.not.include('exchangeKey');
            expect(JSON.stringify(response.body)).to.not.include(handshake);

            const key = await storedKey(response.body.content._id);
            expect(key).to.be.a('string').with.length.greaterThan(31);

            expect(mock.history.put.length).to.equal(1);
            const callback = mock.history.put[0];
            expect(callback.url).to.equal(
                `${consumerEndpoint}dataexchanges/${body.consumerDataExchange}`
            );
            expect(callback.headers[EXCHANGE_HANDSHAKE_HEADER]).to.equal(
                handshake
            );
            expect(JSON.parse(callback.data).exchangeKey).to.equal(key);
        });

        it('ignores a key supplied in the creation request', async () => {
            const supplied = generateExchangeSecret();

            const withoutHandshake = await request(serverInstance.app)
                .post('/dataexchanges')
                .send(exchangeBody({ exchangeKey: supplied }));
            const withHandshake = await request(serverInstance.app)
                .post('/dataexchanges')
                .send(
                    exchangeBody({
                        exchangeKey: supplied,
                        exchangeHandshake: generateExchangeSecret(),
                    })
                );

            expect(await storedKey(withoutHandshake.body.content._id)).to.equal(
                undefined
            );
            expect(await storedKey(withHandshake.body.content._id))
                .to.be.a('string')
                .and.not.equal(supplied);
        });

        it('does not issue a key to an endpoint that is not a party of the contract', async () => {
            const response = await request(serverInstance.app)
                .post('/dataexchanges')
                .send(
                    exchangeBody({
                        consumerEndpoint: attackerEndpoint,
                        exchangeHandshake: generateExchangeSecret(),
                    })
                );

            expect(response.status).to.equal(200);
            expect(await storedKey(response.body.content._id)).to.equal(
                undefined
            );
            expect(mock.history.put.length).to.equal(1);
            expect(mock.history.put[0].data).to.not.include('exchangeKey');
        });

        it('refuses the creation from a non party endpoint when the guard is enforced', async () => {
            process.env.ENABLE_EXCHANGE_GUARD = 'true';

            const response = await request(serverInstance.app)
                .post('/dataexchanges')
                .send(
                    exchangeBody({
                        consumerEndpoint: attackerEndpoint,
                        exchangeHandshake: generateExchangeSecret(),
                    })
                );

            expect(response.status).to.equal(403);
            expect(mock.history.put.length).to.equal(0);
            expect(await DataExchange.countDocuments()).to.equal(0);
        });

        it('creates an exchange without key for a connector that sends no handshake', async () => {
            const response = await request(serverInstance.app)
                .post('/dataexchanges')
                .send(exchangeBody());

            expect(response.status).to.equal(200);
            expect(await storedKey(response.body.content._id)).to.equal(
                undefined
            );
            expect(mock.history.put[0].data).to.not.include('exchangeKey');
        });
    });

    describe('key received by the connector that created the exchange', () => {
        it('sends a one-time handshake token with the exchange it creates', async () => {
            mock.onGet(providerEndpoint).reply(200, {
                content: { 'ptx:version': '1.12.0' },
            });
            mock.onPost(`${providerEndpoint}dataexchanges`).reply(200, {
                content: { _id: nextId() },
            });
            const exchange = await DataExchange.create({
                providerEndpoint,
                contract: ecosystemUrl,
                status: 'PENDING',
            });

            await exchange.createDataExchangeToOtherParticipant('provider');

            const sent = JSON.parse(mock.history.post[0].data);
            const stored = await DataExchange.findById(exchange._id)
                .select('+exchangeHandshake')
                .lean();
            expect(sent.exchangeHandshake)
                .to.be.a('string')
                .with.length.greaterThan(31);
            expect(stored.exchangeHandshake).to.equal(sent.exchangeHandshake);
            expect(sent).to.not.have.property('exchangeKey');
        });

        it('stores the key delivered with its handshake token, only once', async () => {
            const handshake = generateExchangeSecret();
            const key = generateExchangeSecret();
            const exchange = await DataExchange.create({
                providerEndpoint,
                contract: ecosystemUrl,
                status: 'PENDING',
                exchangeHandshake: handshake,
            });

            const first = await request(serverInstance.app)
                .put(`/dataexchanges/${exchange._id}`)
                .set(EXCHANGE_HANDSHAKE_HEADER, handshake)
                .send({ providerDataExchange: nextId(), exchangeKey: key });
            const second = await request(serverInstance.app)
                .put(`/dataexchanges/${exchange._id}`)
                .set(EXCHANGE_HANDSHAKE_HEADER, handshake)
                .send({ exchangeKey: generateExchangeSecret() });

            expect(first.status).to.equal(200);
            expect(JSON.stringify(first.body)).to.not.include('exchangeKey');
            expect(second.status).to.equal(403);
            expect(await storedKey(exchange._id.toString())).to.equal(key);
        });

        it('refuses a key delivered without the handshake token', async () => {
            const exchange = await DataExchange.create({
                providerEndpoint,
                contract: ecosystemUrl,
                status: 'PENDING',
                exchangeHandshake: generateExchangeSecret(),
            });

            const missing = await request(serverInstance.app)
                .put(`/dataexchanges/${exchange._id}`)
                .send({ exchangeKey: generateExchangeSecret() });
            const wrong = await request(serverInstance.app)
                .put(`/dataexchanges/${exchange._id}`)
                .set(EXCHANGE_HANDSHAKE_HEADER, generateExchangeSecret())
                .send({
                    providerDataExchange: nextId(),
                    exchangeKey: generateExchangeSecret(),
                });

            expect(missing.status).to.equal(403);
            expect(wrong.status).to.equal(403);
            expect(await storedKey(exchange._id.toString())).to.equal(
                undefined
            );
            expect(
                (await DataExchange.findById(exchange._id).lean())
                    .providerDataExchange
            ).to.equal(undefined);
        });

        it('never lets the control plane update set or reveal the key', async () => {
            const key = generateExchangeSecret();
            const forged = generateExchangeSecret();
            const exchange = await DataExchange.create({
                providerEndpoint,
                contract: ecosystemUrl,
                status: 'PENDING',
                exchangeKey: key,
            });

            await Configuration.updateOne({}, { controlPlaneEnabled: true });

            const direct = await request(serverInstance.app)
                .put(`/controlplane/exchanges/${exchange._id}`)
                .send({ exchangeKey: forged });
            const operator = await request(serverInstance.app)
                .put(`/controlplane/exchanges/${exchange._id}`)
                .send({ $set: { exchangeKey: forged } });

            await Configuration.updateOne({}, { controlPlaneEnabled: false });

            expect(direct.status).to.equal(200);
            expect(operator.status).to.equal(200);
            expect(JSON.stringify(direct.body)).to.not.include(key);
            expect(JSON.stringify(operator.body)).to.not.include(key);
            expect(await storedKey(exchange._id.toString())).to.equal(key);
        });

        it('never returns the key when exchanges are read', async () => {
            const key = generateExchangeSecret();
            const exchange = await DataExchange.create({
                providerEndpoint,
                contract: ecosystemUrl,
                status: 'PENDING',
                exchangeKey: key,
                exchangeHandshake: generateExchangeSecret(),
            });

            const list = await request(serverInstance.app).get(
                '/dataexchanges'
            );
            const one = await request(serverInstance.app).get(
                `/dataexchanges/${exchange._id}`
            );

            for (const response of [list, one]) {
                expect(response.status).to.equal(200);
                expect(JSON.stringify(response.body)).to.not.include(key);
                expect(JSON.stringify(response.body)).to.not.include(
                    'exchangeHandshake'
                );
            }
        });
    });

    describe('guard on the transfer routes', () => {
        const createExchange = async (overrides = {}) =>
            DataExchange.create(exchangeBody(overrides));

        const exportExchange = (exchange: any, key?: string) => {
            const call = request(serverInstance.app).post('/provider/export');
            if (key) call.set(EXCHANGE_KEY_HEADER, key);
            return call.send({
                consumerDataExchange: exchange.consumerDataExchange,
            });
        };

        it('lets requests through when the guard is off, whatever the value is not true or report', async () => {
            for (const value of [undefined, 'false', '0', '']) {
                if (value === undefined) {
                    delete process.env.ENABLE_EXCHANGE_GUARD;
                } else {
                    process.env.ENABLE_EXCHANGE_GUARD = value;
                }
                const response = await exportExchange(await createExchange());
                expect(response.status, String(value)).to.equal(200);
            }
        });

        it('refuses an export without the key of the exchange', async () => {
            process.env.ENABLE_EXCHANGE_GUARD = 'true';
            const key = generateExchangeSecret();
            const exchange = await createExchange({ exchangeKey: key });

            const missing = await exportExchange(exchange);
            const wrong = await exportExchange(
                exchange,
                generateExchangeSecret()
            );

            expect(missing.status).to.equal(401);
            expect(wrong.status).to.equal(403);
            expect(dataCalls().length).to.equal(0);
        });

        it('refuses an export on an exchange that has no key or does not exist', async () => {
            process.env.ENABLE_EXCHANGE_GUARD = 'true';
            const exchange = await createExchange();

            const keyless = await exportExchange(
                exchange,
                generateExchangeSecret()
            );
            const unknown = await exportExchange(
                { consumerDataExchange: nextId() },
                generateExchangeSecret()
            );

            expect(keyless.status).to.equal(403);
            expect(unknown.status).to.equal(404);
            expect(dataCalls().length).to.equal(0);
        });

        it('exports with the key and presents it to the consumer connector', async () => {
            process.env.ENABLE_EXCHANGE_GUARD = 'true';
            const key = generateExchangeSecret();
            const exchange = await createExchange({ exchangeKey: key });

            const response = await exportExchange(exchange, key);

            expect(response.status).to.equal(200);
            expect(response.body.content.success).to.equal(true);
            expect(mock.history.post.length).to.equal(1);
            expect(mock.history.post[0].url).to.equal(
                `${consumerEndpoint}consumer/import`
            );
            expect(mock.history.post[0].headers[EXCHANGE_KEY_HEADER]).to.equal(
                key
            );
        });

        it('only logs in report mode', async () => {
            process.env.ENABLE_EXCHANGE_GUARD = 'report';
            const exchange = await createExchange({
                exchangeKey: generateExchangeSecret(),
            });

            const response = await exportExchange(exchange);

            expect(response.status).to.equal(200);
            expect(mock.history.post.length).to.equal(1);
        });

        it('guards the imports with the same key', async () => {
            process.env.ENABLE_EXCHANGE_GUARD = 'true';
            const key = generateExchangeSecret();
            const providerDataExchange = nextId();
            await DataExchange.create({
                providerEndpoint,
                providerDataExchange,
                contract: ecosystemUrl,
                purposes: [],
                status: 'PENDING',
                exchangeKey: key,
            });
            const exchange = await createExchange({ exchangeKey: key });

            const consumerMissing = await request(serverInstance.app)
                .post('/consumer/import')
                .send({ providerDataExchange, data: { a: 1 } });
            const consumerHeaderOnly = await request(serverInstance.app)
                .post('/consumer/import')
                .set('x-provider-data-exchange', providerDataExchange)
                .set(EXCHANGE_KEY_HEADER, generateExchangeSecret())
                .send({ data: { a: 1 } });
            const consumerValid = await request(serverInstance.app)
                .post('/consumer/import')
                .set(EXCHANGE_KEY_HEADER, key)
                .send({ providerDataExchange, data: { a: 1 } });
            const providerMissing = await request(serverInstance.app)
                .post('/provider/import')
                .send({
                    consumerDataExchange: exchange.consumerDataExchange,
                    data: { a: 1 },
                });
            const providerValid = await request(serverInstance.app)
                .post('/provider/import')
                .set(EXCHANGE_KEY_HEADER, key)
                .send({
                    consumerDataExchange: exchange.consumerDataExchange,
                    data: { a: 1 },
                });

            expect(consumerMissing.status).to.equal(401);
            expect(consumerHeaderOnly.status).to.equal(403);
            expect(consumerValid.status).to.not.be.oneOf([401, 403, 404]);
            expect(providerMissing.status).to.equal(401);
            expect(providerValid.status).to.not.be.oneOf([401, 403, 404]);
        });

        it('stops a third party that creates the exchange itself in the name of the consumer', async () => {
            process.env.ENABLE_EXCHANGE_GUARD = 'true';
            const attackerHandshake = generateExchangeSecret();
            const body = exchangeBody({ exchangeHandshake: attackerHandshake });

            const created = await request(serverInstance.app)
                .post('/dataexchanges')
                .send(body);
            const key = await storedKey(created.body.content._id);

            expect(created.status).to.equal(200);
            expect(JSON.stringify(created.body)).to.not.include(key);
            expect(mock.history.put.length).to.equal(1);
            expect(
                mock.history.put[0].url.startsWith(consumerEndpoint)
            ).to.equal(true);

            const withoutKey = await exportExchange(body);
            const withHandshake = await exportExchange(body, attackerHandshake);

            expect(withoutKey.status).to.equal(401);
            expect(withHandshake.status).to.equal(403);
            expect(dataCalls().length).to.equal(0);

            const legitimate = await exportExchange(body, key);
            expect(legitimate.status).to.equal(200);
            expect(mock.history.post.length).to.equal(1);
        });
    });
});
