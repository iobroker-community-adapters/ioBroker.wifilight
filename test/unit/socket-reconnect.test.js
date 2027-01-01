const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const proxyquire = require('proxyquire');

class FakeSocket extends EventEmitter {
    constructor() {
        super();
        this.destroyed = false;
    }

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

    destroy() {
        this.destroyed = true;
    }

    setKeepAlive(enable, initialDelay) {
        this.keepAlive = { enable, initialDelay };
    }
}

function createHarness({ deviceType = 'LD382A', deferUpdate = false, pollIntervall = 0 } = {}) {
    const sockets = [];
    const udpSockets = [];
    const logs = { warn: [], debug: [], error: [] };
    const setCalls = [];
    const pendingUpdateCallbacks = [];
    let adapterOptions = null;

    class TrackedSocket extends FakeSocket {
        constructor() {
            super();
            sockets.push(this);
        }
    }

    const fakeAdapter = {
        namespace: 'wifilight.0',
        common: { loglevel: 'info' },
        setTimeout,
        clearTimeout,
        ioPack: { common: { version: '2.0.3' } },
        config: {
            devices: [
                {
                    type: deviceType,
                    ip: '192.168.1.50',
                    port: deviceType === 'MiLight' ? 8899 : 5577,
                    name: 'TestLight',
                    pollIntervall,
                },
            ],
        },
        log: {
            warn: msg => logs.warn.push(msg),
            debug: msg => logs.debug.push(msg),
            error: msg => logs.error.push(msg),
        },
        getForeignState: (_id, cb) => cb(null, { val: '2.0.3' }),
        getDevicesAsync: async () => [],
        subscribeStates: () => {},
    };

    const startAdapter = proxyquire('../../main', {
        'node:dgram': {
            '@noCallThru': true,
            createSocket() {
                const socket = new EventEmitter();
                socket.send = (...args) => args.at(-1)();
                socket.close = () => (socket.closed = true);
                udpSockets.push(socket);
                return socket;
            },
        },
        'node:net': {
            '@noCallThru': true,
            Socket: TrackedSocket,
        },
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
                invalidate: () => {},
                update: cb => {
                    if (!cb) {
                        return;
                    }
                    if (deferUpdate) {
                        pendingUpdateCallbacks.push(cb);
                    } else {
                        cb();
                    }
                },
                removeWithoutNameSpace: () => {},
                get: () => undefined,
            },
            CDevice: class {
                setDevice() {}
                setChannel() {}
                getFullId() {
                    return '192_168_1_50';
                }
                createNew() {}
                get() {}
                set(id, val) {
                    setCalls.push({ id, val });
                }
                update() {}
            },
        },
    });

    startAdapter();

    return {
        sockets,
        udpSockets,
        turnOn: () => adapterOptions.stateChange('wifilight.0.192_168_1_50.on', { val: true, ack: false }),
        sendCommand: val => adapterOptions.stateChange('wifilight.0.192_168_1_50.command', { val, ack: false }),
        logs,
        setCalls,
        pendingUpdateCallbacks,
        async boot() {
            adapterOptions.ready();
            await new Promise(resolve => setImmediate(resolve));
        },
        unload() {
            return new Promise(resolve => adapterOptions.unload(resolve));
        },
    };
}

