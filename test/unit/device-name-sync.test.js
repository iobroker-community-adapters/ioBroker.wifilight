const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const proxyquire = require('proxyquire');

class FakeSocket extends EventEmitter {
    connect() {
        return this;
    }

    destroy() {}
}

function runCreateDeviceWithExisting(existingObjects, configName, extendError = null) {
    const extendCalls = [];
    const debugLogs = [];
    let adapterOptions = null;

    const fakeAdapter = {
        namespace: 'wifilight.0',
        setTimeout,
        clearTimeout,
        common: { loglevel: 'info' },
        ioPack: { common: { version: '2.0.3' } },
        config: {
            devices: [
                {
                    type: 'LD382A',
                    ip: '192.168.1.50',
                    port: 5577,
                    name: configName,
                    pollIntervall: 0,
                },
            ],
        },
        log: { warn: () => {}, debug: msg => debugLogs.push(msg), error: () => {} },
        getForeignState: (_id, cb) => cb(null, { val: '2.0.3' }),
        getDevicesAsync: async () => [],
        subscribeStates: () => {},
        extendObject: (id, obj, cb) => {
            extendCalls.push({ id, obj });
            cb && cb(extendError);
        },
    };

    const { CDevice } = require('../../lib/dontBeSoSoef');

    const startAdapter = proxyquire('../../main', {
        'node:net': { '@noCallThru': true, Socket: FakeSocket },
        '@iobroker/adapter-core': {
            '@noCallThru': true,
            Adapter(opts) {
                adapterOptions = opts;
                return fakeAdapter;
            },
        },
        './lib/dontBeSoSoef': {
            devices: {
                init: (_adapter, cb) => cb && cb(),
                update: cb => cb && cb(),
                removeWithoutNameSpace: () => {},
                invalidate: () => {},
                objects: existingObjects,
                list: [],
                get: id => existingObjects[id],
                has: id => Object.prototype.hasOwnProperty.call(existingObjects, id),
                setState: () => {},
                getObjectEx: id => existingObjects[id],
            },
            CDevice,
        },
    });

    startAdapter();

    return {
        extendCalls,
        debugLogs,
        async boot() {
            adapterOptions.ready();
            await new Promise(resolve => setImmediate(resolve));
        },
        unload() {
            return new Promise(resolve => adapterOptions.unload(resolve));
        },
    };
}

describe('device name synchronization from config (#459)', () => {
    it('updates existing device common.name and native.configName when config name changes', async () => {
        const objects = {
            '192_168_1_50': {
                common: { name: 'Old Light Name' },
                native: { type: 'LD382A', intervall: 30, configName: 'Old Light Name' },
            },
        };
        const h = runCreateDeviceWithExisting(objects, 'Living Room Light');
        await h.boot();

        expect(h.extendCalls).to.deep.equal([
            {
                id: '192_168_1_50',
                obj: {
                    common: { name: 'Living Room Light' },
                    native: { configName: 'Living Room Light' },
                },
            },
        ]);
        expect(objects['192_168_1_50'].common.name).to.equal('Living Room Light');
        expect(objects['192_168_1_50'].native.configName).to.equal('Living Room Light');

        await h.unload();
    });

    it('preserves manual object common.name when config name has not changed', async () => {
        const objects = {
            '192_168_1_50': {
                common: { name: 'Manually Renamed In Objects' },
                native: { type: 'LD382A', intervall: 30, configName: 'Living Room Light' },
            },
        };
        const h = runCreateDeviceWithExisting(objects, 'Living Room Light');
        await h.boot();

        expect(h.extendCalls).to.have.lengthOf(0);
        expect(objects['192_168_1_50'].common.name).to.equal('Manually Renamed In Objects');

        await h.unload();
    });

    it('logs debug message when adapter.extendObject returns an error', async () => {
        const objects = {
            '192_168_1_50': {
                common: { name: 'Old Light Name' },
                native: { type: 'LD382A', intervall: 30, configName: 'Old Light Name' },
            },
        };
        const h = runCreateDeviceWithExisting(objects, 'Kitchen Light', new Error('db write failed'));
        await h.boot();

        expect(h.extendCalls).to.have.lengthOf(1);
        expect(h.debugLogs.some(msg => msg.includes('192_168_1_50') && msg.includes('db write failed'))).to.equal(true);

        await h.unload();
    });
});
