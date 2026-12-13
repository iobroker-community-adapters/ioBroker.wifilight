const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const proxyquire = require('proxyquire');

class FakeUdpSocket extends EventEmitter {
    constructor() {
        super();
        this.events = [];
        this.closed = false;
        this.broadcastEnabled = false;
    }

    bind() {
        this.events.push('bind');
    }

    setBroadcast(flag) {
        this.broadcastEnabled = flag;
        this.events.push(`setBroadcast:${flag}`);
    }

    send(_buf, _offset, _len, _port, ip, cb) {
        this.events.push(`send:${ip}:broadcast=${this.broadcastEnabled}`);
        if (cb) {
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

    function createDiscovery() {
        const sockets = [];
        const discovery = proxyquire('../lib/discovery', {
            'node:dgram': {
                '@noCallThru': true,
                createSocket() {
                    const s = new FakeUdpSocket();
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

    it('handles EADDRINUSE on scanForDevices without throwing and continues to MiLight scan', () => {
        const { discovery, sockets } = createDiscovery();
        let finalResult = null;

        discovery.scanForAllDevices(
            () => true,
            res => {
                finalResult = res;
            },
        );

        expect(sockets).to.have.lengthOf(1);
        expect(() =>
            sockets[0].emit('error', Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' })),
        ).to.not.throw();
        expect(sockets[0].closed).to.equal(true);
        expect(intervals.size).to.equal(0);

        // Second socket is MiLight scanner
        expect(sockets).to.have.lengthOf(2);
        sockets[1].emit('listening');
        sockets[1].emit('message', Buffer.from('192.168.1.99,AABBCCDDEEFF'));

        const [, miTimeout] = timers.entries().next().value;
        miTimeout.fn();

        expect(finalResult).to.deep.equal([{ name: 'Mi-Light', mac: 'AABBCCDDEEFF', ip: '192.168.1.99' }]);
    });

    it('calls setBroadcast(true) before send() in both scanners', () => {
        const { discovery, sockets } = createDiscovery();
        let finalResult = null;

        discovery.scanForAllDevices(
            () => true,
            res => {
                finalResult = res;
            },
        );

        // First scanner (port 48899)
        const s1 = sockets[0];
        s1.emit('listening');
        expect(s1.events.slice(0, 3)).to.deep.equal(['bind', 'setBroadcast:true', 'send:192.168.1.255:broadcast=true']);
        s1.emit('message', Buffer.from('192.168.1.20,112233445566,HF-LPB100-ZJ200'), { port: 48899 });

        const [t1Id, t1] = timers.entries().next().value;
        timers.delete(t1Id);
        t1.fn();

        // Second scanner (MiLight)
        const s2 = sockets[1];
        s2.emit('listening');
        expect(s2.events.slice(0, 3)).to.deep.equal(['bind', 'setBroadcast:true', 'send:255.255.255.255:broadcast=true']);

        const [t2Id, t2] = timers.entries().next().value;
        timers.delete(t2Id);
        t2.fn();

        expect(finalResult).to.deep.equal([{ name: 'HF-LPB100-ZJ200', mac: '112233445566', ip: '192.168.1.20' }]);
    });
});