describe('WifiLight socket reconnect handling', () => {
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

    function runNextTimer() {
        const entry = timers.entries().next();
        expect(entry.done).to.equal(false);
        const [id, timer] = entry.value;
        timers.delete(id);
        timer.fn(...timer.args);
        return timer.delay;
    }

    it('reconnects on transient errors with capped backoff and ignores trailing close on destroyed socket', async () => {
        const h = createHarness();
        await h.boot();
        expect(h.sockets).to.have.lengthOf(1);

        const errorCodes = ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTDOWN', 'ENETRESET', 'ECONNREFUSED', 'ECONNREFUSED'];
        const expectedDelays = [5000, 10000, 20000, 40000, 60000, 60000];

        for (let i = 0; i < errorCodes.length; i++) {
            const socket = h.sockets[i];
            const err = Object.assign(new Error(`connect ${errorCodes[i]}`), { code: errorCodes[i] });
            socket.emit('error', err);
            socket.emit('close', true);

            expect(socket.destroyed).to.equal(true);
            expect(timers.size).to.equal(1);
            const delay = runNextTimer();
            expect(delay).to.equal(expectedDelays[i]);
            expect(h.sockets).to.have.lengthOf(i + 2);
        }

        expect(h.logs.warn).to.have.lengthOf(1);
        expect(h.logs.debug.filter(m => m.includes('reconnecting in'))).to.have.lengthOf(errorCodes.length - 1);
    });

    it('reconnects on unexpected close without prior error event', async () => {
        const h = createHarness();
        await h.boot();
        expect(h.sockets).to.have.lengthOf(1);

        h.sockets[0].emit('connect');
        h.sockets[0].emit('close', false);

        expect(timers.size).to.equal(1);
        const delay = runNextTimer();
        expect(delay).to.equal(5000);
        expect(h.sockets).to.have.lengthOf(2);
    });

    it('resets reconnect backoff after successful connect', async () => {
        const h = createHarness();
        await h.boot();

        h.sockets[0].emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
        expect(runNextTimer()).to.equal(5000);

        h.sockets[1].emit('error', Object.assign(new Error('unreachable'), { code: 'ENETUNREACH' }));
        expect(runNextTimer()).to.equal(10000);

        h.sockets[2].emit('connect');

        h.sockets[2].emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
        expect(runNextTimer()).to.equal(5000);
        expect(h.sockets).to.have.lengthOf(4);
    });

    it('cancels pending reconnect and suppresses new reconnects after close()/onUnload', async () => {
        const h = createHarness();
        await h.boot();
        const socket = h.sockets[0];

        socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
        expect(timers.size).to.equal(1);

        await h.unload();

        expect(timers.size).to.equal(0);
        expect(h.sockets).to.have.lengthOf(1);

        socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
        socket.emit('close', true);
        expect(timers.size).to.equal(0);
        expect(h.sockets).to.have.lengthOf(1);

        const hDeferred = createHarness({ deferUpdate: true });
        await hDeferred.boot();
        expect(hDeferred.pendingUpdateCallbacks).to.have.lengthOf(1);
        await hDeferred.unload();
        hDeferred.pendingUpdateCallbacks[0]();

        expect(timers.size).to.equal(0);
        expect(hDeferred.sockets).to.have.lengthOf(0);
    });

    it('closes the MiLight UDP socket and clears pending writes on unload', async () => {
        const h = createHarness({ deviceType: 'MiLight' });
        await h.boot();
        h.sockets.at(-1).emit('connect');
        h.turnOn();
        expect(h.udpSockets).to.have.lengthOf(1);
        expect(timers.size).to.be.greaterThan(0);
        await h.unload();
        expect(h.udpSockets[0].closed).to.equal(true);
        expect(timers.size).to.equal(0);
    });

    it('does not auto-reconnect onlyConnectOnWrite (MiLight) devices', async () => {
        const h = createHarness({ deviceType: 'MiLight' });
        await h.boot();
        expect(h.sockets).to.have.lengthOf(5);

        const socket = h.sockets[0];
        socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
        socket.emit('close', false);

        expect(timers.size).to.equal(0);
        expect(h.sockets).to.have.lengthOf(5);
        expect(h.logs.error).to.have.lengthOf(1);
        expect(h.logs.warn).to.have.lengthOf(0);
    });

    it('ignores data events from stale or closing sockets', async () => {
        const h = createHarness();
        await h.boot();
        const socket1 = h.sockets[0];
        const statusFrame = Buffer.from([0x81, 0x04, 0x23, 0x61, 0x21, 0x1d, 55, 0, 0, 0, 0, 0, 0, 0]);

        socket1.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
        h.setCalls.length = 0;
        socket1.emit('data', statusFrame);
        expect(h.setCalls).to.have.lengthOf(0);

        runNextTimer();
        const socket2 = h.sockets[1];
        await h.unload();

        h.setCalls.length = 0;
        socket2.emit('data', statusFrame);
        expect(h.setCalls).to.have.lengthOf(0);
    });

    it('marks device offline and reconnects when polling receives no response (half-open socket)', async () => {
        const origDateNow = Date.now;
        let now = 1_000_000;
        Date.now = () => now;
        try {
            const h = createHarness({ pollIntervall: 30 });
            await h.boot();
            const socket1 = h.sockets[0];
            socket1.emit('connect');

            expect(socket1.keepAlive).to.deep.equal({ enable: true, initialDelay: 30000 });
            expect(h.setCalls.at(-1)).to.deep.equal({ id: 'unreachable', val: false });

            // Advance 30s with no data -> still within 75s threshold
            now += 30_000;
            const firstPoll = [...timers.entries()].find(([, t]) => t.delay === 30000);
            expect(firstPoll).to.not.equal(undefined);
            timers.delete(firstPoll[0]);
            firstPoll[1].fn(...firstPoll[1].args);
            expect(socket1.destroyed).to.equal(false);

            // Advance to 90s with still no data -> triggers offline + reconnect
            now += 60_000;
            const secondPoll = [...timers.entries()].find(([, t]) => t.delay === 30000);
            expect(secondPoll).to.not.equal(undefined);
            timers.delete(secondPoll[0]);
            secondPoll[1].fn(...secondPoll[1].args);

            expect(socket1.destroyed).to.equal(true);
            expect(h.setCalls.some(c => c.id === 'reachable' && c.val === false)).to.equal(true);
            expect(h.setCalls.some(c => c.id === 'unreachable' && c.val === true)).to.equal(true);
            expect(h.logs.warn.some(m => m.includes('status response timed out'))).to.equal(true);

            const reconnectTimer = [...timers.entries()].find(([, t]) => t.delay === 5000);
            expect(reconnectTimer).to.not.equal(undefined);
            timers.delete(reconnectTimer[0]);
            reconnectTimer[1].fn(...reconnectTimer[1].args);
            expect(h.sockets).to.have.lengthOf(2);
        } finally {
            Date.now = origDateNow;
        }
    });

    it('keeps device online when status responses arrive during polling', async () => {
        const origDateNow = Date.now;
        let now = 2_000_000;
        Date.now = () => now;
        try {
            const h = createHarness({ pollIntervall: 30 });
            await h.boot();
            const socket1 = h.sockets[0];
            const statusFrame = Buffer.from([0x81, 0x04, 0x23, 0x61, 0x21, 0x1d, 55, 0, 0, 0, 0, 0, 0, 0]);
            socket1.emit('connect');

            now += 60_000;
            socket1.emit('data', statusFrame);

            now += 30_000;
            const pollTimer = [...timers.entries()].find(([, t]) => t.delay === 30000);
            expect(pollTimer).to.not.equal(undefined);
            timers.delete(pollTimer[0]);
            pollTimer[1].fn(...pollTimer[1].args);

            expect(socket1.destroyed).to.equal(false);
            expect(h.logs.warn).to.have.lengthOf(0);
        } finally {
            Date.now = origDateNow;
        }
    });

    it('keeps socket open when polling resumes after a paused JSON program exceeds the stale threshold', async () => {
        const origDateNow = Date.now;
        let now = 3_000_000;
        Date.now = () => now;
        try {
            const h = createHarness({ pollIntervall: 30 });
            await h.boot();
            const socket1 = h.sockets[0];
            socket1.emit('connect');

            // Start a JSON program (sets refreshPaused = true)
            const beforeIds = new Set(timers.keys());
            h.sendCommand('{p:[{r:255,g:0,b:0,x:100}]}');
            const startPrgTimer = [...timers.entries()].find(([id, t]) => !beforeIds.has(id) && t.delay === 10);
            expect(startPrgTimer).to.not.equal(undefined);
            timers.delete(startPrgTimer[0]);
            startPrgTimer[1].fn(...startPrgTimer[1].args);

            // Advance 90s (> 75s stale threshold) while polling is paused
            for (let i = 0; i < 3; i++) {
                now += 30_000;
                const pollTimer = [...timers.entries()].find(([, t]) => t.delay === 30000);
                expect(pollTimer).to.not.equal(undefined);
                timers.delete(pollTimer[0]);
                pollTimer[1].fn(...pollTimer[1].args);
                expect(socket1.destroyed).to.equal(false);
            }

            // Stop the program (resets refreshPaused = 0) and run the next poll
            h.turnOn();
            now += 30_000;
            const resumePoll = [...timers.entries()].find(([, t]) => t.delay === 30000);
            expect(resumePoll).to.not.equal(undefined);
            timers.delete(resumePoll[0]);
            resumePoll[1].fn(...resumePoll[1].args);

            expect(socket1.destroyed).to.equal(false);
            expect(h.logs.warn).to.have.lengthOf(0);
        } finally {
            Date.now = origDateNow;
        }
    });
});
