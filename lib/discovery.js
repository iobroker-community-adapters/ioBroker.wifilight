const dgram = require('node:dgram');
const os = require('node:os');
const { Netmask } = require('netmask');

const BROADCAST_PORT = 48899;

function scanForDevices(adapter, signal, checkCb, cb) {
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

    const cancel = () => finish([]);
    signal.addEventListener('abort', cancel);

    function finish(res) {
        if (finished) {
            return;
        }
        finished = true;
        signal.removeEventListener('abort', cancel);
        if (interval) {
            adapter.clearInterval(interval);
        }
        if (timeout) {
            adapter.clearTimeout(timeout);
        }
        try {
            client.close();
        } catch {
            // ignore
        }
        if (!signal.aborted) {
            cb?.(res);
        }
    }

    client.on('error', () => finish([]));
    client.on('listening', () => {
        if (finished) {
            return;
        }
        client.setBroadcast(true);
        const sendBroadcasts = () =>
            broadcasts.forEach(ip => client.send(msg, 0, msg.length, BROADCAST_PORT, ip, () => {}));
        sendBroadcasts();
        interval = adapter.setInterval(sendBroadcasts, 300);
    });
    client.on('message', (message, rinfo) => {
        const s = message.toString();
        if (rinfo.port !== BROADCAST_PORT || s === BC_ID || s.indexOf('+ERR') === 0) {
            return;
        }
        if (!result) {
            return;
        }
        if (result.includes(s)) {
            return;
        }
        result.push(s);
    });

    timeout = adapter.setTimeout(() => {
        for (let i = 0; i < result.length; i++) {
            const ar = result[i].split(',');
            result[i] = {
                name: ar[2],
                mac: ar[1],
                ip: ar[0],
                // type: '',
                // port: 5577,
                // pollIntervall: 30
            };
            if (checkCb && !checkCb(result[i])) {
                result.splice(i--, 1);
                // continue;
            }
            // switch(result [i].name) {
            //    case 'HF-LPB100-ZJ200':
            //        result[i].type = 'LD382A';
            //        break;
            //    case 'HF-A11-ZJ002':
            //        result[i].type = 'LW12';
            //        break;
            // }
            // console.log('found: ' + JSON.stringify(result[i]));
        }
        finish(result);
    }, 2500);

    client.bind(BROADCAST_PORT);
}

function scanForMiLightDevices(adapter, signal, checkCb, cb) {
    const port = 48899;
    const ip = '255.255.255.255';
    const result = [];

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    //const socket = dgram.createSocket('udp4');
    const pkt = Buffer.from('Link_Wi-Fi');
    let finished = false;
    let timeout = null;

    const cancel = () => finish([]);
    signal.addEventListener('abort', cancel);

    function finish(res) {
        if (finished) {
            return;
        }
        finished = true;
        signal.removeEventListener('abort', cancel);
        if (timeout) {
            adapter.clearTimeout(timeout);
        }
        try {
            socket.close();
        } catch {
            // ignore
        }
        if (!signal.aborted) {
            cb?.(res);
        }
    }

    socket.on('error', () => finish([]));
    socket.on('listening', () => {
        if (finished) {
            return;
        }
        socket.setBroadcast(true);
        socket.send(pkt, 0, pkt.length, port, ip, (/* err, data */) => {});
    });
    socket.on('message', buffer => {
        // console.log(rinfo.address);
        const msg = buffer.toString();
        if (!result) {
            return;
        }
        if (result.includes(msg)) {
            return;
        }
        result.push(msg);
    });

    timeout = adapter.setTimeout(() => {
        for (let i = 0; i < result.length; i++) {
            const ar = result[i].split(',');
            result[i] = {
                name: 'Mi-Light',
                mac: ar[1],
                ip: ar[0],
                // type: 'MiLight'
            };
            if (checkCb && !checkCb(result[i])) {
                result.splice(i--, 1);
            }
        }
        finish(result);
    }, 2000);

    socket.bind();
}

function scanForAllDevices(adapter, signal, checkCb, cb) {
    if (signal.aborted) {
        return;
    }
    scanForDevices(adapter, signal, checkCb, result => {
        scanForMiLightDevices(adapter, signal, checkCb, result2 => {
            if (cb) {
                cb(result.concat(result2));
            }
        });
    });
}

module.exports = {
    scanForAllDevices,
};
