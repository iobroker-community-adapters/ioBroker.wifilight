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

function createHarness() {
    const sockets = [];
    const setCalls = [];
    const setStateCalls = [];
    const objects = {};
    const list = [];
    let updateCalls = 0;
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
                    type: 'LD382A',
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
                update: (listArg, cb) => {
                    updateCalls++;
                    if (typeof listArg === 'function') {
                        listArg();
                    } else if (typeof cb === 'function') {
                        cb();
                    }
                },
                removeWithoutNameSpace: () => {},
                invalidate: id => {
                    const key = id.slice(fakeAdapter.namespace.length + 1);
                    if (objects[key]) {
                        objects[key].val = undefined;
                    }
                },
                objects,
                list,
                get: id => objects[id],
                has: id => Object.prototype.hasOwnProperty.call(objects, id),
                setState: (id, val, ack) => {
                    if (objects[id]) {
                        objects[id].val = val;
                    }
                    setStateCalls.push({ id, val, ack });
                },
                getObjectEx: id => objects[id],
            },
            CDevice: SpyCDevice,
        },
    });

    startAdapter();

    return {
        sockets,
        setCalls,
        setStateCalls,
        objects,
        getUpdateCalls: () => updateCalls,
        stateChange(id, state) {
            adapterOptions.stateChange(id, state);
        },
        async boot() {
            adapterOptions.ready();
            await new Promise(resolve => setImmediate(resolve));
            setCalls.length = 0;
            setStateCalls.length = 0;
            updateCalls = 0;
        },
        unload() {
            return new Promise(resolve => adapterOptions.unload(resolve));
        },
    };
}

describe('stateChange trans and runJsonProgram crashes', () => {
    let origSetTimeout;
    let origClearTimeout;
    let timers;
    let nextTimerId;

    beforeEach(() => {
        origSetTimeout = global.setTimeout;
        origClearTimeout = global.clearTimeout;
        timers = new Map();
        nextTimerId = 1;

        global.setTimeout = (fn, delay, ...args) => {
            const id = nextTimerId++;
            timers.set(id, { fn, delay, args });
            return id;
        };
        global.clearTimeout = id => {
            timers.delete(id);
        };
    });

    afterEach(() => {
        global.setTimeout = origSetTimeout;
        global.clearTimeout = origClearTimeout;
    });

    it('updates existing trans state via dev.set, setState and dev.update without throwing', async () => {
        const h = createHarness();
        await h.boot();
        h.sockets[0].emit('connect');
        h.objects['192_168_1_50.trans'] = { val: 30 };

        expect(() => h.stateChange('wifilight.0.192_168_1_50.trans', { val: 45, ack: false })).to.not.throw();
        expect(h.setCalls).to.deep.include({ id: 'trans', val: 45 });
        expect(h.setStateCalls).to.deep.include({ id: '192_168_1_50.trans', val: 45, ack: true });
        expect(h.getUpdateCalls()).to.be.greaterThan(0);

        await h.unload();
    });

    it('cancels a pending program start on a newer command or unload', async () => {
        const h = createHarness();
        await h.boot();
        h.sockets[0].emit('connect');
        timers.clear();

        const start = () => h.stateChange('wifilight.0.192_168_1_50.command', { val: 'p:[{r:10,x:5}]', ack: false });
        start();
        const pending = Array.from(timers.entries()).find(([, t]) => t.delay === 10);
        expect(pending).to.not.equal(undefined);
        h.stateChange('wifilight.0.192_168_1_50.trans', { val: 45, ack: false });
        expect(timers.has(pending[0])).to.equal(false);

        start();
        await h.unload();
        expect(timers.size).to.equal(0);
    });

    it('reschedules runJsonProgram via self.doItTimeout when queue is non-empty and clears on unload', async () => {
        const h = createHarness();
        await h.boot();
        h.sockets[0].emit('connect');
        timers.clear();

        h.stateChange('wifilight.0.192_168_1_50.command', {
            val: 'p:[{r:10,g:20,b:30,x:5},{r:40,g:50,b:60,x:5}]',
            ack: false,
        });

        // First timer (10ms) starts runJsonProgram
        const startEntry = Array.from(timers.entries()).find(([, t]) => t.delay === 10);
        expect(startEntry).to.not.equal(undefined);
        timers.delete(startEntry[0]);
        startEntry[1].fn(...startEntry[1].args);

        // Next step timer (10 + 5*10 = 60ms) runs doIt while queue still has fade items
        const prgEntry = Array.from(timers.entries()).find(([, t]) => t.delay === 60);
        expect(prgEntry).to.not.equal(undefined);
        timers.delete(prgEntry[0]);

        const timersBefore = timers.size;
        expect(() => prgEntry[1].fn(...prgEntry[1].args)).to.not.throw();
        expect(timers.size).to.equal(timersBefore + 1);

        // unload() cancels self.doItTimeout and all other timers
        await h.unload();
        expect(timers.size).to.equal(0);
    });

    it('cancels pending doItTimeout when stopRunningProgram is triggered by another stateChange', async () => {
        const h = createHarness();
        await h.boot();
        h.sockets[0].emit('connect');
        timers.clear();

        h.stateChange('wifilight.0.192_168_1_50.command', {
            val: 'p:[{r:10,g:20,b:30,x:5},{r:40,g:50,b:60,x:5}]',
            ack: false,
        });

        const startEntry = Array.from(timers.entries()).find(([, t]) => t.delay === 10);
        expect(startEntry).to.not.equal(undefined);
        timers.delete(startEntry[0]);
        startEntry[1].fn(...startEntry[1].args);

        const prgEntry = Array.from(timers.entries()).find(([, t]) => t.delay === 60);
        expect(prgEntry).to.not.equal(undefined);
        timers.delete(prgEntry[0]);

        // Schedule self.doItTimeout (queue non-empty -> delay = queue.length * 2)
        const idsBefore = new Set(timers.keys());
        prgEntry[1].fn(...prgEntry[1].args);
        const doItEntry = Array.from(timers.entries()).find(([id]) => !idsBefore.has(id));
        expect(doItEntry).to.not.equal(undefined);

        // Another stateChange triggers stopRunningProgram() and must clear doItTimeout
        h.stateChange('wifilight.0.192_168_1_50.on', { val: false, ack: false });
        expect(timers.has(doItEntry[0])).to.equal(false);

        await h.unload();
    });
});
