const { expect } = require('chai');
const { devices } = require('../../lib/dontBeSoSoef');

describe('setObjectNotExists', () => {
    it('propagates read errors without creating an object', () => {
        const error = new Error('read failed');
        const isolated = Object.create(devices);
        isolated.adapter = { getObject: (id, callback) => callback(error) };
        let result;
        isolated.setObjectNotExists('test', {}, err => (result = err));
        expect(result).to.equal(error);
    });
});
