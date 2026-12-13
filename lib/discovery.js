const dgram = require('node:dgram');
const os = require('node:os');
const { Netmask } = require('netmask');

const BROADCAST_PORT = 48899;

function scanForDevices(checkCb, cb) {
    const BC_ID = 'HF-A11ASSISTHREAD'; // V6 API
    const msg = Buffer.from(BC_ID);
    const broadcasts = [];
    const ifaces = os.networkInterfaces();

    for (const name in ifaces) {
        ifaces[name].forEach(iface => {
            if ('IPv4' !== iface.family || iface.internal) {
                return;
            }
            const netmask = new Netmask(iface.address, iface.netmask);
            if (netmask.broadcast) {
                broadcasts.push(netmask.broadcast);
            }
        });
    }
    const result = [];
    const client = dgram.createSocket('udp4');
    let finished = false;
    let interval = null;
    let timeout = null;

    function finish(res) {
        if (finished) {
            return;
        }
        finished = true;
        if (interval) {
            clearInterval(interval);
        }
        if (timeout) {
            clearTimeout(timeout);
        }
        try {
            client.close();
        } catch {
            // ignore
        }
        cb?.(res);
    }

    client.on('error', () => finish([]));
    client.on('listening', () => {
        client.setBroadcast(true);
        const sendBroadcasts = () => broadcasts.forEach(ip => client.send(msg, 0, msg.length, BROADCAST_PORT, ip));
        sendBroadcasts();
        interval = setInterval(sendBroadcasts, 300);
    });
    client.on('message', (message, rinfo) => {
        const s = message.toString();
        if (rinfo.port !== BROADCAST_PORT || s === BC_ID || s.indexOf('+ERR') === 0) {
            return;
        }
        if (result.includes(s)) {
            return;
        }
        result.push(s);
    });

    client.bind(BROADCAST_PORT);

    timeout = setTimeout(() => {
        for (let i = 0; i < result.length; i++) {
            const ar = result[i].split(',');
            result[i] = {
                name: ar[2],
                mac: ar[1],
                ip: ar[0],
            };
            if (checkCb && !checkCb(result[i])) {
                result.splice(i--, 1);
            }
        }
        finish(result);
    }, 2500);
}

function scanForMiLightDevices(checkCb, cb) {
    const port = 48899;
    const ip = '255.255.255.255';
    const result = [];

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const pkt = Buffer.from('Link_Wi-Fi');
    let finished = false;
    let timeout = null;

    function finish(res) {
        if (finished) {
            return;
        }
        finished = true;
        if (timeout) {
            clearTimeout(timeout);
        }
        try {
            socket.close();
        } catch {
            // ignore
        }
        cb?.(res);
    }

    socket.on('error', () => finish([]));
    socket.on('listening', () => {
        socket.setBroadcast(true);
        socket.send(pkt, 0, pkt.length, port, ip, (/* err, data */) => {});
    });
    socket.on('message', (msg /* , rinfo */) => {
        msg = msg.toString();
        if (result.includes(msg)) {
            return;
        }
        result.push(msg);
    });

    socket.bind();

    timeout = setTimeout(() => {
        for (let i = 0; i < result.length; i++) {
            const ar = result[i].split(',');
            result[i] = {
                name: 'Mi-Light',
                mac: ar[1],
                ip: ar[0],
            };
            if (checkCb && !checkCb(result[i])) {
                result.splice(i--, 1);
            }
        }
        finish(result);
    }, 2000);
}

function scanForAllDevices(checkCb, cb) {
    scanForDevices(checkCb, result => {
        scanForMiLightDevices(checkCb, result2 => {
            if (cb) {
                cb(result.concat(result2));
            }
        });
    });
}

module.exports = {
    scanForAllDevices,
};
