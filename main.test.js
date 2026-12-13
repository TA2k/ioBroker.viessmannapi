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
  // the instance object: native settings written by the adapter
  async extendForeignObjectAsync(id, obj) {
    this.instanceWrites = [...(this.instanceWrites || []), [id, obj]];
  }
  restart() {
    this.restarted = true;
  }
  // timers like js-controller: validated, on the global timers at call time (so sinon fake timers apply),
  // but not cleared on unload here, so the tests see what the adapter clears itself
  setTimeout(cb, ms) {
    FakeAdapter.assertTimeout(ms);
    return setTimeout(cb, ms);
  }
  clearTimeout(timer) {
    clearTimeout(timer);
  }
  setInterval(cb, ms) {
    FakeAdapter.assertTimeout(ms);
    return setInterval(cb, ms);
  }
  clearInterval(interval) {
    clearInterval(interval);
  }
  static assertTimeout(ms) {
    if (typeof ms !== 'number' || Number.isNaN(ms) || ms < 0 || ms > 2 ** 31 - 1) {
      throw new Error('Invalid timeout ' + ms);
    }
  }
  async getObjectViewAsync(_design, type, params) {
    const rows = Object.keys(this.objects)
      .map((id) => ({ id: this.namespace + '.' + id, value: this.objects[id] }))
      .filter((row) => (type === 'custom' ? row.value.common && row.value.common.custom : row.value.type === type))
      .filter((row) => row.id >= params.startkey && row.id <= params.endkey);
    return { rows };
  }
}
const corePath = require.resolve('@iobroker/adapter-core');
require.cache[corePath] = /** @type {any} */ ({ id: corePath, filename: corePath, loaded: true, exports: { Adapter: FakeAdapter } });
const createAdapter = require('./main.js');

const installation = (id, gateways) => ({ id, description: 'inst' + id, gateways });
const gateway = (serial, deviceIds = ['0']) => ({
  serial,
  aggregatedStatus: 'WorksProperly',
  devices: deviceIds.map((id) => ({ id, gatewaySerial: serial, roles: ['type:boiler'], modelId: 'm' })),
});
const httpError = (status, data = {}) => Object.assign(new Error('HTTP ' + status), { response: { status, data } });
// shaped like a real AxiosError of a request that got no answer (timeout, DNS, reset)
const timeoutError = () =>
  Object.assign(new Error('timeout of 30000ms exceeded'), { isAxiosError: true, code: 'ECONNABORTED', request: {} });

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

/**
 * Like js-controller after the detected id layout was stored: the run that stored it stops, a new run starts with it
 * @param {(config: any) => Promise<any>} run starts an adapter with the given config
 * @param {any} config
 */
