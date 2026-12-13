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
      adapter.config = { gatewayIndex: 2 };
      await adapter.updateDevices(true);
      const polled = adapter.requests.filter((r) => r.url.includes('/features')).map((r) => r.url.match(/installations\/(\d+\/gateways\/\w+)/)[1]);
      expect(polled).to.deep.equal(['111/gateways/gA', '222/gateways/gB2']);
    });
  });

  describe('all gateways of an installation', () => {
    // two gateways with a device 0 each, like a Vitoconnect and a TCU (#53)
    const twoGateways = () => {
      const inst = installation(1, [gateway('gA'), gateway('gB')]);
      inst.gateways[0].gatewayType = 'VitoconnectOpto2';
      inst.gateways[1].gatewayType = 'TCU101';
      return inst;
    };
    const start = async (config, answer = () => ({ data: [twoGateways()] })) => {
      const adapter = setup((req) => (req.url.includes('/equipment/installations') ? answer() : { data: [] }));
      adapter.config = config;
      adapter.created = [];
      adapter.setObjectNotExistsAsync = async (id, obj) => adapter.created.push(id + ':' + obj.type);
      adapter.extracted = [];
      adapter.extractKeys = (_adapter, path) => adapter.extracted.push(path);
      await adapter.updateDevices(true);
      return adapter;
    };
    const polled = (adapter) => adapter.requests.filter((r) => r.url.includes('/features')).map((r) => r.url);
    const featureUrl = (serial) =>
      `https://api.viessmann-climatesolutions.com/iot/v2/features/installations/1/gateways/${serial}/devices/0/features?skipDisabled=true`;

    it('reads only the gateway at gatewayIndex by default, with the same requests, ids and logs as before', async () => {
      const before = await start({ gatewayIndex: 1 });
      const off = await start({ gatewayIndex: 1, allGateways: false });
      expect(polled(before)).to.deep.equal([featureUrl('gA')]);
      expect(before.created).to.deep.equal(['1:device', '1.0:device', '1.0.general:channel']);
      expect(before.extracted).to.deep.equal(['1', '1.0.general', '1.0.features']);
      expect(off.requests).to.deep.equal(before.requests);
      expect(off.created).to.deep.equal(before.created);
      expect(off.extracted).to.deep.equal(before.extracted);
      expect(off.logs).to.deep.equal(before.logs);
    });

    it('reads every online gateway, the other ones below their serial', async () => {
      const adapter = await start({ gatewayIndex: 1, allGateways: true });
      expect(polled(adapter)).to.deep.equal([featureUrl('gA'), featureUrl('gB')]);
      expect(adapter.created).to.deep.equal([
        '1:device',
        '1.0:device',
        '1.0.general:channel',
        '1.gB:folder',
        '1.gB.0:device',
        '1.gB.0.general:channel',
      ]);
      expect(adapter.extracted).to.deep.equal(['1', '1.0.general', '1.gB.0.general', '1.0.features', '1.gB.0.features']);
      expect(adapter.logs.filter((l) => l.startsWith('warn'))).to.deep.equal([]);

      // gatewayIndex keeps choosing the gateway whose devices stay at <installation>.<device>
      const second = await start({ gatewayIndex: 2, allGateways: true });
      expect(second.extracted).to.deep.equal(['1', '1.0.general', '1.gA.0.general', '1.0.features', '1.gA.0.features']);
      expect(polled(second)).to.deep.equal([featureUrl('gB'), featureUrl('gA')]);
    });

    it('leaves out offline gateways', async () => {
      const adapter = await start({ gatewayIndex: 1, allGateways: true }, () => {
        const inst = twoGateways();
        inst.gateways.splice(1, 0, gateway('gOff'));
        inst.gateways[1].aggregatedStatus = 'Offline';
        return { data: [inst] };
      });
      expect(polled(adapter)).to.deep.equal([featureUrl('gA'), featureUrl('gB')]);
      expect(adapter.created.filter((id) => id.includes('gOff'))).to.deep.equal([]);
    });

    it('sends a command of a device of another gateway to that gateway', async () => {
      const adapter = await start({ gatewayIndex: 1, allGateways: true });
      const uri = featureUrl('gB').split('?')[0] + '/heating.dhw.temperature.main/commands/setTargetTemperature';
      const id = 'viessmannapi.0.1.gB.0.features.heating.dhw.temperature.main.commands.setTargetTemperature.setValue';
      adapter.objects['1.gB.0.features.heating.dhw.temperature.main.commands.setTargetTemperature.setValue'] = { common: { param: 'temperature' } };
      adapter.states['1.gB.0.features.heating.dhw.temperature.main.commands.setTargetTemperature.uri'] = { val: uri };
      await adapter.onStateChange(id, { val: 50, ack: false });
      clearTimeout(adapter.refreshTimeout);
      expect(adapter.requests.filter((r) => r.method === 'post').map((r) => [r.url, r.data])).to.deep.equal([[uri, { temperature: 50 }]]);
    });

    it('counts the devices of all read gateways in the request budget', async () => {
      const adapter = await start({ gatewayIndex: 1, allGateways: true, interval: 2, disableEvents: true });
      expect(adapter.regularRequestsPerDay()).to.equal(2 * 720 + 24);
      adapter.config.allGateways = false;
      expect(adapter.regularRequestsPerDay()).to.equal(720 + 24);
    });

    it('requests no further gateway after a 429', async () => {
      const adapter = setup((req) => {
        if (req.url.includes('/equipment/installations')) {
          return { data: [twoGateways()] };
        }
        throw httpError(429, { errorType: 'RATE_LIMIT_EXCEEDED', extendedPayload: { limitReset: Date.now() + 60 * 60 * 1000 } });
      });
      adapter.config = { gatewayIndex: 1, allGateways: true };
      await adapter.updateDevices(true);
      expect(polled(adapter)).to.deep.equal([featureUrl('gA')]);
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
      adapter.config = { gatewayIndex: 1 };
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
      adapter.config = { gatewayIndex: 1 };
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
      adapter.config = { gatewayIndex: 1 };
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
          adapter.config = { gatewayIndex: 1, interval, eventInterval, disableEvents };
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
      adapter.config = { gatewayIndex: 1 };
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
