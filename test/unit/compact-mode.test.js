const { expect } = require('chai');
const proxyquire = require('proxyquire');

describe('startAdapter compact mode options', () => {
    function loadWithAdapterCapture() {
        const calls = [];
        const fakeAdapter = { name: 'wifilight' };
        const startAdapter = proxyquire('../../main', {
            '@iobroker/adapter-core': {
                '@noCallThru': true,
                Adapter(opts) {
                    calls.push(opts);
                    return fakeAdapter;
                },
            },
        });
        return { startAdapter, calls, fakeAdapter };
    }

    it('forwards compact options to utils.Adapter', () => {
        const { startAdapter, calls, fakeAdapter } = loadWithAdapterCapture();
        const result = startAdapter({
            compact: true,
            compactInstance: '0',
            logLevel: 'warn',
        });

        expect(result).to.equal(fakeAdapter);
        expect(calls).to.have.lengthOf(1);
        expect(calls[0]).to.include({
            compact: true,
            compactInstance: '0',
            logLevel: 'warn',
            name: 'wifilight',
        });
    });

    it('works when called without arguments', () => {
        const { startAdapter, calls, fakeAdapter } = loadWithAdapterCapture();
        const result = startAdapter();

        expect(result).to.equal(fakeAdapter);
        expect(calls).to.have.lengthOf(1);
        expect(calls[0]).to.include({ name: 'wifilight' });
        expect(calls[0]).to.not.have.property('compact');
    });
});