async function runWithRestart(run, config) {
  const first = await run(config);
  if (!first.unloaded) {
    return first;
  }
  first.onUnload(() => {});
  const next = await run({ ...config, idLayout: first.instanceWrites[0][1].native.idLayout });
  next.firstRun = first;
  return next;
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
      adapter.config = { gatewayIndex: 1, idLayout: 'serial' };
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
        adapter.config = { gatewayIndex: 1, interval: 5, eventInterval: 300, idLayout: 'serial' };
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

  describe('login failed', () => {
    const authorizeUrl = 'https://iam.viessmann-climatesolutions.com/idp/v3/authorize';
    const failLogin = (error) => setup(() => {
      throw Object.assign(error, { request: {} });
    });

    it('retries after network errors, timeouts, 429 and 5xx, without a token request', async () => {
      for (const error of [new Error('ENOTFOUND'), new Error('timeout of 30000ms exceeded'), httpError(429), httpError(503)]) {
        const adapter = failLogin(error);
        await adapter.connect();
        clearTimeout(adapter.reLoginTimeout);
        expect(adapter.requests.map((r) => r.url)).to.deep.equal([authorizeUrl]);
        expect(adapter.reLoginTimeout).to.not.equal(null);
        expect(adapter.loginRetryDelay).to.equal(60 * 1000);
      }
    });

    /**
     * Runs two login attempts an hour apart and returns the adapter
     * @param {(req: any) => any} handler
     */
    const twoAttempts = async (handler) => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const adapter = setup(handler);
        await adapter.connect();
        await clock.tickAsync(60 * 60 * 1000 - 1);
        expect(adapter.requests.filter((r) => r.url === authorizeUrl)).to.have.length(1);
        await clock.tickAsync(1);
        expect(adapter.requests.filter((r) => r.url === authorizeUrl)).to.have.length(2);
        expect(adapter.reLoginTimeout).to.not.equal(null);
        clearTimeout(adapter.reLoginTimeout);
        return adapter;
      } finally {
        clock.restore();
      }
    };

    it('retries a login rejected by redirect hourly and logs the rejection once', async () => {
      const adapter = await twoAttempts(() => {
        throw Object.assign(new Error('ECONNREFUSED'), {
          request: { _currentUrl: 'http://localhost:4200/?error=access_denied&error_description=denied' },
        });
      });
      expect(adapter.logs.filter((l) => l.includes('Login rejected'))).to.have.length(1);
      expect(adapter.logs.join('\n')).to.include('access_denied denied');
    });

    it('retries when the error carries no request', async () => {
      const adapter = setup(() => {
        throw new Error('socket hang up');
      });
      await adapter.connect();
      clearTimeout(adapter.reLoginTimeout);
      expect(adapter.reLoginTimeout).to.not.equal(null);
      expect(adapter.logs.filter((l) => l.includes('Login rejected'))).to.have.length(0);
    });

    it('retries a login rejected with 400, 401 or 403 hourly and logs the rejection once', async () => {
      for (const status of [400, 401, 403]) {
        const adapter = await twoAttempts(() => {
          throw Object.assign(httpError(status, { error_description: 'Client not registered.' }), { request: {} });
        });
        expect(adapter.logs.filter((l) => l.includes('Login rejected'))).to.have.length(1);
        expect(adapter.logs.join('\n')).to.include(`HTTP ${status} Client not registered.`);
      }
    });

    it('logs a rejection of the token step once per streak', async () => {
      const adapter = await twoAttempts((req) => {
        if (req.url.endsWith('/authorize')) {
          throw Object.assign(new Error('ECONNREFUSED'), { request: { _currentUrl: 'http://localhost:4200/?code=c' } });
        }
        throw httpError(400, { error: 'invalid_grant' });
      });
      expect(adapter.logs.filter((l) => l.includes('Login rejected'))).to.have.length(1);
    });

    it('logs a new rejection again after a successful login', async () => {
      let reject = true;
      const adapter = setup((req) => {
        if (req.url.endsWith('/authorize')) {
          throw Object.assign(reject ? httpError(401) : new Error('ECONNREFUSED'), {
            request: { _currentUrl: reject ? '' : 'http://localhost:4200/?code=c' },
          });
        }
        return { access_token: 'a', refresh_token: 'r', expires_in: 3600 };
      });
      const rejectedLines = () => adapter.logs.filter((l) => l.includes('Login rejected')).length;
      await adapter.relogin();
      clearTimeout(adapter.reLoginTimeout);
      adapter.reLoginTimeout = null;
      reject = false;
      expect(await adapter.login()).to.equal(true);
      reject = true;
      await adapter.relogin();
      clearTimeout(adapter.reLoginTimeout);
      expect(rejectedLines()).to.equal(2);
    });

    it('is no rejection when the authorize step fails with 4xx but the code arrives', async () => {
      const adapter = setup((req) => {
        if (req.url.endsWith('/authorize')) {
          throw Object.assign(httpError(400), { request: { _currentUrl: 'http://localhost:4200/?code=c' } });
        }
        return { access_token: 'a', refresh_token: 'r', expires_in: 3600 };
      });
      expect(await adapter.login()).to.equal(true);
      expect(adapter.loginRejected).to.equal('');
    });

    it('handles an IAM answer without body and a failing retry without crashing', async () => {
      const adapter = failLogin(Object.assign(new Error('400'), { response: { status: 400 } }));
      await adapter.connect();
      clearTimeout(adapter.reLoginTimeout);
      expect(adapter.reLoginTimeout).to.not.equal(null);

      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const other = setup(() => ({}));
        other.retryLogin(() => Promise.reject(new Error('boom')));
        await clock.tickAsync(60 * 1000);
        expect(other.logs).to.include('error: Login failed: Error: boom');
      } finally {
        clock.restore();
      }
    });

    it('skips polls and events while a login is pending', async () => {
      const adapter = setup(() => ({ data: [] }));
      adapter.installationArray = [installation(1, [gateway('g1')])];
      adapter.gateWayIndexOject = { 1: 1 };
      adapter.retryLogin(async () => {});
      await adapter.updateDevices();
      await adapter.getEvents();
      clearTimeout(adapter.reLoginTimeout);
      expect(adapter.requests).to.have.length(0);
      expect(adapter.logs.filter((l) => !l.startsWith('debug') && !l.startsWith('warn: Login failed'))).to.have.length(0);
    });

    it('refreshes the token every 3500 s when the answer has no expires_in', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        const adapter = setup((req) => {
          if (req.url.endsWith('/authorize')) {
            throw Object.assign(new Error('ECONNREFUSED'), { request: { _currentUrl: 'http://localhost:4200/?code=c' } });
          }
          if (req.url.endsWith('/token')) {
            return { access_token: 'a', refresh_token: 'r' };
          }
          return { data: [] };
        });
        adapter.config = { interval: 60, eventInterval: 300, disableEvents: true };
        await adapter.connect();
        const refreshes = () => adapter.requests.filter((r) => String(r.data).startsWith('grant_type=refresh_token')).length;
        await clock.tickAsync(3500 * 1000 - 1);
        expect(refreshes()).to.equal(0);
        await clock.tickAsync(1);
        expect(refreshes()).to.equal(1);
        adapter.onUnload(() => {});
      } finally {
        clock.restore();
      }
    });

    it('logs in once when the token refresh fails repeatedly', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const adapter = setup((req) => {
          if (req.url.endsWith('/authorize')) {
            throw Object.assign(new Error('ECONNREFUSED'), { request: { _currentUrl: 'http://localhost:4200/?code=c' } });
          }
          if (String(req.data).startsWith('grant_type=refresh_token')) {
            throw httpError(400, { error: 'invalid_grant' });
          }
          return { access_token: 'a', refresh_token: 'r', expires_in: 3600 };
        });
        const logins = () => adapter.requests.filter((r) => r.url === authorizeUrl).length;
        await adapter.refreshToken();
        await clock.tickAsync(45 * 1000);
        await adapter.refreshToken();
        await clock.tickAsync(15 * 1000 - 1);
        expect(logins()).to.equal(0);
        await clock.tickAsync(1);
        expect(logins()).to.equal(1);
        await clock.tickAsync(60 * 60 * 1000);
        expect(logins()).to.equal(1);
        expect(adapter.reLoginTimeout).to.equal(null);
      } finally {
        clock.restore();
      }
    });

    it('schedules no new login when the adapter stopped meanwhile', async () => {
      const adapter = setup(() => {
        adapter.onUnload(() => {});
        throw Object.assign(new Error('ENOTFOUND'), { request: {} });
      });
      await adapter.connect();
      expect(adapter.reLoginTimeout).to.equal(null);
    });

    it('starts no timer and no further request once the adapter stopped', async () => {
      const adapter = setup((req) => {
        if (req.url.endsWith('/authorize')) {
          throw Object.assign(new Error('ECONNREFUSED'), { request: { _currentUrl: 'http://localhost:4200/?code=c' } });
        }
        if (req.url.endsWith('/token')) {
          if (adapter.unloaded) {
            throw httpError(503);
          }
          return { access_token: 'a', refresh_token: 'r', expires_in: 3600 };
        }
        if (req.url.includes('/equipment/installations')) {
          return { data: [installation(1, [gateway('g1')])] };
        }
        if (req.method === 'post') {
          return { data: {} };
        }
        // stopped while the first feature request is running, which then answers 401
        adapter.onUnload(() => {});
        throw httpError(401);
      });
      adapter.config = { gatewayIndex: 1 };
      await adapter.connect();
      expect(adapter.requests.filter((r) => r.url.includes('/events'))).to.have.length(0);
      expect(adapter.updateInterval).to.equal(null);
      expect(adapter.refreshTokenTimeout).to.equal(null);

      await adapter.refreshToken();
      expect(adapter.reLoginTimeout).to.equal(null);

      adapter.objects['1.0.features.x.commands.c.setValue'] = { common: { param: 'value' } };
      adapter.states['1.0.features.x.commands.c.uri'] = { val: 'https://api.viessmann-climatesolutions.com/iot/v2/features/x/commands/c' };
      await adapter.onStateChange('viessmannapi.0.1.0.features.x.commands.c.setValue', { val: 1, ack: false });
      expect(adapter.refreshTimeout).to.equal(undefined);
    });

    it('keeps the refresh token when the refresh answer carries none', async () => {
      const adapter = setup(() => ({ access_token: 'new', expires_in: 3600 }));
      adapter.session = { access_token: 'old', refresh_token: 'r', expires_in: 3600 };
      await adapter.refreshToken();
      expect(adapter.session).to.deep.equal({ access_token: 'new', refresh_token: 'r', expires_in: 3600 });
    });

    it('logs neither the auth code nor the tokens', async () => {
      const adapter = setup((req) => {
        if (req.url.endsWith('/authorize')) {
          throw Object.assign(new Error('ECONNREFUSED'), { request: { _currentUrl: 'http://localhost:4200/?code=SECRETCODE' } });
        }
        return { access_token: 'SECRETACCESS', refresh_token: 'SECRETREFRESH', expires_in: 3600 };
      });
      adapter.config = { client_id: 'id' };
      await adapter.login();
      await adapter.refreshToken();
      expect(adapter.session.refresh_token).to.equal('SECRETREFRESH');
      expect(adapter.logs.join('\n')).to.not.include('SECRET');
    });
  });

  describe('several installations', () => {
    it('polls every installation, an invalid gatewayIndex falls back to the first gateway', async () => {
      const adapter = setup((req) => {
        if (req.url.includes('/equipment/installations')) {
          return { data: [installation(111, [gateway('gA')]), installation(222, [gateway('gB1'), gateway('gB2')])] };
        }
        return { data: [] };
      });
      adapter.config = { gatewayIndex: 2, idLayout: 'legacy' };
      await adapter.updateDevices(true);
      const polled = adapter.requests.filter((r) => r.url.includes('/features')).map((r) => r.url.match(/installations\/(\d+\/gateways\/\w+)/)[1]);
      expect(polled).to.deep.equal(['111/gateways/gA', '222/gateways/gB2']);
    });
  });

  describe('installations and gateways selected in the settings', () => {
    // two gateways with a device 0 each, like a Vitoconnect and a TCU (#53)
    const twoGateways = (id = 1) => {
      const inst = installation(id, [gateway('gA'), gateway('gB')]);
      inst.gateways[0].gatewayType = 'VitoconnectOpto2';
      inst.gateways[1].gatewayType = 'TCU101';
      return inst;
    };
    const start = (config, answer = () => ({ data: [twoGateways()] }), objects = {}) =>
      runWithRestart(async (runConfig) => {
        const adapter = setup((req) => (req.url.includes('/equipment/installations') ? answer() : { data: [] }));
        adapter.config = runConfig;
        adapter.objects = { ...objects };
        adapter.created = [];
        adapter.setObjectNotExistsAsync = async (id, obj) => adapter.created.push(id + ':' + obj.type);
        adapter.extracted = [];
        adapter.extractKeys = (_adapter, path) => adapter.extracted.push(path);
        await adapter.updateDevices(true);
        adapter.unloaded || (await adapter.getEvents());
        return adapter;
      }, config);
    const polled = (adapter) => adapter.requests.filter((r) => r.url.includes('/features')).map((r) => r.url);
    const featureUrl = (serial, inst = 1) =>
      `https://api.viessmann-climatesolutions.com/iot/v2/features/installations/${inst}/gateways/${serial}/devices/0/features?skipDisabled=true`;
    const infoAndWarn = (adapter) => adapter.logs.filter((l) => l.startsWith('info') || l.startsWith('warn'));

    // an instance used before has its devices at <installation>.<device>
    const existing = { 1: { type: 'device' }, '1.0': { type: 'device' } };

    it('reads only the gateway at gatewayIndex with all settings empty, with the same requests, ids and logs as before', async () => {
      const before = await start({ gatewayIndex: 1 }, undefined, existing);
      const empty = await start({ gatewayIndex: 1, installations: [], gateways: [], legacyGateways: [], idLayout: '' }, undefined, existing);
      expect(polled(before)).to.deep.equal([featureUrl('gA')]);
      expect(before.requests.map((r) => r.url.split('?')[0])).to.deep.equal([
        'https://api.viessmann-climatesolutions.com/iot/v2/equipment/installations',
        featureUrl('gA').split('?')[0],
        'https://api.viessmann-climatesolutions.com/iot/v2/events-history/installations/1/events',
      ]);
      expect(before.created).to.deep.equal(['1:device', '1.0:device', '1.0.general:channel']);
      expect(before.extracted).to.deep.equal(['1', '1.0.general', '1.0.features', '1.events']);
      expect(before.firstRun.logs.filter((l) => l.includes('Data point ids'))).to.deep.equal(['info: Data point ids <installation>.<device>, detected and stored in the settings']);
      expect(infoAndWarn(before)).to.deep.equal([
        'info: Data point ids <installation>.<device>, set in the settings',
        'info: 1 installations found.',
        'info: Installation inst1 created',
        'info: Found 2 gateways for installation for installation 1',
        'info: Filter out offline gateways.',
        'warn: Found 2 online gateways select 1 gateway. for installation 1',
      ]);
      expect(empty.requests).to.deep.equal(before.requests);
      expect(empty.created).to.deep.equal(before.created);
      expect(empty.extracted).to.deep.equal(before.extracted);
      expect(empty.logs).to.deep.equal(before.logs);
      expect(before.firstRun.instanceWrites).to.deep.equal([['system.adapter.viessmannapi.0', { native: { idLayout: 'legacy' } }]]);
    });

    it('neither requests nor creates an installation that is not selected', async () => {
      const adapter = await start({ gatewayIndex: 1, installations: ['2'] }, () => ({ data: [twoGateways(1), installation(2, [gateway('gC')])] }));
      expect(adapter.requests.filter((r) => r.url.includes('/installations/1/'))).to.deep.equal([]);
      expect(polled(adapter)).to.deep.equal([featureUrl('gC', 2)]);
      expect(adapter.requests.filter((r) => r.url.includes('/events')).map((r) => r.url)).to.deep.equal([
        'https://api.viessmann-climatesolutions.com/iot/v2/events-history/installations/2/events',
      ]);
      expect(adapter.created.filter((id) => id.startsWith('1'))).to.deep.equal([]);
      expect(adapter.extracted.filter((id) => id.startsWith('1'))).to.deep.equal([]);
      expect(adapter.gatewaySerials).to.deep.equal({ 2: ['gC'] });
    });

    it('reads two selected gateways with a device 0 each below their serials', async () => {
      const adapter = await start({ gatewayIndex: 2, gateways: ['1:gA', '1:gB'] });
      expect(polled(adapter)).to.deep.equal([featureUrl('gA'), featureUrl('gB')]);
      expect(adapter.created).to.deep.equal([
        '1:device',
        '1.gA:folder',
        '1.gA.0:device',
        '1.gA.0.general:channel',
        '1.gB:folder',
        '1.gB.0:device',
        '1.gB.0.general:channel',
      ]);
      expect(adapter.extracted).to.deep.equal(['1', '1.gA.0.general', '1.gB.0.general', '1.gA.0.features', '1.gB.0.features', '1.events']);
      expect(adapter.logs.filter((l) => l.startsWith('warn'))).to.deep.equal([]);
    });

    it('keeps the legacy gateway at <installation>.<device>, the other one below its serial', async () => {
      const adapter = await start({ gatewayIndex: 1, gateways: ['1:gA', '1:gB'], legacyGateways: ['1:gB'], idLayout: 'legacy' });
      expect(polled(adapter)).to.deep.equal([featureUrl('gA'), featureUrl('gB')]);
      expect(adapter.extracted).to.deep.equal(['1', '1.gA.0.general', '1.0.general', '1.gA.0.features', '1.0.features', '1.events']);
    });

    it('reads the legacy gateway at <installation>.<device> also when it is offline at start', async () => {
      const adapter = await start({ gatewayIndex: 1, gateways: ['1:gA', '1:gB'], legacyGateways: ['1:gA'], idLayout: 'legacy' }, () => {
        const inst = twoGateways();
        inst.gateways[0].aggregatedStatus = 'Offline';
        return { data: [inst] };
      });
      expect(polled(adapter)).to.deep.equal([featureUrl('gA'), featureUrl('gB')]);
      expect(adapter.extracted).to.deep.equal(['1', '1.0.general', '1.gB.0.general', '1.0.features', '1.gB.0.features', '1.events']);
      expect(infoAndWarn(adapter).filter((l) => l.includes('gA'))).to.deep.equal([
        'info: Gateway 1:gA is offline, read anyway: its values update once it answers',
      ]);
      await adapter.updateDevices();
      expect(adapter.logs.filter((l) => l.includes('1:gA'))).to.have.length(1);
    });

    it('gives the same ids when the API returns the gateways in another order', async () => {
      const config = { gatewayIndex: 1, gateways: ['1:gA', '1:gB'], legacyGateways: ['1:gB'], idLayout: 'legacy' };
      const ordered = await start(config);
      const reversed = await start(config, () => {
        const inst = twoGateways();
        inst.gateways.reverse();
        return { data: [inst] };
      });
      expect(reversed.created).to.deep.equal(ordered.created);
      expect(reversed.extracted).to.deep.equal(ordered.extracted);
      expect(polled(reversed)).to.deep.equal(polled(ordered));
    });

    it('ignores a selected installation or gateway the API no longer delivers, with one info line each', async () => {
      const adapter = await start({ gatewayIndex: 1, installations: ['1', '9'], gateways: ['1:gA', '1:gGone', '9:gX'] });
      expect(polled(adapter)).to.deep.equal([featureUrl('gA')]);
      expect(adapter.extracted).to.deep.equal(['1', '1.gA.0.general', '1.gA.0.features', '1.events']);
      await adapter.updateDevices();
      await adapter.getDeviceIds(true);
      expect(infoAndWarn(adapter).filter((l) => l.includes('selected in the settings'))).to.deep.equal([
        'info: Installation 9 selected in the settings is not delivered by the API, ignored',
        'info: Gateway 1:gGone selected in the settings is not delivered by the API, ignored',
        'info: Gateway 9:gX selected in the settings is not delivered by the API, ignored',
      ]);
      expect(adapter.logs.filter((l) => l.startsWith('warn') || l.startsWith('error'))).to.deep.equal([]);

      // none of the selected installations exists: asked for again once an hour, not on every poll
      const none = await start({ installations: ['9'] });
      await none.updateDevices();
      expect(none.requests).to.have.length(1);
      expect(none.logs.filter((l) => l.includes('Installation 9'))).to.have.length(1);
    });

    it('uses the lowest of several legacy gateways of one installation, whatever their stored order, and warns once', async () => {
      for (const legacyGateways of [['1:gB', '1:gA'], ['1:gA', '1:gB']]) {
        const adapter = await start({ gatewayIndex: 1, gateways: ['1:gA', '1:gB'], legacyGateways, idLayout: 'legacy' });
        expect(adapter.extracted).to.deep.equal(['1', '1.0.general', '1.gB.0.general', '1.0.features', '1.gB.0.features', '1.events']);
        await adapter.updateDevices();
        expect(adapter.logs.filter((l) => l.startsWith('warn'))).to.deep.equal([
          'warn: Several gateways of installation 1 keep their previous data points, only 1:gA does (the lowest value counts); 1:gB is read below its serial',
        ]);
      }
    });

    it('answers the lists of the settings page with all known installations and gateways', async () => {
      const answers = [];
      const ask = (adapter, command) => {
        adapter.sendTo = (to, cmd, list, callback) => answers.push([to, cmd, list, callback]);
        adapter.onMessage({ command, from: 'system.adapter.admin.0', callback: { id: 1 }, message: null });
        return answers[answers.length - 1][2];
      };
      const notLoggedIn = setup(() => ({}));
      notLoggedIn.config = { gateways: ['1:gA'] };
      expect(ask(notLoggedIn, 'getGateways')).to.deep.equal([]);

      const adapter = await start({ installations: ['2'], gateways: ['2:gC', '1:gGone'] }, () => {
        const inst = twoGateways(1);
        inst.address = { street: 'Main Street', houseNumber: '1', zip: '12345', city: 'Town' };
        inst.gateways[1].aggregatedStatus = 'Offline';
        return { data: [inst, installation(2, [gateway('gC')])] };
      });
      expect(ask(adapter, 'getInstallations')).to.deep.equal([
        { label: '1 inst1, Main Street 1, 12345 Town', value: '1' },
        { label: '2 inst2', value: '2' },
      ]);
      expect(ask(adapter, 'getGateways')).to.deep.equal([
        { label: '1 VitoconnectOpto2 gA', value: '1:gA' },
        { label: '1 TCU101 gB offline', value: '1:gB' },
        { label: '2  gC', value: '2:gC' },
        { label: '1:gGone (not delivered by the API)', value: '1:gGone' },
      ]);
      expect(answers[0].slice(0, 2)).to.deep.equal(['system.adapter.admin.0', 'getGateways']);
    });

    it('sends a command of a device below a serial to that gateway', async () => {
      const adapter = await start({ gatewayIndex: 1, gateways: ['1:gA', '1:gB'] });
      const uri = featureUrl('gB').split('?')[0] + '/heating.dhw.temperature.main/commands/setTargetTemperature';
      const id = 'viessmannapi.0.1.gB.0.features.heating.dhw.temperature.main.commands.setTargetTemperature.setValue';
      adapter.objects['1.gB.0.features.heating.dhw.temperature.main.commands.setTargetTemperature.setValue'] = { common: { param: 'temperature' } };
      adapter.states['1.gB.0.features.heating.dhw.temperature.main.commands.setTargetTemperature.uri'] = { val: uri };
      await adapter.onStateChange(id, { val: 50, ack: false });
      clearTimeout(adapter.refreshTimeout);
      expect(adapter.requests.filter((r) => r.method === 'post').map((r) => [r.url, r.data])).to.deep.equal([[uri, { temperature: 50 }]]);
    });

    it('counts the devices of all read gateways and only selected installations in the request budget', async () => {
      const adapter = await start({ gatewayIndex: 1, gateways: ['1:gA', '1:gB'], interval: 2, disableEvents: true });
      expect(adapter.regularRequestsPerDay()).to.equal(2 * 720 + 24);
      const legacy = await start({ gatewayIndex: 1, interval: 2, disableEvents: true, idLayout: 'legacy' });
      expect(legacy.regularRequestsPerDay()).to.equal(720 + 24);
      const filtered = await start({ gatewayIndex: 1, installations: ['2'], interval: 2, eventInterval: 5 }, () => ({
        data: [twoGateways(1), installation(2, [gateway('gC')])],
      }));
      expect(filtered.regularRequestsPerDay()).to.equal(720 + 288 + 24);
    });

    it('requests no further gateway after a 429', async () => {
      const adapter = setup((req) => {
        if (req.url.includes('/equipment/installations')) {
          return { data: [twoGateways()] };
        }
        throw httpError(429, { errorType: 'RATE_LIMIT_EXCEEDED', extendedPayload: { limitReset: Date.now() + 60 * 60 * 1000 } });
      });
      adapter.config = { gatewayIndex: 1, gateways: ['1:gA', '1:gB'], idLayout: 'serial' };
      await adapter.updateDevices(true);
      expect(polled(adapter)).to.deep.equal([featureUrl('gA')]);
    });

    it('skips the one-time cleanup of disabled features for installations that are not selected', async () => {
      const adapter = setup(() => ({}));
      adapter.config = { installations: ['2'] };
      const deleted = [];
      Object.assign(adapter, {
        getAdapterObjectsAsync: async () => ({}),
        getStatesAsync: async () => ({
          'viessmannapi.0.1.0.features.room.isEnabled': { val: false },
          'viessmannapi.0.2.0.features.room.isEnabled': { val: false },
        }),
        deleteObjects: async (path) => deleted.push(path),
        connect: async () => {},
      });
      await adapter.onReady();
      expect(deleted).to.deep.equal(['2.0.features.room']);
    });
  });

  describe('id layout', () => {
    const twoGateways = () => installation(1, [gateway('gA'), gateway('gB')]);
    const answerOf = (inst) => () => ({ data: [inst()] });
    // an instance used before has its devices at <installation>.<device>
    const existing = { 1: { type: 'device' }, '1.0': { type: 'device' }, '1.0.general': { type: 'channel' } };
    const start = (config, answer = answerOf(twoGateways), objects = {}) =>
      runWithRestart(async (runConfig) => {
        const adapter = setup((req) => (req.url.includes('/equipment/installations') ? answer() : { data: [] }));
        adapter.config = runConfig;
        adapter.objects = { ...objects };
        adapter.created = [];
        adapter.setObjectNotExistsAsync = async (id, obj) => adapter.created.push(id + ':' + obj.type);
        adapter.extracted = [];
        adapter.extractKeys = (_adapter, path) => adapter.extracted.push(path);
        await adapter.updateDevices(true);
        adapter.unloaded || (await adapter.getEvents());
        return adapter;
      }, config);
    const polled = (adapter) => adapter.requests.filter((r) => r.url.includes('/features')).map((r) => r.url.match(/gateways\/(\w+)/)[1]);
    const layoutLines = (adapter) => adapter.logs.filter((l) => l.includes('Data point ids'));

    it('keeps <installation>.<device> on an instance used before, as in 2.6.2 apart from one info line', async () => {
      const adapter = await start({ gatewayIndex: 1, idLayout: '' }, undefined, existing);
      expect(adapter.layout).to.equal('legacy');
      expect(polled(adapter)).to.deep.equal(['gA']);
      expect(adapter.created).to.deep.equal(['1:device', '1.0:device', '1.0.general:channel']);
      expect(adapter.extracted).to.deep.equal(['1', '1.0.general', '1.0.features', '1.events']);
      expect(layoutLines(adapter.firstRun)).to.deep.equal(['info: Data point ids <installation>.<device>, detected and stored in the settings']);
    });

    it('uses the gateway serial on a new instance', async () => {
      const adapter = await start({ gatewayIndex: 1, idLayout: '' }, answerOf(() => installation(1, [gateway('g1')])));
      expect(polled(adapter)).to.deep.equal(['g1']);
      expect(adapter.created).to.deep.equal(['1:device', '1.g1:folder', '1.g1.0:device', '1.g1.0.general:channel']);
      expect(adapter.extracted).to.deep.equal(['1', '1.g1.0.general', '1.g1.0.features', '1.events']);
      expect(layoutLines(adapter.firstRun)).to.deep.equal(['info: Data point ids <installation>.<gatewaySerial>.<device>, detected and stored in the settings']);
      expect(adapter.logs.filter((l) => l.startsWith('warn'))).to.deep.equal([]);
    });

    it('reads all online gateways of a new instance, each device 0 below its serial', async () => {
      const adapter = await start({ gatewayIndex: 1, interval: 2, disableEvents: true });
      expect(polled(adapter)).to.deep.equal(['gA', 'gB']);
      expect(adapter.created).to.deep.equal([
        '1:device',
        '1.gA:folder',
        '1.gA.0:device',
        '1.gA.0.general:channel',
        '1.gB:folder',
        '1.gB.0:device',
        '1.gB.0.general:channel',
      ]);
      expect(adapter.extracted).to.deep.equal(['1', '1.gA.0.general', '1.gB.0.general', '1.gA.0.features', '1.gB.0.features', '1.events']);
      // both gateways count in the daily request budget
      expect(adapter.regularRequestsPerDay()).to.equal(2 * 720 + 24);
    });

    it('reads a gateway that is offline at start below its serial, the other one unchanged', async () => {
      const adapter = await start({ gatewayIndex: 1 }, () => {
        const inst = twoGateways();
        inst.gateways[0].aggregatedStatus = 'Offline';
        return { data: [inst] };
      });
      expect(polled(adapter)).to.deep.equal(['gA', 'gB']);
      expect(adapter.extracted).to.deep.equal(['1', '1.gA.0.general', '1.gB.0.general', '1.gA.0.features', '1.gB.0.features', '1.events']);
      expect(adapter.created.filter((id) => id.startsWith('1.0'))).to.deep.equal([]);
    });

    it('gives the same ids when the API returns the gateways in reversed order', async () => {
      const ordered = await start({ gatewayIndex: 1 });
      const reversed = await start({ gatewayIndex: 1 }, () => {
        const inst = twoGateways();
        inst.gateways.reverse();
        return { data: [inst] };
      });
      expect(reversed.created).to.deep.equal(ordered.created);
      expect(reversed.extracted).to.deep.equal(ordered.extracted);
      expect(polled(reversed)).to.deep.equal(polled(ordered));
    });

    it('uses <installation>.<device> on a new instance when set in the settings', async () => {
      const adapter = await start({ gatewayIndex: 1, idLayout: 'legacy' });
      expect(polled(adapter)).to.deep.equal(['gA']);
      expect(adapter.created).to.deep.equal(['1:device', '1.0:device', '1.0.general:channel']);
      expect(layoutLines(adapter)).to.deep.equal(['info: Data point ids <installation>.<device>, set in the settings']);
    });

    it('uses the gateway serial on an instance used before when set in the settings and leaves the old objects alone', async () => {
      const adapter = await start({ gatewayIndex: 1, idLayout: 'serial', devicelist: 'none', deleteFiltered: true }, undefined, existing);
      // features of devices outside the allowlist are deleted below the serial path only
      expect(adapter.created.filter((id) => id.startsWith('1.0'))).to.deep.equal([]);
      expect(adapter.extracted.filter((id) => id.startsWith('1.0'))).to.deep.equal([]);
      expect(layoutLines(adapter)).to.deep.equal(['info: Data point ids <installation>.<gatewaySerial>.<device>, set in the settings']);

      const deleted = [];
      adapter.deleteObjects = async (path) => deleted.push(path);
      await adapter.updateDevices(true);
      expect(deleted).to.deep.equal(['1.gA.0.features', '1.gB.0.features']);
      expect(adapter.extracted.filter((id) => id.startsWith('1.0'))).to.deep.equal([]);
    });

    it('cleans up disabled features once only below the path the layout writes', async () => {
      const cleanup = async (idLayout) => {
        const adapter = setup(() => ({}));
        adapter.config = { idLayout };
        const deleted = [];
        Object.assign(adapter, {
          getAdapterObjectsAsync: async () => ({}),
          getStatesAsync: async () => ({
            'viessmannapi.0.1.0.features.room.isEnabled': { val: false },
            'viessmannapi.0.1.gA.0.features.heating.circuits.1.isEnabled': { val: false },
          }),
          deleteObjects: async (path) => deleted.push(path),
          connect: async () => {},
        });
        await adapter.onReady();
        return deleted;
      };
      expect(await cleanup('serial')).to.deep.equal(['1.gA.0.features.heating.circuits.1']);
      expect(await cleanup('legacy')).to.deep.equal(['1.0.features.room', '1.gA.0.features.heating.circuits.1']);
      expect(await cleanup('')).to.deep.equal(['1.0.features.room', '1.gA.0.features.heating.circuits.1']);
    });

    it('decides once the installations are known when the API failed at start, creating nothing before', async () => {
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
      adapter.config = { gatewayIndex: 1, idLayout: '' };
      adapter.created = [];
      adapter.setObjectNotExistsAsync = async (id) => adapter.created.push(id);
      const lookups = [];
      adapter.getObjectAsync = async (id) => (lookups.push(id), null);
      await adapter.updateDevices(true);
      expect(adapter.layout).to.equal('');
      expect(adapter.created).to.deep.equal([]);
      expect(lookups).to.deep.equal([]);

      fail = false;
      await adapter.updateDevices();
      expect(lookups).to.deep.equal(['1.0', '1.0.general', '1.0.features']);
      expect(adapter.layout).to.equal('serial');
      // stored: this run waits for the restart
      expect(adapter.created).to.deep.equal([]);
      expect(adapter.requests.filter((r) => r.url.includes('/features'))).to.deep.equal([]);
      expect(adapter.logs.filter((l) => l.includes('Data point ids'))).to.have.length(1);
      adapter.onUnload(() => {});
    });

    it('keeps the behaviour of a gateway selection with a legacy gateway on an instance used before', async () => {
      const config = { gatewayIndex: 1, gateways: ['1:gA', '1:gB'], legacyGateways: ['1:gB'] };
      const detected = await start(config, undefined, existing);
      const set = await start({ ...config, idLayout: 'legacy' });
      expect(detected.layout).to.equal('legacy');
      expect(polled(detected)).to.deep.equal(['gA', 'gB']);
      expect(detected.extracted).to.deep.equal(['1', '1.gA.0.general', '1.0.general', '1.gA.0.features', '1.0.features', '1.events']);
      expect(detected.created).to.deep.equal(set.created);
      expect(detected.requests).to.deep.equal(set.requests);
      const withoutLayout = (adapter) => adapter.logs.filter((l) => !l.includes('Data point ids'));
      expect(withoutLayout(detected)).to.deep.equal(withoutLayout(set));
    });

    it('never takes a gateway folder for a device, but any device at <installation>.<device>', async () => {
      // a gateway whose serial equals a device id of the installation
      const answer = answerOf(() => installation(1, [gateway('gA', ['0', 'gA'])]));
      const serialInstance = { 1: { type: 'device' }, '1.gA': { type: 'folder' }, '1.gA.0': { type: 'device' }, '1.gA.gA': { type: 'device' } };
      expect((await start({}, answer, serialInstance)).layout).to.equal('serial');
      expect((await start({}, answer, { '1.gA': { type: 'device' } })).layout).to.equal('legacy');
      // devices at <installation>.<device> the API does not deliver now (another installation) keep the previous ids
      expect((await start({}, answer, { 5: { type: 'device' }, '5.0': { type: 'device' } })).layout).to.equal('legacy');
      expect((await start({}, answer, { 5: { type: 'device' }, '5.gX': { type: 'folder' } })).layout).to.equal('serial');
    });

    it('reads the only gateway of a new instance when it is offline at start, logging its errors once per streak', async () => {
      let offline = true;
      const adapter = await start({ gatewayIndex: 1, idLayout: 'serial' }, () => {
        const inst = installation(1, [gateway('g1')]);
        inst.gateways[0].aggregatedStatus = 'Offline';
        return { data: [inst] };
      });
      expect(polled(adapter)).to.deep.equal(['g1']);
      expect(adapter.created).to.deep.equal(['1:device', '1.g1:folder', '1.g1.0:device', '1.g1.0.general:channel']);
      expect(adapter.logs.filter((l) => l.includes('offline'))).to.deep.equal([
        'info: Gateway 1:g1 is offline, read anyway: its values update once it answers',
      ]);
      // the gateway does not answer: once per streak at info level, also for 502
      adapter.requestClient = async (req) => {
        adapter.requests.push(req);
        if (offline) {
          throw httpError(req.url.includes('/devices/0/') && adapter.requests.length % 2 ? 502 : 400, { errorType: 'DEVICE_COMMUNICATION_ERROR' });
        }
        return { data: { data: [{ feature: 'heating.x' }, { feature: 'heating.y' }] } };
      };
      adapter.extracted = [];
      for (let poll = 0; poll < 4; poll++) {
        await adapter.updateDevices();
      }
      expect(polled(adapter)).to.have.length(5);
      const quiet = () => adapter.logs.filter((l) => !l.startsWith('debug') && !l.includes('Data point ids') && !l.includes('installation'));
      expect(quiet().filter((l) => l.startsWith('warn') || l.startsWith('error'))).to.deep.equal([]);
      expect(quiet().filter((l) => l.includes('Please check the connection'))).to.have.length(1);
      expect(adapter.extracted).to.deep.equal([]);
      // back online: the values arrive at the next poll, a new streak is logged again
      offline = false;
      await adapter.updateDevices();
      expect(adapter.extracted).to.deep.equal(['1.g1.0.features']);
      expect(adapter.logs.filter((l) => l.includes('answers again'))).to.deep.equal(['info: Gateway g1 answers again']);
      offline = true;
      await adapter.updateDevices();
      await adapter.updateDevices();
      expect(adapter.logs.filter((l) => l.includes('Please check the connection'))).to.have.length(2);
    });

    it('takes left-overs at <installation>.<x>.features or .general for the previous ids, not below a gateway folder', async () => {
      const answer = answerOf(() => installation(1, [gateway('gA')]));
      const custom = { common: { custom: { 'influxdb.0': { enabled: true } } }, type: 'state' };
      // device objects deleted, channels of a device the API delivers left
      expect((await start({}, answer, { '1.0.general': { type: 'channel' } })).layout).to.equal('legacy');
      expect((await start({}, answer, { '1.0.features': { type: 'channel' } })).layout).to.equal('legacy');
      // only a state with history settings left, also of a device or installation the API does not deliver now
      expect((await start({}, answer, { '1.0.features.heating.x.properties.value.value': custom })).layout).to.equal('legacy');
      expect((await start({}, answer, { '5.7.general.modelId': custom })).layout).to.equal('legacy');
      // the same below a gateway folder is the serial layout
      expect((await start({}, answer, { '1.gA.0.features.heating.x.properties.value.value': custom })).layout).to.equal('serial');
      expect((await start({}, answer, { '1.gA.general': { type: 'channel' } })).layout).to.equal('serial');
      expect((await start({}, answer, { '1.events.0.x': custom })).layout).to.equal('serial');
    });

    it('stores the detected layout once, stops that run and uses the layout from the restart on without detecting again', async () => {
      const first = await start({ gatewayIndex: 1, idLayout: '' }, undefined, existing);
      const stored = first.firstRun;
      expect(stored.instanceWrites).to.deep.equal([['system.adapter.viessmannapi.0', { native: { idLayout: 'legacy' } }]]);
      // the storing run requests nothing after the installations and creates nothing until js-controller restarts it
      expect(stored.requests.map((r) => r.url)).to.deep.equal([
        'https://api.viessmann-climatesolutions.com/iot/v2/equipment/installations?includeGateways=true',
      ]);
      expect(stored.created).to.deep.equal([]);
      expect(stored.extracted).to.deep.equal([]);
      expect(first.instanceWrites).to.equal(undefined);
      expect(layoutLines(first)).to.deep.equal(['info: Data point ids <installation>.<device>, set in the settings']);

      const lookups = [];
      const next = setup((req) => (req.url.includes('/equipment/installations') ? { data: [twoGateways()] } : { data: [] }));
      next.config = { gatewayIndex: 1, idLayout: stored.instanceWrites[0][1].native.idLayout };
      next.created = [];
      next.setObjectNotExistsAsync = async (id, obj) => next.created.push(id + ':' + obj.type);
      next.extracted = [];
      next.extractKeys = (_adapter, path) => next.extracted.push(path);
      next.getObjectAsync = async (id) => (lookups.push(id), null);
      next.getObjectViewAsync = async (_design, type) => (lookups.push(type), { rows: [] });
      await next.updateDevices(true);
      await next.getEvents();
      // all device objects deleted meanwhile: the stored ids stay
      expect(lookups).to.deep.equal([]);
      expect(next.instanceWrites).to.equal(undefined);
      expect(next.layout).to.equal('legacy');
      expect(next.created).to.deep.equal(first.created);
      expect(next.extracted).to.deep.equal(first.extracted.slice(0, next.extracted.length));
      expect(next.requests).to.deep.equal(first.requests.slice(0, next.requests.length));
      expect(layoutLines(next)).to.deep.equal(['info: Data point ids <installation>.<device>, set in the settings']);
    });

    it('waits for the restart after storing the detected layout, goes on when it is set or cannot be stored', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        const connect = async (idLayout, storeFails) => {
          const adapter = setup((req) => {
            if (req.url.endsWith('/authorize')) {
              throw Object.assign(new Error('ECONNREFUSED'), { request: { _currentUrl: 'http://localhost:4200/?code=c' } });
            }
            if (req.url.endsWith('/token')) {
              return { access_token: 'a', refresh_token: 'r', expires_in: 3600 };
            }
            return { data: req.url.includes('/equipment/installations') ? [installation(1, [gateway('g1')])] : [] };
          });
          adapter.config = { gatewayIndex: 1, interval: 5, eventInterval: 300, idLayout };
          adapter.created = [];
          adapter.setObjectNotExistsAsync = async (id) => adapter.created.push(id);
          if (storeFails) {
            adapter.extendForeignObjectAsync = async () => {
              throw new Error('permission denied');
            };
          }
          await adapter.connect();
          return adapter;
        };
        const api = (adapter) => adapter.requests.map((r) => r.url.split('?')[0].split('/').pop());

        const stored = await connect('');
        expect(stored.instanceWrites).to.have.length(1);
        expect(api(stored)).to.deep.equal(['authorize', 'token', 'installations']);
        expect(stored.created).to.deep.equal([]);
        // only the fallback in case js-controller does not restart the instance
        expect(clock.countTimers()).to.equal(1);
        await stored.onStateChange('viessmannapi.0.1.g1.0.features.x.commands.c.setValue', { val: 1, ack: false });
        expect(api(stored)).to.have.length(3);
        await clock.tickAsync(60 * 1000);
        expect(stored.restarted).to.equal(true);
        expect(api(stored)).to.have.length(3);
        expect(clock.countTimers()).to.equal(0);
        // stopped by js-controller before the fallback: nothing left running
        const stopped = await connect('');
        stopped.onUnload(() => {});
        expect(clock.countTimers()).to.equal(0);
        await clock.tickAsync(60 * 1000);
        expect(stopped.restarted).to.equal(undefined);

        for (const [idLayout, storeFails, writes] of [
          ['', true, undefined],
          ['serial', false, undefined],
        ]) {
          const adapter = await connect(idLayout, storeFails);
          expect(adapter.instanceWrites).to.equal(writes);
          expect(api(adapter)).to.deep.equal(['authorize', 'token', 'installations', 'features', 'events']);
          expect(adapter.created).to.deep.equal(['1', '1.g1', '1.g1.0', '1.g1.0.general']);
          // polls, events and token refresh
          expect(clock.countTimers()).to.equal(3);
          adapter.onUnload(() => {});
          expect(clock.countTimers()).to.equal(0);
        }
      } finally {
        clock.restore();
      }
    });

    it('goes on with the detected layout and warns once when the settings cannot be stored', async () => {
      const adapter = setup((req) => (req.url.includes('/equipment/installations') ? { data: [installation(1, [gateway('g1')])] } : { data: [] }));
      adapter.config = { gatewayIndex: 1, idLayout: '' };
      let writes = 0;
      adapter.extendForeignObjectAsync = async () => {
        writes++;
        throw new Error('permission denied');
      };
      await adapter.updateDevices(true);
      await adapter.updateDevices();
      await adapter.updateDevices();
      expect(writes).to.equal(1);
      expect(adapter.layout).to.equal('serial');
      expect(adapter.requests.filter((r) => r.url.includes('/features'))).to.have.length(3);
      expect(adapter.logs.filter((l) => l.startsWith('warn') || l.includes('Data point ids'))).to.deep.equal([
        'info: Data point ids <installation>.<gatewaySerial>.<device>, detected',
        'warn: Could not store the data point ids in the settings, they are detected again at the next start: Error: permission denied',
      ]);
    });

    it('sends a command of a device below a serial to that gateway', async () => {
      const adapter = await start({});
      const uri = 'https://api.viessmann-climatesolutions.com/iot/v2/features/installations/1/gateways/gB/devices/0/features/heating.dhw.temperature.main/commands/setTargetTemperature';
      const path = '1.gB.0.features.heating.dhw.temperature.main.commands.setTargetTemperature';
      adapter.objects[path + '.setValue'] = { common: { param: 'temperature' } };
      adapter.states[path + '.uri'] = { val: uri };
      await adapter.onStateChange('viessmannapi.0.' + path + '.setValue', { val: 50, ack: false });
      clearTimeout(adapter.refreshTimeout);
      expect(adapter.requests.filter((r) => r.method === 'post').map((r) => [r.url, r.data])).to.deep.equal([[uri, { temperature: 50 }]]);
    });
  });

  describe('rate limit', () => {
    const features = (r) => r.method === 'get' && r.url.includes('/features');

    it('pauses polling, events and commands until limitReset after a 429', async () => {
      const limitReset = Date.now() + 60 * 60 * 1000;
      const adapter = setup((req) => {
        if (req.url.includes('/equipment/installations')) {
          return { data: [installation(1, [gateway('g1', ['0', '1'])])] };
        }
        throw httpError(429, { errorType: 'RATE_LIMIT_EXCEEDED', extendedPayload: { limitReset } });
      });
      adapter.config = { gatewayIndex: 1, idLayout: 'serial' };
      await adapter.updateDevices(true);
      // the second device is not requested after the 429 of the first
      expect(adapter.requests.filter(features)).to.have.length(1);
      expect(adapter.rateLimitUntil).to.equal(limitReset);

      const count = adapter.requests.length;
      await adapter.updateDevices();
      await adapter.getEvents();
      adapter.objects['1.0.features.x.commands.c.setValue'] = { common: { param: 'value' } };
      adapter.states['1.0.features.x.commands.c.uri'] = { val: 'https://api.viessmann-climatesolutions.com/iot/v2/features/x/commands/c' };
      await adapter.onStateChange('viessmannapi.0.1.0.features.x.commands.c.setValue', { val: 1, ack: false });
      expect(adapter.requests).to.have.length(count);
    });

    it('refreshes once after several commands in a row', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const adapter = setup(() => ({ data: [] }));
        adapter.installationArray = [installation(1, [gateway('g1')])];
        adapter.gateWayIndexOject = { 1: 1 };
        adapter.objects['1.0.features.x.commands.c.setValue'] = { common: { param: 'value' } };
        adapter.states['1.0.features.x.commands.c.uri'] = { val: 'https://api.viessmann-climatesolutions.com/iot/v2/features/x/commands/c' };
        for (const val of [1, 2, 3]) {
          await adapter.onStateChange('viessmannapi.0.1.0.features.x.commands.c.setValue', { val, ack: false });
        }
        await clock.tickAsync(10 * 1000);
        expect(adapter.requests.filter((r) => r.method === 'post')).to.have.length(3);
        expect(adapter.requests.filter(features)).to.have.length(1);
      } finally {
        clock.restore();
      }
    });
  });

  describe('devices and states read at start only', () => {
    it('refreshes the installation states with the same ids as at start', async () => {
      // a fresh answer per request, as the adapter changes the objects it receives
      const answer = () => {
        const inst = installation(1, [gateway('gOff'), gateway('gOn')]);
        inst.gateways[0].aggregatedStatus = 'Offline';
        return { data: [inst, installation(2, [gateway('gNew')])] };
      };
      let data = answer();
      const adapter = setup(() => data);
      adapter.config = { gatewayIndex: 1, idLayout: 'legacy' };
      const extracted = [];
      adapter.extractKeys = (_adapter, path, element) => {
        if (!path.includes('.')) {
          extracted.push([path, JSON.stringify(element)]);
        }
      };
      await adapter.getDeviceIds();
      const atStart = extracted.splice(0);
      const known = adapter.installationArray;

      // installation 3 is unknown: it is not touched until the next start
      data = { data: [answer().data[0], installation(3, [gateway('gNew')])] };
      await adapter.getDeviceIds(true);
      expect(extracted).to.deep.equal(atStart.filter(([path]) => path === '1'));
      expect(JSON.parse(extracted[0][1]).gateways.map((g) => g.serial)).to.deep.equal(['gOn']);
      expect(adapter.installationArray).to.equal(known);
    });

    it('shows a gateway that went offline after start as offline under the same id', async () => {
      let data = { data: [installation(1, [gateway('gA'), gateway('gB')])] };
      const adapter = setup(() => data);
      adapter.config = { gatewayIndex: 1, idLayout: 'serial' };
      const extracted = [];
      adapter.extractKeys = (_adapter, path, element) => path === '1' && extracted.push(element.gateways.map((g) => g.serial + ':' + g.aggregatedStatus));
      await adapter.getDeviceIds();
      data = { data: [installation(1, [gateway('gB'), gateway('gA')])] };
      data.data[0].gateways[1].aggregatedStatus = 'Offline';
      await adapter.getDeviceIds(true);
      expect(extracted).to.deep.equal([
        ['gA:WorksProperly', 'gB:WorksProperly'],
        ['gA:Offline', 'gB:WorksProperly'],
      ]);
    });

    it('logs nothing above debug for an empty answer or a 401 of the refresh', async () => {
      let answer = () => ({ data: [] });
      const adapter = setup(() => answer());
      adapter.installationArray = [installation(1, [gateway('g1')])];
      await adapter.getDeviceIds(true);
      answer = () => {
        throw httpError(401);
      };
      await adapter.getDeviceIds(true);
      expect(adapter.installationRetryAt).to.equal(0);
      expect(adapter.logs.filter((l) => !l.startsWith('debug'))).to.deep.equal([]);
    });

    it('counts all regular requests per day', async () => {
      const adapter = setup(() => ({}));
      adapter.installationArray = [installation(1, [gateway('g1', ['0', '1'])])];
      adapter.gateWayIndexOject = { 1: 1 };
      adapter.config = { interval: 1, devicelist: '0', disableEvents: true };
      expect(adapter.regularRequestsPerDay()).to.equal(1440 + 24);
      adapter.config = { interval: 1.25, devicelist: '0', eventInterval: 5 };
      expect(adapter.regularRequestsPerDay()).to.equal(1152 + 288 + 24);
      adapter.config = { interval: 5, eventInterval: 300 };
      expect(adapter.regularRequestsPerDay()).to.equal(576 + 4.8 + 24);
    });

    it('warns once at start when the regular requests exceed the daily limit, silent at or below it', async () => {
      const start = async (config, gateways) => {
        const adapter = setup((req) => (req.url.includes('/equipment/installations') ? { data: [installation(1, gateways)] } : { data: [] }));
        adapter.config = config;
        await adapter.updateDevices(true);
        await adapter.updateDevices();
        return adapter.logs.filter((l) => l.startsWith('warn'));
      };
      // 2 gateways, 3 devices, every 2 min: 3 * 720 + 4.8 events + 24
      expect(await start({ interval: 2, eventInterval: 300, idLayout: 'serial' }, [gateway('gA', ['0', '1']), gateway('gB')])).to.deep.equal([
        'warn: 3 devices polled every 2 min: about 2189 requests per day, more than the 1450 the Viessmann API allows. ' +
          'Please set a longer interval or read fewer gateways or devices',
      ]);
      // upstream defaults: one device every 5 min
      expect(await start({ gatewayIndex: 1, interval: 5, eventInterval: 300, idLayout: 'legacy' }, [gateway('g1')])).to.deep.equal([]);
      // a gateway device is read at start only and does not count
      const gw = gateway('g1', ['0', 'gateway']);
      gw.devices[1].roles = ['type:gateway;VitoconnectOpto1'];
      expect(await start({ gatewayIndex: 1, interval: 1, disableEvents: true, devicelist: '', idLayout: 'legacy' }, [gw])).to.have.length(1);

      const edge = setup(() => ({}));
      edge.installationArray = [installation(1, [gateway('g1')])];
      for (const [perDay, warned] of [[1450, 0], [1450.01, 1]]) {
        edge.budgetChecked = false;
        edge.logs = [];
        edge.regularRequestsPerDay = () => perDay;
        edge.polledDeviceCount = () => 1;
        edge.config = { interval: 1 };
        edge.checkRequestBudget();
        edge.checkRequestBudget();
        expect(edge.logs.filter((l) => l.startsWith('warn'))).to.have.length(warned);
      }
    });

    it('refreshes the installation states hourly only within the request budget', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        for (const [interval, eventInterval, disableEvents, expected] of [
          [5, 300, true, 2],
          [1, 300, true, 1],
          [1.25, 5, false, 1],
        ]) {
          const adapter = setup((req) => {
            if (req.url.endsWith('/authorize')) {
              throw Object.assign(new Error('ECONNREFUSED'), { request: { _currentUrl: 'http://localhost:4200/?code=c' } });
            }
            if (req.url.endsWith('/token')) {
              return { access_token: 'a', refresh_token: 'r', expires_in: 3600 };
            }
            if (req.url.includes('/equipment/installations')) {
              return { data: [installation(1, [gateway('g1')])] };
            }
            return { data: [] };
          });
          adapter.config = { gatewayIndex: 1, interval, eventInterval, disableEvents, idLayout: 'serial' };
          await adapter.connect();
          await clock.tickAsync(60 * 60 * 1000);
          adapter.onUnload(() => {});
          expect(adapter.requests.filter((r) => r.url.includes('/equipment/installations'))).to.have.length(expected);
        }
      } finally {
        clock.restore();
      }
    });

    it('tells at start which devices are not polled', async () => {
      const adapter = setup((req) => {
        if (req.url.includes('/equipment/installations')) {
          const gw = gateway('g1', ['gateway']);
          gw.devices[0].roles = ['type:gateway;VitoconnectOpto1'];
          return { data: [installation(1, [gw])] };
        }
        return { data: [] };
      });
      adapter.config = { gatewayIndex: 1, idLayout: 'serial' };
      await adapter.updateDevices(true);
      expect(adapter.logs.filter((l) => l.startsWith('info: Device gateway'))).to.have.length(1);
      await adapter.updateDevices();
      expect(adapter.requests.filter((r) => r.url.includes('/features'))).to.have.length(1);
    });
  });

  describe('request without an answer', () => {
    const polling = (handler) => {
      const adapter = setup(handler);
      adapter.config = { gatewayIndex: 1 };
      adapter.installationArray = [installation(1, [gateway('g1')])];
      adapter.gateWayIndexOject = { 1: 1 };
      return adapter;
    };
    const noErrors = (adapter) => expect(adapter.logs.filter((l) => l.startsWith('error'))).to.deep.equal([]);

    it('logs one info line for a feature poll that timed out', async () => {
      const adapter = polling(() => {
        throw timeoutError();
      });
      await adapter.updateDevices();
      noErrors(adapter);
      expect(adapter.logs.filter((l) => l.startsWith('info'))).to.deep.equal([
        'info: Viessmann API did not answer 1.0.features (timeout of 30000ms exceeded), next try at the next poll',
      ]);
    });

    it('logs one info line for events that timed out', async () => {
      const adapter = polling(() => {
        throw timeoutError();
      });
      await adapter.getEvents();
      noErrors(adapter);
      expect(adapter.logs.filter((l) => l.startsWith('info'))).to.have.length(1);
    });

    it('still logs an error thrown while processing the answer', async () => {
      const adapter = polling(() => ({ data: [] }));
      adapter.extractKeys = () => {
        throw new TypeError('boom');
      };
      await adapter.updateDevices();
      expect(adapter.logs.filter((l) => l.startsWith('error'))).to.include('error: TypeError: boom');
    });

    it('keeps info.connection when the hourly status refresh timed out', async () => {
      const adapter = polling(() => {
        throw timeoutError();
      });
      adapter.states['info.connection'] = { val: true, ack: true };
      await adapter.getDeviceIds(true);
      noErrors(adapter);
      expect(adapter.logs.filter((l) => l.startsWith('info'))).to.have.length(1);
      expect(adapter.states['info.connection'].val).to.equal(true);
    });
  });

  describe('one-time cleanup of disabled features', () => {
    it('keeps objects with custom settings', async () => {
      const adapter = setup(() => ({}));
      const ns = 'viessmannapi.0.1.0.features.room';
      const objects = {
        [ns]: { type: 'channel' },
        [ns + '.isEnabled']: { type: 'state' },
        [ns + '.properties.value.value']: { type: 'state', common: { custom: { 'influxdb.0': { enabled: true } } } },
      };
      const deleted = [];
      Object.assign(adapter, {
        getAdapterObjectsAsync: async () => ({}),
        getStatesAsync: async () => ({ [ns + '.isEnabled']: { val: false } }),
        getObjectListAsync: async () => ({ rows: Object.keys(objects).map((id) => ({ id, value: objects[id] })) }),
        delForeignObjectAsync: async (id) => deleted.push(id),
        connect: async () => {},
      });
      await adapter.onReady();
      expect(deleted).to.deep.equal([ns + '.isEnabled']);
      expect(adapter.states['info.disabledCleanupDone'].val).to.equal(true);
    });

    it('limits the intervals to what fits into a timer', async () => {
      const adapter = setup(() => ({}));
      adapter.config = { interval: 99999, eventInterval: 0.1 };
      Object.assign(adapter, { getAdapterObjectsAsync: async () => ({}), getStatesAsync: async () => ({}), connect: async () => {} });
      await adapter.onReady();
      expect(adapter.config).to.include({ interval: 1440, eventInterval: 0.5 });
    });
  });

  describe('commands', () => {
    const id = 'viessmannapi.0.1.0.features.x.commands.c.setValue';
    const command = (answer, uri = 'https://api.viessmann-climatesolutions.com/iot/v2/features/x/commands/c') => {
      const adapter = setup(answer);
      adapter.objects['1.0.features.x.commands.c.setValue'] = { common: { param: 'value' } };
      adapter.states['1.0.features.x.commands.c.uri'] = { val: uri };
      return adapter;
    };
    const send = async (adapter) => {
      adapter.states[id] = { val: 5, ack: false };
      await adapter.onStateChange(id, { val: 5, ack: false });
      clearTimeout(adapter.refreshTimeout);
    };

    it('acknowledges setValue when the API executed the command', async () => {
      for (const success of [true, 'True', undefined]) {
        const adapter = command(() => ({ data: { success, message: null, reason: null } }));
        await send(adapter);
        expect(adapter.states[id]).to.deep.equal({ val: 5, ack: true });
      }
    });

    it('leaves setValue unacknowledged when the command failed', async () => {
      for (const success of [false, 'false', 'False']) {
        const rejected = command(() => ({ data: { success, reason: 'COMMAND_EXECUTION_FAILED' } }));
        await send(rejected);
        expect(rejected.states[id]).to.deep.equal({ val: 5, ack: false });
      }
      const failed = command(() => {
        throw httpError(400, { message: 'bad value' });
      });
      await send(failed);
      expect(failed.states[id]).to.deep.equal({ val: 5, ack: false });
    });

    it('does not acknowledge an older command over a newer value', async () => {
      let answer21 = () => {};
      const adapter = command(() => new Promise((resolve) => (answer21 = resolve)));
      adapter.states[id] = { val: 21, ack: false };
      const sending = adapter.onStateChange(id, { val: 21, ack: false });
      adapter.states[id] = { val: 22, ack: false };
      await new Promise((resolve) => setImmediate(resolve));
      answer21({ data: { success: 'True' } });
      await sending;
      clearTimeout(adapter.refreshTimeout);
      expect(adapter.states[id]).to.deep.equal({ val: 22, ack: false });
    });

    it('sends no command to a host other than the Viessmann API', async () => {
      for (const uri of ['https://api.viessmann-climatesolutions.com.example.org/x', 'http://api.viessmann-climatesolutions.com/x', 'not a url']) {
        const adapter = command(() => ({}), uri);
        await send(adapter);
        expect(adapter.requests).to.have.length(0);
      }
      const former = command(() => ({}), 'https://api.viessmann.com/iot/v2/features/x/commands/c');
      await send(former);
      expect(former.requests).to.have.length(1);
    });
  });

  describe('response with a single element', () => {
    const feature = { feature: 'device.serial', isEnabled: true, properties: { value: { type: 'string', value: 'ABC' } }, commands: {} };
    const poll = async (answer, config = {}) => {
      const adapter = setup(() => answer);
      adapter.installationArray = [installation(1, [gateway('g1')])];
      adapter.gateWayIndexOject = { 1: 1 };
      adapter.config = config;
      const extracted = [];
      adapter.extractKeys = (_adapter, path, element, preferedArrayName) => extracted.push([path, element, preferedArrayName]);
      await adapter.updateDevices();
      return extracted;
    };

    it('stores a single feature under its name', async () => {
      expect(await poll({ data: [feature] })).to.deep.equal([['1.0.features', [feature], 'feature']]);
    });

    it('drops a single blocked feature', async () => {
      expect(await poll({ data: [feature] }, { featureBlocklist: 'device.*' })).to.deep.equal([['1.0.features', [], 'feature']]);
    });

    it('still unwraps a single element that is no feature', async () => {
      expect(await poll({ data: [{ value: 1 }] })).to.deep.equal([['1.0.features', { value: 1 }, 'feature']]);
    });
  });
});
