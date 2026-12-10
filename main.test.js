'use strict';

const { expect } = require('chai');
const sinon = require('sinon');

// Minimal stand-in for adapter-core, so main.js can be loaded without js-controller
class FakeAdapter {
  constructor() {
    this.namespace = 'viessmannapi.0';
    this.config = {};
    this.states = {};
    this.objects = {};
    this.logs = [];
    const log = (level) => (msg) => this.logs.push(level + ': ' + msg);
    this.log = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
  }
  on() {}
  subscribeStates() {}
  setState(id, val, ack) {
    this.states[id] = typeof val === 'object' && val !== null ? val : { val, ack };
  }
  async setStateAsync(id, val, ack) {
    this.setState(id, val, ack);
  }
  async getStateAsync(id) {
    return this.states[id] || null;
  }
  async getObjectAsync(id) {
    return this.objects[id] || null;
  }
  async setObjectNotExistsAsync() {}
}
const corePath = require.resolve('@iobroker/adapter-core');
require.cache[corePath] = /** @type {any} */ ({ id: corePath, filename: corePath, loaded: true, exports: { Adapter: FakeAdapter } });
const createAdapter = require('./main.js');

const installation = (id, gateways) => ({ id, description: 'inst' + id, gateways });
const gateway = (serial, roles = ['type:boiler']) => ({
  serial,
  aggregatedStatus: 'WorksProperly',
  devices: [{ id: '0', gatewaySerial: serial, roles, modelId: 'm' }],
});
const httpError = (status, data = {}) => Object.assign(new Error('HTTP ' + status), { response: { status, data } });

/**
 * Creates an adapter whose API answers come from the given handler
 * @param {(req: any) => any} handler returns the response data or throws
 */
function setup(handler) {
  const adapter = createAdapter({});
  adapter.requests = [];
  adapter.extractKeys = () => {};
  adapter.requestClient = async (req) => {
    adapter.requests.push(req);
    return { data: await handler(req) };
  };
  return adapter;
}

describe('main.js', () => {
  describe('installation fetch failed at start', () => {
    it('fetches the installations again on the next poll and polls the features', async () => {
      let fail = true;
      const adapter = setup((req) => {
        if (req.url.includes('/equipment/installations')) {
          if (fail) {
            throw httpError(503);
          }
          return { data: [installation(1, [gateway('g1')])] };
        }
        return { data: [] };
      });
      adapter.config = { gatewayIndex: 1 };
      await adapter.updateDevices(true);
      expect(adapter.installationArray).to.have.length(0);
      expect(adapter.states['info.connection'].val).to.equal(false);

      fail = false;
      await adapter.updateDevices();
      expect(adapter.requests.filter((r) => r.url.includes('/features'))).to.have.length(1);
      expect(adapter.states['info.connection'].val).to.equal(true);
    });

    it('reads the events once the installations are known', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        let fail = true;
        const adapter = setup((req) => {
          if (req.url.endsWith('/authorize')) {
            throw Object.assign(new Error('ECONNREFUSED'), { request: { _currentUrl: 'http://localhost:4200/?code=c' } });
          }
          if (req.url.endsWith('/token')) {
            return { access_token: 'a', refresh_token: 'r', expires_in: 3600 };
          }
          if (req.url.includes('/equipment/installations') && fail) {
            throw httpError(503);
          }
          return { data: req.url.includes('/equipment/installations') ? [installation(1, [gateway('g1')])] : [] };
        });
        adapter.config = { gatewayIndex: 1, interval: 5, eventInterval: 300 };
        adapter.getAdapterObjectsAsync = async () => ({});
        adapter.states['info.disabledCleanupDone'] = { val: true };
        const events = () => adapter.requests.filter((r) => r.url.includes('/events')).length;
        await adapter.onReady();
        expect(events()).to.equal(0);
        fail = false;
        await clock.tickAsync(5 * 60 * 1000);
        expect(events()).to.equal(1);
        await clock.tickAsync(5 * 60 * 1000);
        expect(events()).to.equal(1);
        adapter.onUnload(() => {});
      } finally {
        clock.restore();
      }
    });

    it('asks for an empty installation list again only once an hour', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['Date'] });
      try {
        const adapter = setup(() => ({ data: [] }));
        await adapter.updateDevices(true);
        await adapter.updateDevices();
        expect(adapter.requests).to.have.length(1);
        expect(adapter.logs.filter((l) => l.includes('No installation found'))).to.have.length(1);
        clock.tick(60 * 60 * 1000);
        await adapter.updateDevices();
        expect(adapter.requests).to.have.length(2);
        expect(adapter.logs.filter((l) => l.includes('No installation found'))).to.have.length(1);
      } finally {
        clock.restore();
      }
    });
  });
});
