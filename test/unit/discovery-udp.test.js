const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const proxyquire = require('proxyquire');

class FakeUdpSocket extends EventEmitter {
    constructor({ failBindSync = false } = {}) {
        super();
        this.events = [];
        this.closed = false;
        this.broadcastEnabled = false;
        this.sendCallbacks = [];
        this.failBindSync = failBindSync;
    }

    bind() {
        this.events.push('bind');
        if (this.failBindSync) {
            this.emit('error', Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' }));
        }
    }

    setBroadcast(flag) {
        this.broadcastEnabled = flag;
        this.events.push(`setBroadcast:${flag}`);
    }

    send(_buf, _offset, _len, _port, ip, cb) {
        this.events.push(`send:${ip}:broadcast=${this.broadcastEnabled}`);
        this.sendCallbacks.push(cb);
        if (typeof cb === 'function') {
            cb();
        }
    }

    close() {
        this.closed = true;
        this.events.push('close');
    }
}

describe('discovery UDP error handling and broadcast ordering', () => {
    let origSetTimeout;
    let origClearTimeout;
    let origSetInterval;
    let origClearInterval;
    let timers;
    let intervals;
    let nextId;

    beforeEach(() => {
        origSetTimeout = global.setTimeout;
        origClearTimeout = global.clearTimeout;
        origSetInterval = global.setInterval;
        origClearInterval = global.clearInterval;
        timers = new Map();
        intervals = new Map();
        nextId = 1;

        global.setTimeout = (fn, delay, ...args) => {
            const id = nextId++;
            timers.set(id, { fn, delay, args });
            return id;
        };
        global.clearTimeout = id => timers.delete(id);
        global.setInterval = (fn, delay, ...args) => {
            const id = nextId++;
            intervals.set(id, { fn, delay, args });
            return id;
        };
        global.clearInterval = id => intervals.delete(id);
    });

    afterEach(() => {
        global.setTimeout = origSetTimeout;
        global.clearTimeout = origClearTimeout;
        global.setInterval = origSetInterval;
        global.clearInterval = origClearInterval;
    });

    function createDiscovery({ failFirstBindSync = false } = {}) {
        const sockets = [];
        const discovery = proxyquire('../../lib/discovery', {
            'node:dgram': {
                '@noCallThru': true,
                createSocket() {
                    const s = new FakeUdpSocket({ failBindSync: failFirstBindSync && sockets.length === 0 });
                    sockets.push(s);
                    return s;
                },
            },
            'node:os': {
                '@noCallThru': true,
                networkInterfaces() {
                    return {
                        eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10', netmask: '255.255.255.0' }],
                    };
                },
            },
        });
        return { discovery, sockets };
    }

    it('closes discovery on unload without starting another scan', () => {
        const { discovery, sockets } = createDiscovery();
        const controller = new AbortController();
        discovery.scanForAllDevices(global, controller.signal, null, () => expect.fail('unexpected result'));
        sockets[0].emit('listening');
        controller.abort();
        sockets[0].emit('listening');
        expect(sockets).to.have.lengthOf(1);
        expect(sockets[0].closed).to.equal(true);
        expect(timers.size + intervals.size).to.equal(0);
    });

    it('handles synchronous EADDRINUSE on bind without dangling timers and continues to MiLight scan', () => {
        const { discovery, sockets } = createDiscovery({ failFirstBindSync: true });
        let finalResult = null;

        expect(() =>
            discovery.scanForAllDevices(
                global,
                new AbortController().signal,
                () => true,
                res => {
                    finalResult = res;
                },
            ),
        ).to.not.throw();

        expect(sockets).to.have.lengthOf(2);
        expect(sockets[0].closed).to.equal(true);
        expect(intervals.size).to.equal(0);
        // Only the MiLight scanner timeout remains active; scanForDevices left no dangling timer
        expect(timers.size).to.equal(1);
        const [miTimerId, miTimeout] = timers.entries().next().value;
        expect(miTimeout.delay).to.equal(2000);

        sockets[1].emit('listening');
        sockets[1].emit('message', Buffer.from('192.168.1.99,AABBCCDDEEFF'));

        timers.delete(miTimerId);
        miTimeout.fn();

        expect(finalResult).to.deep.equal([{ name: 'Mi-Light', mac: 'AABBCCDDEEFF', ip: '192.168.1.99' }]);
    });

    it('calls setBroadcast(true) before send() and supplies send error callbacks in both scanners', () => {
        const { discovery, sockets } = createDiscovery();
        let finalResult = null;

        discovery.scanForAllDevices(
            global,
            new AbortController().signal,
            () => true,
            res => {
                finalResult = res;
            },
        );

        const s1 = sockets[0];
        s1.emit('listening');
        expect(s1.events.slice(0, 3)).to.deep.equal(['bind', 'setBroadcast:true', 'send:192.168.1.255:broadcast=true']);
        expect(s1.sendCallbacks[0]).to.be.a('function');
        s1.emit('message', Buffer.from('192.168.1.20,112233445566,HF-LPB100-ZJ200'), { port: 48899 });

        const [t1Id, t1] = timers.entries().next().value;
        timers.delete(t1Id);
        t1.fn();

        const s2 = sockets[1];
        s2.emit('listening');
        expect(s2.events.slice(0, 3)).to.deep.equal(['bind', 'setBroadcast:true', 'send:255.255.255.255:broadcast=true']);
        expect(s2.sendCallbacks[0]).to.be.a('function');

        const [t2Id, t2] = timers.entries().next().value;
        timers.delete(t2Id);
        t2.fn();

        expect(finalResult).to.deep.equal([{ name: 'HF-LPB100-ZJ200', mac: '112233445566', ip: '192.168.1.20' }]);
    });
});
