const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const proxyquire = require('proxyquire');

class FakeSocket extends EventEmitter {
    connect(_port, _host, cb) {
        if (cb) {
            this.once('connect', cb);
        }
        return this;
    }

    write(_data, cb) {
        if (cb) {
            cb();
        }
        return true;
    }

    destroy() {}
}

function createHarness(deviceType, deviceOverrides) {
    const sockets = [];
    const setCalls = [];
    const createdObjects = {};
    const objects = {};
    const list = [];
    let adapterOptions = null;

    class TrackedSocket extends FakeSocket {
        constructor() {
            super();
            sockets.push(this);
        }
    }

    const fakeAdapter = {
        namespace: 'wifilight.0',
        setTimeout,
        clearTimeout,
        common: { loglevel: 'info' },
        ioPack: { common: { version: '2.0.3' } },
        config: {
            devices: [
                {
                    type: deviceType,
                    ip: '192.168.1.50',
                    port: deviceType === 'MiLight' ? 8899 : 5577,
                    name: 'TestLight',
                    pollIntervall: 0,
                },
            ],
        },
        log: { warn: () => {}, debug: () => {}, error: () => {} },
        getForeignState: (_id, cb) => cb(null, { val: '2.0.3' }),
        getDevicesAsync: async () => [],
        subscribeStates: () => {},
    };

    const { CDevice } = require('../../lib/dontBeSoSoef');
    const devicesLib = require('../../lib/devices');
    const stubbedDevicesLib = deviceOverrides
        ? {
              ...devicesLib,
              [deviceType]: { ...devicesLib[deviceType], ...deviceOverrides },
          }
        : devicesLib;

    class SpyCDevice extends CDevice {
        constructor(name, devs) {
            super(name, devs);
            const origSet = this.set.bind(this);
            this.set = (id, val) => {
                setCalls.push({ id, val });
                return origSet(id, val);
            };
        }
    }

    const devicesMock = {
        init: (_adapter, cb) => cb && cb(),
        update: cb => {
            for (const obj of list.splice(0)) {
                createdObjects[obj._id] = obj;
                objects[obj._id] = { val: obj.val, common: obj.common, native: obj.native };
            }
            cb && cb();
        },
        removeWithoutNameSpace: () => {},
        invalidate: () => {},
        objects,
        list,
        get: id => objects[id],
        has: id => Object.prototype.hasOwnProperty.call(objects, id),
        setState: (id, val) => {
            if (objects[id]) {
                objects[id].val = val;
            }
        },
        getObjectEx: id => objects[id],
    };

    const startAdapter = proxyquire('../../main', {
        'node:net': { '@noCallThru': true, Socket: TrackedSocket },
        '@iobroker/adapter-core': {
            '@noCallThru': true,
            Adapter(opts) {
                adapterOptions = opts;
                return fakeAdapter;
            },
        },
        './lib/devices': stubbedDevicesLib,
        './lib/dontBeSoSoef': {
            devices: devicesMock,
            CDevice: SpyCDevice,
        },
    });

    startAdapter();

    return {
        sockets,
        setCalls,
        createdObjects,
        async boot() {
            adapterOptions.ready();
            await new Promise(resolve => setImmediate(resolve));
        },
        unload() {
            return new Promise(resolve => adapterOptions.unload(resolve));
        },
    };
}

describe('indicator.maintenance.unreach state (#616)', () => {
    it('creates unreachable alongside reachable for LD382A and keeps it logically inverted', async () => {
        const h = createHarness('LD382A');
        await h.boot();

        const reachableObj = h.createdObjects['192_168_1_50.reachable'];
        const unreachObj = h.createdObjects['192_168_1_50.unreachable'];

        expect(reachableObj).to.be.an('object');
        expect(reachableObj.common).to.deep.include({
            write: false,
            type: 'boolean',
            role: 'indicator.reachable',
        });

        expect(unreachObj).to.be.an('object');
        expect(unreachObj.common).to.deep.include({
            read: true,
            write: false,
            type: 'boolean',
            role: 'indicator.maintenance.unreach',
        });

        // Boot initializes offline (reachable=false, unreachable=true)
        expect(h.setCalls.filter(c => c.id === 'reachable').pop()).to.deep.equal({ id: 'reachable', val: false });
        expect(h.setCalls.filter(c => c.id === 'unreachable').pop()).to.deep.equal({
            id: 'unreachable',
            val: true,
        });

        // Connect sets online (reachable=true, unreachable=false)
        h.sockets[0].emit('connect');
        expect(h.setCalls.filter(c => c.id === 'reachable').pop()).to.deep.equal({ id: 'reachable', val: true });
        expect(h.setCalls.filter(c => c.id === 'unreachable').pop()).to.deep.equal({
            id: 'unreachable',
            val: false,
        });

        // Close sets offline (reachable=false, unreachable=true)
        h.sockets[0].emit('close', false);
        expect(h.setCalls.filter(c => c.id === 'reachable').pop()).to.deep.equal({ id: 'reachable', val: false });
        expect(h.setCalls.filter(c => c.id === 'unreachable').pop()).to.deep.equal({
            id: 'unreachable',
            val: true,
        });

        await h.unload();
    });

    it('sets unreachable to null when setOnline(null) is called and skips MiLight (g: 2)', async () => {
        const h = createHarness('LD382A', { onlyConnectOnWrite: true });
        await h.boot();

        expect(h.setCalls.filter(c => c.id === 'reachable').pop()).to.deep.equal({ id: 'reachable', val: null });
        expect(h.setCalls.filter(c => c.id === 'unreachable').pop()).to.deep.equal({
            id: 'unreachable',
            val: null,
        });

        // Verify MiLight (g: 2, UDP, onlyConnectOnWrite) does not create or update unreachable
        const mh = createHarness('MiLight');
        await mh.boot();
        expect(Object.keys(mh.createdObjects).some(id => id.endsWith('.unreachable'))).to.equal(false);
        expect(mh.setCalls.some(c => c.id === 'unreachable')).to.equal(false);

        await mh.unload();
        await h.unload();
    });
});
