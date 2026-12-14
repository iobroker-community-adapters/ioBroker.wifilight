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

function createDeviceHarness(deviceType) {
    const sockets = [];
    const setCalls = [];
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
                    port: 5577,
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

    const startAdapter = proxyquire('../../main', {
        'node:net': { '@noCallThru': true, Socket: TrackedSocket },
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
                objects,
                list,
                get: id => objects[id],
                has: id => Object.prototype.hasOwnProperty.call(objects, id),
                setState: () => {},
                getObjectEx: id => objects[id],
            },
            CDevice: SpyCDevice,
        },
    });

    startAdapter();

    return {
        sockets,
        setCalls,
        async boot() {
            adapterOptions.ready();
            await new Promise(resolve => setImmediate(resolve));
            setCalls.length = 0;
        },
        unload() {
            return new Promise(resolve => adapterOptions.unload(resolve));
        },
    };
}

describe('onData framing, LW12, CDevice.set and MiLightRGB._bri', () => {
    it('waits for remaining bytes on split LD382A TCP frames and keeps alignment after 4-byte power ACK', async () => {
        const h = createDeviceHarness('LD382A');
        await h.boot();
        const socket = h.sockets[0];
        socket.emit('connect');

        const fullFrame = Buffer.from([129, 4, 35, 97, 33, 9, 11, 22, 33, 255, 3, 0, 0, 119]);
        // First 6 bytes (>= responseLen2 = 4, < responseLen = 14) must wait without negative pos
        socket.emit('data', fullFrame.subarray(0, 6));
        expect(h.setCalls.filter(c => c.id === 'r')).to.have.lengthOf(0);

        // Remaining 8 bytes complete the 14-byte status response cleanly
        socket.emit('data', fullFrame.subarray(6));
        expect(h.setCalls.filter(c => c.id === 'r').pop()).to.deep.equal({ id: 'r', val: 11 });

        // 4-byte power ACK is consumed cleanly so a subsequent 14-byte status frame decodes aligned
        socket.emit('data', Buffer.from([0x00, 0x71, 0x23, 0x94]));
        socket.emit('data', Buffer.from([129, 4, 35, 97, 33, 9, 99, 22, 33, 255, 3, 0, 0, 119]));
        expect(h.setCalls.filter(c => c.id === 'r').pop()).to.deep.equal({ id: 'r', val: 99 });

        await h.unload();
    });

    it('decodes LW12 progSpeed and skips undefined white state', async () => {
        const h = createDeviceHarness('LW12');
        await h.boot();
        const socket = h.sockets[0];
        socket.emit('connect');

        const lw12Frame = Buffer.from([0x66, 0x01, 0x23, 38, 33, 15, 10, 20, 30, 0x01, 0x99]);
        socket.emit('data', lw12Frame);

        expect(h.setCalls.find(c => c.id === 'progSpeed')).to.deep.equal({ id: 'progSpeed', val: 15 });
        expect(h.setCalls.some(c => c.id === 'w')).to.equal(false);

        await h.unload();
    });

    it('handles undefined value in CDevice.set without throwing TypeError', () => {
        const { CDevice, devices } = require('../../lib/dontBeSoSoef');
        devices.setAdapter({ setState: () => {} });
        devices.setRaw('testdev.someState', { val: 'initial' });
        const dev = new CDevice('testdev', devices);
        expect(() => dev.set('someState', undefined)).to.not.throw();
        devices.remove('testdev.someState');
    });

    it('returns flat command array with separator from MiLightRGB._bri', () => {
        const { MiLightRGB, VARS } = require('../../lib/devices');
        const cmd = MiLightRGB._bri(50);
        expect(cmd).to.be.an('array');
        expect(cmd.slice(0, 3)).to.deep.equal(MiLightRGB.on);
        expect(cmd[3]).to.equal(VARS.separator);
        expect(cmd.slice(4, 7)).to.deep.equal(MiLightRGB.briUp);
        expect(cmd.every(n => typeof n === 'number')).to.equal(true);
    });

    it('recovers from unrecognized ff ff / garbage bytes without RangeError (#483)', async () => {
        const h = createDeviceHarness('LD382A');
        await h.boot();
        const socket = h.sockets[0];
        socket.emit('connect');

        socket.emit('data', Buffer.from([0x81, 0x04, 0x23, 0x61, 0x21, 0x1d, 0, 0, 0, 0, 0, 0, 0, 0]));
        expect(h.setCalls.filter(c => c.id === 'on').pop()).to.deep.equal({ id: 'on', val: true });

        expect(() => {
            socket.emit('data', Buffer.from([0xff, 0xff]));
            socket.emit('data', Buffer.from([0xff, 0xff, 0x03, 0x00, 0x00, 0x46]));
        }).to.not.throw();

        socket.emit('data', Buffer.from([0x81, 0x04, 0x24, 0x61, 0x21, 0x1d, 77, 0, 0, 0, 0, 0, 0, 0]));
        expect(h.setCalls.filter(c => c.id === 'r').pop()).to.deep.equal({ id: 'r', val: 77 });
        expect(h.setCalls.filter(c => c.id === 'on').pop()).to.deep.equal({ id: 'on', val: false });

        await h.unload();
    });

    it('consumes 31-byte MagicHome v2 b0 b1 b2 b3 frames (single and split) before decoding 14-byte LD686 status (#475)', async () => {
        const h = createDeviceHarness('LD686');
        await h.boot();
        const socket = h.sockets[0];
        socket.emit('connect');

        const v2Frame = Buffer.from([
            0xb0, 0xb1, 0xb2, 0xb3, 0x00, 0x02, 0x02, 0x3f, 0x00, 0x14, 0xea, 0x81, 0x04, 0x00, 0x35, 0x0a, 0x23, 0x61,
            0x01, 0x50, 0xf0, 0xb4, 0x64, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0c,
        ]);
        const statusFrame = Buffer.from([
            0x81, 0x35, 0x23, 0x61, 0x10, 0x50, 0xff, 0x00, 0x00, 0x00, 0x0a, 0x00, 0xf0, 0x93,
        ]);

        // Single-chunk v2 frame must not trigger bogus state updates from embedded 0x81
        socket.emit('data', v2Frame);
        expect(h.setCalls.filter(c => c.id !== 'reachable' && c.id !== 'unreachable')).to.have.lengthOf(0);

        // Split v2 frame followed immediately by status frame
        socket.emit('data', v2Frame.subarray(0, 6));
        expect(h.setCalls.filter(c => c.id !== 'reachable' && c.id !== 'unreachable')).to.have.lengthOf(0);
        socket.emit('data', Buffer.concat([v2Frame.subarray(6), statusFrame]));

        expect(h.setCalls.filter(c => c.id === 'on').pop()).to.deep.equal({ id: 'on', val: true });
        expect(h.setCalls.filter(c => c.id === 'r').pop()).to.deep.equal({ id: 'r', val: 255 });

        await h.unload();
    });

    it('recovers from corrupt b0 b1 b2 b3 header with oversized payload length without stalling', async () => {
        const h = createDeviceHarness('LD686');
        await h.boot();
        const socket = h.sockets[0];
        socket.emit('connect');

        const corruptV2 = Buffer.from([0xb0, 0xb1, 0xb2, 0xb3, 0x00, 0x02, 0x02, 0x3f, 0xff, 0xff]);
        const validStatus = Buffer.from([
            0x81, 0x35, 0x23, 0x61, 0x10, 0x50, 123, 0x00, 0x00, 0x00, 0x0a, 0x00, 0xf0, 0x93,
        ]);

        socket.emit('data', Buffer.concat([corruptV2, validStatus]));

        expect(h.setCalls.filter(c => c.id === 'on').pop()).to.deep.equal({ id: 'on', val: true });
        expect(h.setCalls.filter(c => c.id === 'r').pop()).to.deep.equal({ id: 'r', val: 123 });

        await h.unload();
    });

    it('grows dataBuffer dynamically for >200-byte MagicHome v2 frames and decodes following status', async () => {
        const h = createDeviceHarness('LD686');
        await h.boot();
        const socket = h.sockets[0];
        socket.emit('connect');

        const payloadLen = 250;
        const v2Header = Buffer.from([
            0xb0,
            0xb1,
            0xb2,
            0xb3,
            0x00,
            0x02,
            0x02,
            0x3f,
            (payloadLen >> 8) & 0xff,
            payloadLen & 0xff,
        ]);
        const v2Payload = Buffer.alloc(payloadLen, 0x00);
        // Embed 0x81 inside payload to ensure inner bytes are not decoded as a status frame
        v2Payload[10] = 0x81;
        const v2Frame = Buffer.concat([v2Header, v2Payload, Buffer.from([0x0c])]);
        const statusFrame = Buffer.from([
            0x81, 0x35, 0x23, 0x61, 0x10, 0x50, 88, 0x00, 0x00, 0x00, 0x0a, 0x00, 0xf0, 0x93,
        ]);

        // Split across chunks exceeding initial 200-byte dataBuffer capacity (261-byte v2 frame + 14-byte status)
        socket.emit('data', v2Frame.subarray(0, 120));
        expect(h.setCalls.filter(c => c.id !== 'reachable' && c.id !== 'unreachable')).to.have.lengthOf(0);

        expect(() => {
            socket.emit('data', Buffer.concat([v2Frame.subarray(120), statusFrame]));
        }).to.not.throw();

        expect(h.setCalls.filter(c => c.id === 'on').pop()).to.deep.equal({ id: 'on', val: true });
        expect(h.setCalls.filter(c => c.id === 'r').pop()).to.deep.equal({ id: 'r', val: 88 });

        await h.unload();
    });
});
