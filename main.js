'use strict';

/*
 * Created with @iobroker/create-adapter v1.34.1
 *
 * Domain Migration Update (July 2025):
 * Updated all Viessmann API endpoints from viessmann.com to viessmann-climatesolutions.com
 * as per official Viessmann notification for modernization of their services.
 *
 * API v2 Migration Update (December 2025):
 * Updated /iot/v1/equipment/installations endpoint to /iot/v2/equipment/installations
 * The v1 endpoint was deprecated and removed on 2025-12-15 (HTTP 410 Gone)
 *
 * Feature Name Changes (April 2025):
 * The adapter dynamically processes all features from the API without hardcoded feature names.
 * Therefore, all feature naming changes (e.g., hotWaterStorage -> dhwCylinder, heating.buffer -> heating.bufferCylinder,
 * heating.fuelcell -> fuelCell, heating.scop -> heating.spf, ventilation.operating.programs -> ventilation.quickmodes/levels)
 * are automatically reflected as the API returns the updated feature names.
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
const utils = require('@iobroker/adapter-core');
const axios = require('axios');
const crypto = require('node:crypto');
const qs = require('qs');
const { extractKeys } = require('./lib/extractKeys');
const { buildCommandData } = require('./lib/commandValue');
const { rateLimitReset } = require('./lib/rateLimit');

// Keys of a feature that only describe it and never carry a value (see option "skipMetadata")
const FEATURE_META_KEYS = ['feature', 'gatewayId', 'deviceId', 'apiVersion', 'isEnabled', 'isReady', 'uri'];
// Hosts a command uri may point to, so the bearer token never goes elsewhere (api.viessmann.com is the former domain)
const API_HOSTS = ['api.viessmann-climatesolutions.com', 'api.viessmann.com'];
// Keys a feature object uses for its own data. Anything else below a feature channel belongs to a nested feature.
const FEATURE_OWN_KEYS = [...FEATURE_META_KEYS, 'timestamp', 'properties', 'commands', 'deprecated', 'components'];

class Viessmannapi extends utils.Adapter {
  /**
   * @param {Partial<utils.AdapterOptions>} [options={}]
   */
  constructor(options) {
    super({
      ...options,
      name: 'viessmannapi',
    });
    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('unload', this.onUnload.bind(this));
    this.on('message', this.onMessage.bind(this));
    // installations to poll: the ones selected in the settings (all if none is selected)
    this.installationArray = [];
    // all installations the API delivered, with offline gateways, for the lists in the settings
    this.knownInstallations = [];
    this.userAgent = 'ioBroker 2.0.4';
    this.requestClient = axios.create({ timeout: 30 * 1000 });
    this.updateInterval = null;
    this.eventInterval = null;
    this.reLoginTimeout = null;
    this.refreshTokenTimeout = null;
    this.extractKeys = extractKeys;
    this.idArray = [];
    this.session = {};
    this.rangeMapSupport = {};
    this.gateWayIndexOject = {};
    // id layout of the instance, decided once per start before the first device object (see decideLayout):
    // 'legacy' = <installation>.<device>, 'serial' = <installation>.<gatewaySerial>.<device>
    this.layout = '';
    // serials of the gateways whose features request failed as unreachable, logged once per streak
    this.unreachableGateways = {};
    // serials of the gateways extracted at start, per installation
    this.gatewaySerials = {};
    // an empty installation list is fetched again from this time (ms) on
    this.installationRetryAt = 0;
    this.eventsInitialized = false;
    // API requests pause until this time (ms) after a 429
    this.rateLimitUntil = 0;
    this.unloaded = false;
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady() {
    // Reset the connection indicator during startup
    this.setState('info.connection', false, true);
    if (this.config.interval < 0.5) {
      this.log.info('Set interval to minimum 0.5');
      this.config.interval = 0.5;
    }
    if (this.config.eventInterval < 0.5) {
      this.log.info('Set interval to minimum 0.5');
      this.config.eventInterval = 0.5;
    }
    // longer delays do not fit into a timer (32 bit): once a day is the maximum
    for (const key of ['interval', 'eventInterval']) {
      if (this.config[key] > 1440) {
        this.log.info('Set ' + key + ' to maximum 1440');
        this.config[key] = 1440;
      }
    }

    this.subscribeStates('*');

    const adapterObjects = await this.getAdapterObjectsAsync();
    const deleted = {};
    for (const id of Object.keys(adapterObjects)) {
      if (id.includes('.device.messages.logbook')) {
        const basePath = id.split('.device.messages.logbook')[0] + '.device.messages.logbook';
        if (!deleted[basePath]) {
          this.log.info('Deleting logbook objects: ' + basePath);
          await this.delObjectAsync(basePath, { recursive: true });
          deleted[basePath] = true;
        }
      }
    }

    // One-time cleanup of all disabled features (isEnabled === false), e.g. unused RoomControl rooms.
    // Read-only marker: unset/false => run once, then set true. true => skip.
    await this.setObjectNotExistsAsync('info.disabledCleanupDone', {
      type: 'state',
      common: {
        name: 'Disabled features (isEnabled=false) cleaned up once',
        role: 'indicator',
        type: 'boolean',
        write: false,
        read: true,
        def: false,
      },
      native: {},
    });
    const disabledCleanupState = await this.getStateAsync('info.disabledCleanupDone');
    if (!disabledCleanupState || !disabledCleanupState.val) {
      const enabledStates = await this.getStatesAsync('*.features.*.isEnabled');
      let removed = 0;
      for (const id of Object.keys(enabledStates)) {
        const relativeId = id.substring(this.namespace.length + 1);
        if (!this.isInstallationSelected(relativeId.split('.')[0])) {
          continue;
        }
        // ids with gateway serial set in the settings: the devices at <installation>.<device> are not touched
        if (this.config.idLayout === 'serial' && relativeId.split('.features.')[0].split('.').length < 3) {
          continue;
        }
        if (enabledStates[id] && enabledStates[id].val === false && id.includes('.features.')) {
          // id looks like <namespace>.<inst>.<device>.features.<feature>.isEnabled
          // delete the feature channel (parent of the isEnabled state)
          const featurePath = id.substring(this.namespace.length + 1, id.lastIndexOf('.isEnabled'));
          this.log.debug('Deleting disabled feature: ' + featurePath);
          // keeps objects with custom settings (e.g. history)
          await this.deleteObjects(featurePath);
          removed++;
        }
      }
      this.log.info(`Disabled feature cleanup removed ${removed} features`);
      await this.setStateAsync('info.disabledCleanupDone', true, true);
    }

    await this.connect();
  }
  /**
   * Logs in and starts polling. A failed login is retried, see retryLogin.
   */
  async connect() {
    const loggedIn = await this.login();
    // stopped while waiting for the answer: start no timers
    if (this.unloaded) {
      return;
    }
    if (!loggedIn) {
      this.retryLogin(() => this.connect());
      return;
    }
    // updateDevices fetches the installations first
    await this.updateDevices(true);
    if (this.unloaded) {
      return;
    }
    await this.initEvents();
    if (this.unloaded) {
      return;
    }
    // the hourly refresh of the installation states must not push a setup at the edge over the daily limit of 1450
    const statusRefreshFits = () => this.regularRequestsPerDay() <= 1400;
    if (!statusRefreshFits()) {
      this.log.debug(
        `About ${Math.round(this.regularRequestsPerDay())} requests per day: installation states are read at start only`,
      );
    }
    let polls = 0;
    this.updateInterval = this.setInterval(async () => {
      // states of the installations such as aggregatedStatus (#51): one request about once an hour
      const due = ++polls % Math.max(1, Math.round(60 / this.config.interval)) === 0;
      if (due && this.installationArray.length > 0 && statusRefreshFits()) {
        await this.getDeviceIds(true);
      }
      await this.updateDevices();
      // the installations may only be known since this poll
      await this.initEvents();
    }, this.config.interval * 60 * 1000);

    if (!this.config.disableEvents) {
      this.eventInterval = this.setInterval(async () => {
        await this.getEvents();
      }, this.config.eventInterval * 60 * 1000);
    }

    // without a usable expires_in the interval would be NaN and fire continuously
    const expiresIn = Number(this.session.expires_in) > 100 ? Math.min(Number(this.session.expires_in), 86400) : 3600;
    this.refreshTokenInterval = this.setInterval(() => {
      this.refreshToken();
    }, (expiresIn - 100) * 1000);
  }
  /**
   * Once, as soon as the installations are known: reads the events, or removes their objects when events are disabled
   */
  async initEvents() {
    if (this.eventsInitialized || this.installationArray.length === 0) {
      return;
    }
    this.eventsInitialized = true;
    if (this.config.disableEvents) {
      if (this.config.deleteFiltered) {
        for (const installation of this.installationArray) {
          await this.deleteObjects(installation.id + '.events');
        }
      }
    } else {
      await this.getEvents();
    }
  }
  /**
   * Logs in again after the token refresh failed, retried like the login at start
   */
  async relogin() {
    if (!(await this.login())) {
      this.retryLogin(() => this.relogin());
    }
  }
  /**
   * Schedules the next login after a failed one with growing delay (1, 2, 4 ... min, at most hourly).
   * A login the IAM rejected is retried hourly right away: wrong settings fail again, and repeating a
   * wrong password often can lock the account, but a hiccup or a client ID still being registered heals.
   * At most one login is pending.
   * @param {() => Promise<void>} next login to run
   */
  retryLogin(next) {
    if (this.reLoginTimeout || this.unloaded) {
      return;
    }
    let delay;
    if (this.loginRejected) {
      delay = 60 * 60 * 1000;
      if (!this.rejectionLogged) {
        this.rejectionLogged = true;
        this.log.error(
          `Login rejected by Viessmann (${this.loginRejected}). Please check username, password, client ID and its redirect URI http://localhost:4200/. Next login in 60 min, then hourly`,
        );
      }
    } else {
      this.loginRetryDelay = Math.min((this.loginRetryDelay || 30 * 1000) * 2, 60 * 60 * 1000);
      delay = this.loginRetryDelay;
      this.log.warn(`Login failed. Next login in ${delay / 60000} min`);
    }
    this.reLoginTimeout = this.setTimeout(() => {
      this.reLoginTimeout = null;
      next().catch((error) => this.log.error('Login failed: ' + error));
    }, delay);
  }
  /**
   * @returns {Promise<boolean>} true if logged in; after a rejected login this.loginRejected names the reason
   */
  async login() {
    const [code_verifier, codeChallenge] = this.getCodeChallenge();
    this.loginRejected = '';
    // 400/401/403 of the IAM mean wrong credentials or client settings; network errors, 429 and 5xx pass
    const checkRejected = (error) => {
      const response = error.response;
      if (response && [400, 401, 403].includes(response.status)) {
        const data = response.data || {};
        this.loginRejected = `HTTP ${response.status} ${data.error_description || data.error || ''}`.trim();
      }
    };

    /** @type {Record<string, any>} */
    const headers = {
      Accept: '*/*',
      'User-Agent': this.userAgent,
      Authorization: 'Basic ' + Buffer.from(this.config.username + ':' + this.config.password).toString('base64'),
    };
    /** @type {Record<string, any>} */
    let data = {
      client_id: this.config.client_id,
      response_type: 'code',
      scope: 'IoT User offline_access',
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
      redirect_uri: 'http://localhost:4200/',
    };

    const code = await this.requestClient({
      method: 'get',
      url: 'https://iam.viessmann-climatesolutions.com/idp/v3/authorize',
      headers: headers,
      params: data,
    })
      .then((res) => {
        this.log.debug(JSON.stringify(res.data));
        return res.data;
      })
      .catch((error) => {
        if (error.request && error.request._currentUrl) {
          this.log.debug(error.request._currentUrl.split('?')[0]); // the query holds the auth code
          const parsedParams = qs.parse(error.request._currentUrl.split('?')[1]);
          if (parsedParams.code) {
            return parsedParams.code;
          }
          // the IAM can also reject the login with a redirect carrying error instead of code
          if (parsedParams.error) {
            this.loginRejected = `${parsedParams.error} ${parsedParams.error_description || ''}`.trim();
          }
          this.log.error(error.request._currentUrl.split('?')[1]);
        }
        checkRejected(error);
        this.log.error(error);
        if (error.response) {
          if (error.response.data && error.response.data.error_description === 'Client not registered.') {
            this.log.error(
              'Cannot find clientId in the viessmann Account. A new clientId needs about 15min, the login is repeated hourly',
            );
          }

          this.log.error(JSON.stringify(error.response.data));
          if (error.response.data && error.response.data.error === 'Invalid redirection URI.') {
            this.log.error(
              'Please add / at the end of the redirect URI in viessman app settings: http://localhost:4200/',
            );
          }
        }
      });
    if (!code) {
      this.log.error('Login failed: no authorization code received');
      return false;
    }
    data = {
      grant_type: 'authorization_code',
      code: code,
      client_id: this.config.client_id,
      code_verifier: code_verifier,
      redirect_uri: 'http://localhost:4200/',
    };
    delete headers.Authorization;
    return await this.requestClient({
      method: 'post',
      url: 'https://iam.viessmann-climatesolutions.com/idp/v3/token',
      headers: headers,
      data: qs.stringify(data),
    })
      .then((res) => {
        this.log.debug('Token received, expires in ' + res.data.expires_in + ' s'); // never log the tokens
        this.session = res.data;
        this.setState('info.connection', this.installationArray.length > 0, true);
        this.loginRetryDelay = 0;
        this.rejectionLogged = false;
        return true;
      })
      .catch((error) => {
        checkRejected(error);
        this.setState('info.connection', false, true);
        this.log.error(error);
        if (error.response && error.response.status === 429) {
          this.log.info('Rate limit reached. Will be reseted next day 02:00');
        }
        if (error.response) {
          this.log.error(JSON.stringify(error.response.data));
        }
        return false;
      });
  }
  /**
   * @param {boolean} [statusOnly] only update the states of the installations (e.g. aggregatedStatus), keep the device list
   */
  async getDeviceIds(statusOnly) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: '*/*',
      'User-Agent': this.userAgent,
      Authorization: 'Bearer ' + this.session.access_token,
    };
    if (this.isRateLimited()) {
      return;
    }

    await this.requestClient({
      method: 'get',
      url: 'https://api.viessmann-climatesolutions.com/iot/v2/equipment/installations?includeGateways=true',
      headers: headers,
    })
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        if (res.data.data && res.data.data.length > 0) {
          this.setState('info.connection', true, true);
          // copies keep the gateway lists as delivered, before offline gateways are filtered out
          this.knownInstallations = res.data.data.map((installation) => ({ ...installation }));
          if (statusOnly) {
            // the same ids as at start: the installations and gateways (by serial, in order) extracted then,
            // whatever their status is now, so a gateway gone offline shows as offline
            for (const installation of res.data.data) {
              const serials = this.gatewaySerials[installation.id];
              if (!serials) {
                continue;
              }
              const gateways = serials.map((serial) => (installation.gateways || []).find((gateway) => gateway.serial === serial));
              if (gateways.includes(undefined)) {
                this.log.debug('Gateways of installation ' + installation.id + ' changed, states are updated at the next start');
                continue;
              }
              installation.gateways = gateways;
              this.extractKeys(this, installation.id.toString(), installation, null, true);
            }
            return;
          }
          const installations = res.data.data.filter((installation) => this.isInstallationSelected(installation.id));
          // before installationArray is set, so nothing is polled or created without a layout
          if (await this.decideLayout()) {
            return;
          }
          this.installationArray = installations;
          this.log.info(this.installationArray.length + ' installations found.');
          this.checkSelection();
          if (this.installationArray.length === 0) {
            // the selected installations are asked for again once an hour, not on every poll
            this.installationRetryAt = Date.now() + 60 * 60 * 1000;
          }
          for (const installation of this.installationArray) {
            const installationId = installation.id.toString();
            this.log.info('Installation ' + installation.description + ' created');
            if (installation.gateways.length > 1) {
              this.log.info(
                'Found ' + installation.gateways.length + ' gateways for installation for installation ' + installation.id,
              );
              this.log.debug(JSON.stringify(installation.gateways));
              this.usesGatewayIndex() && this.log.info('Filter out offline gateways.');
            }
            // gatewayIndex counts the online gateways; gateways chosen by serial are read online or not
            this.usesGatewayIndex() && this.filterOfflineGateways(installation);
            this.gatewaySerials[installation.id] = installation.gateways.map((gateway) => gateway.serial);
            await this.setObjectNotExistsAsync(installationId, {
              type: 'device',
              common: {
                name: installation.description,
              },
              native: {},
            });
            this.extractKeys(this, installationId, installation, null, true);
          }
        } else if (!statusOnly) {
          // an empty list is asked for again once an hour, not on every poll
          if (!this.installationRetryAt) {
            this.log.info('No installation found. Please connect your device with your Viessmann account');
          }
          this.installationRetryAt = Date.now() + 60 * 60 * 1000;
        }
      })
      .catch((error) => {
        if (statusOnly && error.response && error.response.status === 401) {
          this.log.debug('Installation states: 401, the token is refreshed by the poll');
          return;
        }
        if (statusOnly && error.request && !error.response) {
          this.log.info('Viessmann API did not answer the installation states (' + (error.message || error.code) + '), next try in an hour');
          return;
        }
        statusOnly || this.setState('info.connection', false, true);
        if (this.handleRateLimit(error)) {
          return;
        }
        this.log.error(error);
        error.response && this.log.error(JSON.stringify(error.response.data));
      });
    if (statusOnly) {
      return;
    }
    for (const installation of this.installationArray) {
      const installationId = installation.id.toString();

      if (this.usesGatewayIndex()) {
        let currentGatewayIndex = this.config.gatewayIndex;
        // gatewayIndex applies to all installations: one with fewer gateways falls back to the first
        if (currentGatewayIndex > installation.gateways.length) {
          this.log.warn(
            'Gateway Index ' +
              currentGatewayIndex +
              ' is not valid. Please check the number of gateways for installation ' +
              installation.id +
              ' index is set to 1',
          );
          currentGatewayIndex = 1;
        }
        if (installation.gateways.length > 1) {
          this.log.warn(
            'Found ' +
              installation.gateways.length +
              ' online gateways select ' +
              currentGatewayIndex +
              ' gateway. for installation ' +
              installation.id,
          );
        }
        this.gateWayIndexOject[installationId] = currentGatewayIndex;
        const gateway = installation.gateways[currentGatewayIndex - 1];
        if (!gateway || gateway == null) {
          this.log.warn('No gateway found for installation ' + installation.id + 'and index ' + currentGatewayIndex);
          this.log.info(JSON.stringify(installation.gateways));
          continue;
        }
      }
      for (const polled of this.polledGateways(installation)) {
        if (polled.path !== installationId) {
          await this.setObjectNotExistsAsync(polled.path, {
            type: 'folder',
            common: {
              name: (polled.gateway.gatewayType || 'Gateway') + ' ' + polled.gateway.serial,
            },
            native: {},
          });
        }
        for (const device of polled.gateway.devices) {
          await this.setObjectNotExistsAsync(polled.path + '.' + device.id, {
            type: 'device',
            common: {
              name: device.modelId,
            },
            native: {},
          });

          await this.setObjectNotExistsAsync(polled.path + '.' + device.id + '.general', {
            type: 'channel',
            common: {
              name: 'General Device Information',
            },
            native: {},
          });

          this.extractKeys(this, polled.path + '.' + device.id + '.general', device);
        }
      }
    }
    this.checkRequestBudget();
  }
  /**
   * Once per start, as soon as the API delivered installations and before the first device object is created:
   * the id layout of the whole instance, set in the settings (idLayout) or detected
   * @returns {Promise<boolean>} true if the detected layout was stored: js-controller restarts the instance, this run stops
   */
  async decideLayout() {
    if (this.layout) {
      return false;
    }
    const setting = this.config.idLayout;
    const ids = (layout) => (layout === 'serial' ? '<installation>.<gatewaySerial>.<device>' : '<installation>.<device>');
    if (setting === 'legacy' || setting === 'serial') {
      this.layout = setting;
      this.log.info('Data point ids ' + ids(setting) + ', set in the settings');
      return false;
    }
    this.layout = (await this.hasLegacyDevices()) ? 'legacy' : 'serial';
    // stored once, so deleted objects later never switch the ids. js-controller restarts the instance after the
    // write: this run requests and creates nothing more and starts no timers, the next run starts with the stored ids
    try {
      await this.extendForeignObjectAsync('system.adapter.' + this.namespace, { native: { idLayout: this.layout } });
      this.log.info('Data point ids ' + ids(this.layout) + ', detected and stored in the settings');
      this.unloaded = true;
      // in case js-controller does not restart the instance
      this.restartTimeout = this.setTimeout(() => this.restart(), 60 * 1000);
      return true;
    } catch (error) {
      this.log.info('Data point ids ' + ids(this.layout) + ', detected');
      this.log.warn('Could not store the data point ids in the settings, they are detected again at the next start: ' + error);
    }
    return false;
  }
  /**
   * Tells if this instance was used with the previous ids: a device at <installation>.<device>, or left-overs of one
   * (<installation>.<x>.general / .features..., e.g. states with history settings) where x is no gateway folder.
   * A gateway folder <installation>.<serial> is no device, so it never counts.
   * Bounded: 3 lookups per device the API delivers, plus the device objects and the objects with custom settings
   * (history etc.) of the instance, never all of its objects.
   */
  async hasLegacyDevices() {
    const gatewayFolders = new Set();
    // the devices of all gateways (also offline ones) of all installations the API delivers
    for (const installation of this.knownInstallations) {
      const deviceIds = new Set();
      for (const gateway of installation.gateways || []) {
        gatewayFolders.add(installation.id + '.' + String(gateway.serial).replace(/[^\w-]/g, '_'));
        (gateway.devices || []).forEach((device) => deviceIds.add(String(device.id)));
      }
      for (const deviceId of deviceIds) {
        const path = installation.id + '.' + deviceId;
        const obj = await this.getObjectAsync(path);
        if (obj && obj.type === 'device') {
          return true;
        }
        if (!gatewayFolders.has(path) && ((await this.getObjectAsync(path + '.general')) || (await this.getObjectAsync(path + '.features')))) {
          return true;
        }
      }
    }
    // none of them: any other device at <installation>.<device>, e.g. of an installation, gateway or device the API
    // does not deliver at the moment, also keeps the previous ids
    const range = { startkey: this.namespace + '.', endkey: this.namespace + '.\u9999' };
    const depth = this.namespace.split('.').length + 2;
    const view = await this.getObjectViewAsync('system', 'device', range);
    if (view.rows.some((row) => row.id.split('.').length === depth)) {
      return true;
    }
    // objects kept with their custom settings after the devices were deleted: <installation>.<x>.features|general...
    const custom = await this.getObjectViewAsync('system', 'custom', range);
    return custom.rows.some((row) => {
      const parts = row.id.substring(this.namespace.length + 1).split('.');
      return ['features', 'general'].includes(parts[2]) && !gatewayFolders.has(parts[0] + '.' + parts[1]);
    });
  }
  /**
   * One gateway per installation, chosen by gatewayIndex: only with the previous ids and no gateways selected
   */
  usesGatewayIndex() {
    return this.layout !== 'serial' && this.listSetting('gateways').length === 0;
  }
  /**
   * Gateways whose devices are read, with the object path of their devices. With gatewayIndex (see usesGatewayIndex)
   * the one at gatewayIndex under <installation>.<device>. Otherwise the selected gateways, with the ids with gateway serial
   * and no selection all gateways, online or not (an offline one is read like an online one, its answers are logged once,
   * see updateDevices): with the previous ids the legacy gateway of the installation under <installation>.<device>,
   * all others under <installation>.<gatewaySerial>.<device>
   * @param {Record<string, any>} installation
   * @returns {{gateway: Record<string, any>, path: string}[]}
   */
  polledGateways(installation) {
    const installationId = installation.id.toString();
    if (this.usesGatewayIndex()) {
      const gateway = installation.gateways[this.gateWayIndexOject[installationId] - 1];
      return gateway ? [{ gateway, path: installationId }] : [];
    }
    const prefix = installationId + ':';
    const selection = this.listSetting('gateways');
    // without a selection (ids with gateway serial only) all gateways, ordered by serial
    const values = selection.length > 0
      ? selection.filter((value) => value.startsWith(prefix))
      : installation.gateways.map((gateway) => prefix + gateway.serial).sort();
    // of several legacy gateways of the installation the lowest value owns <installation>.<device>, whatever order admin stored
    const legacy = this.layout === 'serial' ? undefined : this.listSetting('legacyGateways').sort().find((value) => value.startsWith(prefix));
    const polled = [];
    for (const value of values) {
      const serial = value.substring(prefix.length);
      const gateway = installation.gateways.find((gateway) => String(gateway.serial) === serial);
      if (gateway) {
        polled.push({ gateway, path: value === legacy ? installationId : installationId + '.' + serial.replace(/[^\w-]/g, '_') });
      }
    }
    return polled;
  }
  /**
   * A list setting (multiple select) as unique strings
   * @param {string} name
   * @returns {string[]}
   */
  listSetting(name) {
    const value = this.config[name];
    const list = Array.isArray(value) ? value : value ? [value] : [];
    return [...new Set(list.map(String))];
  }
  /**
   * @param {string|number} installationId
   */
  isInstallationSelected(installationId) {
    const selection = this.listSetting('installations');
    return selection.length === 0 || selection.includes(String(installationId));
  }
  /**
   * Once per start: tells which selected installations and gateways are not read, and which read gateways are offline
   */
  checkSelection() {
    if (this.selectionChecked) {
      return;
    }
    this.selectionChecked = true;
    const known = this.knownInstallations;
    for (const id of this.listSetting('installations')) {
      if (!known.some((installation) => String(installation.id) === id)) {
        this.log.info('Installation ' + id + ' selected in the settings is not delivered by the API, ignored');
      }
    }
    for (const value of this.listSetting('gateways')) {
      const installation = known.find((installation) => value.startsWith(installation.id + ':'));
      const gateway = installation && (installation.gateways || []).find((gateway) => installation.id + ':' + gateway.serial === value);
      if (!gateway) {
        this.log.info('Gateway ' + value + ' selected in the settings is not delivered by the API, ignored');
      } else if (!this.isInstallationSelected(installation.id)) {
        this.log.info('Gateway ' + value + ' is not read, its installation is not selected in the settings');
      }
    }
    // gateways chosen by serial are read also when offline (gatewayIndex counts the online ones only)
    for (const installation of this.usesGatewayIndex() ? [] : this.installationArray) {
      for (const { gateway } of this.polledGateways(installation)) {
        if (gateway.aggregatedStatus === 'Offline') {
          this.log.info('Gateway ' + installation.id + ':' + gateway.serial + ' is offline, read anyway: its values update once it answers');
        }
      }
    }
    const legacy = {};
    for (const value of this.layout === 'serial' ? [] : this.listSetting('legacyGateways').sort()) {
      const installationId = value.split(':')[0];
      if (legacy[installationId]) {
        this.log.warn(
          'Several gateways of installation ' + installationId + ' keep their previous data points, only ' + legacy[installationId] +
            ' does (the lowest value counts); ' + value + ' is read below its serial',
        );
      } else {
        legacy[installationId] = value;
      }
    }
  }
  /**
   * With several gateways the offline ones are left out; gatewayIndex counts the remaining ones
   * @param {Record<string, any>} installation
   */
  filterOfflineGateways(installation) {
    if (installation.gateways.length > 1) {
      installation.gateways = installation.gateways.filter((gateway) => gateway.aggregatedStatus !== 'Offline');
    }
  }
  /**
   * Gateways and (without allowVirtual) virtual devices are read at start only
   * @param {Record<string, any>} device
   */
  isReadAtStartOnly(device) {
    return device.roles.some((role) => {
      if (role.includes('type:gateway;') || role === 'type:gateway') {
        return true;
      }
      return role.includes('type:virtual') && !this.config.allowVirtual;
    });
  }
  /**
   * Requests per day of the regular timers: features of the polled devices, events and the hourly installation refresh
   */
  regularRequestsPerDay() {
    const events = this.config.disableEvents ? 0 : (this.installationArray.length * 1440) / this.config.eventInterval;
    return (this.polledDeviceCount() * 1440) / this.config.interval + events + 24;
  }
  /**
   * Devices whose features are requested at every poll
   */
  polledDeviceCount() {
    const deviceList = this.config.devicelist ? this.config.devicelist.replace(/\s/g, '').split(',') : null;
    let devices = 0;
    for (const installation of this.installationArray) {
      for (const { gateway } of this.polledGateways(installation)) {
        for (const device of gateway.devices) {
          if ((!deviceList || deviceList.includes(device.id.toString())) && !this.isReadAtStartOnly(device)) {
            devices++;
          }
        }
      }
    }
    return devices;
  }
  /**
   * Once per start, as soon as the polled devices are known: warns when the regular requests exceed the daily limit
   */
  checkRequestBudget() {
    if (this.budgetChecked || this.installationArray.length === 0) {
      return;
    }
    this.budgetChecked = true;
    const perDay = Math.ceil(this.regularRequestsPerDay());
    if (this.regularRequestsPerDay() > 1450) {
      this.log.warn(
        `${this.polledDeviceCount()} devices polled every ${this.config.interval} min: about ${perDay} requests per day, ` +
          'more than the 1450 the Viessmann API allows. Please set a longer interval or read fewer gateways or devices',
      );
    }
  }
  async updateDevices(ignoreFilter) {
    const statusArray = [
      {
        path: 'features',
        // *** MODIFIED LINE BELOW ***
        // Changed from /iot/v1/equipment/installations/... to /iot/v2/features/installations/... as per Viessmann API update effective 2025-04-30
        url: 'https://api.viessmann-climatesolutions.com/iot/v2/features/installations/$installation/gateways/$gatewaySerial/devices/$id/features',
        desc: 'Features and States of the device',
      },
    ];

    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': this.userAgent,
      Authorization: 'Bearer ' + this.session.access_token,
    };

    if (this.reLoginTimeout) {
      this.log.debug('Waiting for the next login, poll skipped');
      return;
    }
    if (this.installationArray.length === 0 && Date.now() >= this.installationRetryAt) {
      // at start or after a failed fetch: without installations nothing could be polled
      await this.getDeviceIds();
      // first successful fetch: read all devices once, as at start
      ignoreFilter = true;
    }
    for (const installation of this.installationArray) {
      const currentGatewayIndex = this.gateWayIndexOject[installation.id.toString()];
      if (this.usesGatewayIndex() && !installation['gateways'][currentGatewayIndex - 1]) {
        this.log.warn('No gateway found for installation ' + installation.id);
        continue;
      }

      // path: object path of the gateway's devices, see polledGateways
      const devices = this.polledGateways(installation).flatMap((polled) =>
        polled.gateway.devices.map((device) => ({ device, path: polled.path })),
      );
      for (const { device, path } of devices) {
        if (this.config.devicelist) {
          const deviceArray = this.config.devicelist.replace(/\s/g, '').split(',');
          if (!deviceArray.includes(device.id.toString())) {
            this.log.debug('ignore for update: ' + device.id);
            if (ignoreFilter && this.config.deleteFiltered) {
              await this.deleteObjects(path + '.' + device.id + '.features');
            }
            continue;
          }
        }
        for (const element of statusArray) {
          let url = element.url.replace('$id', device.id);
          url = url.replace('$installation', installation.id);
          url = url.replace('$gatewaySerial', device.gatewaySerial);
          // Skip disabled features server-side (e.g. unused RoomControl rooms) so they never reach the client
          url += (url.includes('?') ? '&' : '?') + 'skipDisabled=true';
          if (this.isReadAtStartOnly(device)) {
            if (!ignoreFilter) {
              this.log.debug('ignore ' + device.deviceType);
              continue;
            }
            this.log.info(`Device ${device.id} (${device.deviceType}) is read at start only, role ${device.roles.join(', ')}`);
          }
          if (this.isRateLimited()) {
            return;
          }
          this.log.debug('Start Update for ' + device.id);
          await this.requestClient({
            method: 'get',
            url: url,
            headers: headers,
          })
            .then((res) => {
              this.log.debug(url + ' ' + device.id + ' ' + JSON.stringify(res.data));
              if (this.unreachableGateways[device.gatewaySerial]) {
                delete this.unreachableGateways[device.gatewaySerial];
                this.log.info('Gateway ' + device.gatewaySerial + ' answers again');
              }
              if (!res.data) {
                return;
              }
              let data = res.data;
              const keys = Object.keys(res.data);
              if (keys.length === 1) {
                data = res.data[keys[0]];
              }
              // a list with a single feature stays a list, so it is stored under its name and the filters apply
              if (data.length === 1 && !(data[0] && data[0].feature)) {
                data = data[0];
              }
              // All feature names of the response, needed to clean up objects of filtered features
              const allFeatures = Array.isArray(data) ? data.map(item => item.feature) : [];
              // Filter features by path pattern if featureFilter is configured
              if (this.config.featureFilter && Array.isArray(data)) {
                const patterns = this.config.featureFilter.replace(/\s/g, '').split(',').filter(p => p);
                if (patterns.length > 0) {
                  const originalCount = data.length;
                  data = data.filter(item => this.matchesFeature(item.feature || '', patterns));
                  this.log.debug(`Feature filter: ${originalCount} -> ${data.length} features`);
                }
              }
              if (Array.isArray(data)) {
                data = data.filter(item => !item.feature || !item.feature.startsWith('device.messages.logbook'));
              }
              const extractPath = path + '.' + device.id + '.' + element.path;
              if (Array.isArray(data)) {
                // Drop features matching the blocklist
                const blocklist = (this.config.featureBlocklist || '').replace(/\s/g, '').split(',').filter(p => p);
                if (blocklist.length > 0) {
                  const originalCount = data.length;
                  data = data.filter(item => !this.matchesFeature(item.feature || '', blocklist));
                  this.log.debug(`Feature blocklist: ${originalCount} -> ${data.length} features`);
                }
                if (this.config.skipMetadata) {
                  data.forEach(item => this.hideMetadata(item));
                }
                // Once at adapter start: first remove the objects which the filters exclude from now on
                if (ignoreFilter && this.config.deleteFiltered) {
                  const keptFeatures = data.map(item => item.feature);
                  return this.deleteFilteredFeatures(extractPath, allFeatures, keptFeatures).then(() => {
                    this.extractKeys(this, extractPath, data, 'feature', null, false, element.desc);
                  });
                }
              }
              const forceIndex = null;

              this.extractKeys(this, extractPath, data, 'feature', forceIndex, false, element.desc);
            })
            .catch((error) => {
              if (error.response && error.response.status === 401) {
                error.response && this.log.debug(JSON.stringify(error.response.data));
                this.log.info(element.path + ' receive 401 error. Refresh Token in 30 seconds');
                this.refreshTokenTimeout && this.clearTimeout(this.refreshTokenTimeout);
                if (this.unloaded) {
                  return;
                }
                this.refreshTokenTimeout = this.setTimeout(() => {
                  this.refreshToken();
                }, 1000 * 30);

                return;
              }
              if (this.handleRateLimit(error)) {
                return;
              }
              // an unreachable (e.g. offline) gateway answers so at every poll: logged once until it answers again
              const errorType = error.response && error.response.data && error.response.data.errorType;
              if (error.response && (error.response.status === 502 || errorType === 'DEVICE_COMMUNICATION_ERROR')) {
                if (this.unreachableGateways[device.gatewaySerial]) {
                  this.log.debug('Gateway ' + device.gatewaySerial + ' still not reachable: ' + JSON.stringify(error.response.data));
                  return;
                }
                this.unreachableGateways[device.gatewaySerial] = true;
                this.log.info(JSON.stringify(error.response.data));
                this.log.info('Please check the connection of your gateway');
                return;
              }
              if (error.response && error.response.status === 504) {
                this.log.info('Viessmann API is not available please try again later');
                return;
              }
              if (error.response && error.response.status >= 500) {
                this.log.info(
                  'Error ' +
                    error.response.status +
                    '. ViessmanAPI not available because of unstable server. Please contact Viessmann and ask them to improve their server',
                );
                return;
              }
              if (error.request && !error.response) {
                this.log.info('Viessmann API did not answer ' + path + '.' + device.id + '.' + element.path + ' (' + (error.message || error.code) + '), next try at the next poll');
                return;
              }
              this.log.error(url);
              this.log.error(error);
              error.response && this.log.error(JSON.stringify(error.response.data));
            });
        }
      }
    }
  }
  /**
   * Checks a feature name against a list of patterns (exact name or prefix with trailing *)
   * @param {string} featurePath
   * @param {string[]} patterns
   */
  matchesFeature(featurePath, patterns) {
    return patterns.some(pattern => {
      if (pattern.endsWith('*')) {
        // Wildcard: heating.* matches heating, heating.boiler, heating.burner, etc.
        let prefix = pattern.slice(0, -1);
        // Remove trailing dot to get base path
        if (prefix.endsWith('.')) {
          prefix = prefix.slice(0, -1);
        }
        // Match base path exactly OR as prefix with dot separator
        return featurePath === prefix || featurePath.startsWith(prefix + '.');
      }
      // Exact match
      return featurePath === pattern;
    });
  }
  /**
   * Hides the descriptive keys of a feature, so that extractKeys creates no states for them.
   * The keys stay readable: the channel is still named by "feature" and setValue is still built from "params".
   * @param {Record<string, any>} feature
   */
  hideMetadata(feature) {
    const hide = (obj, keys) => {
      for (const key of keys) {
        if (obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)) {
          Object.defineProperty(obj, key, { enumerable: false });
        }
      }
    };
    hide(feature, FEATURE_META_KEYS);
    if (feature && feature.properties && typeof feature.properties === 'object') {
      Object.values(feature.properties).forEach(property => hide(property, ['type']));
    }
    if (feature && feature.commands && typeof feature.commands === 'object') {
      Object.values(feature.commands).forEach(command => hide(command, ['name', 'params']));
    }
  }
  /**
   * Tells if a path below a feature channel is one of the keys hidden by hideMetadata
   * @param {string[]} sub path below the feature channel, split at the dots
   */
  isMetadataPath(sub) {
    if (sub.length === 1) {
      return FEATURE_META_KEYS.includes(sub[0]);
    }
    if (sub[0] === 'properties') {
      return sub.length === 3 && sub[2] === 'type';
    }
    if (sub[0] === 'commands') {
      return (sub.length === 3 && sub[2] === 'name') || (sub.length >= 3 && sub[2] === 'params');
    }
    return false;
  }
  /**
   * Deletes the objects of one device which belong to filtered features or to hidden metadata
   * @param {string} path object path of the features channel of the device
   * @param {string[]} allFeatures names of all features delivered by the API
   * @param {string[]} keptFeatures names of the features left after filtering
   */
  async deleteFilteredFeatures(path, allFeatures, keptFeatures) {
    const toId = name => String(name).replace(/;/g, '_');
    const all = new Set(allFeatures.filter(name => name).map(toId));
    const kept = new Set(keptFeatures.filter(name => name).map(toId));
    await this.deleteObjects(path, relativeId => {
      const parts = relativeId.split('.');
      // The feature an object belongs to is the longest feature name its id starts with
      for (let i = parts.length; i > 0; i--) {
        const owner = parts.slice(0, i).join('.');
        if (!all.has(owner)) {
          continue;
        }
        const sub = parts.slice(i);
        if (sub.length > 0 && !FEATURE_OWN_KEYS.includes(sub[0])) {
          // leftover of a nested feature the API does not deliver any more: do not touch
          return false;
        }
        if (!kept.has(owner)) {
          return true;
        }
        return !!this.config.skipMetadata && this.isMetadataPath(sub);
      }
      return false;
    });
  }
  /**
   * Deletes objects below a path. Objects with custom settings (e.g. history) are never deleted,
   * and no object is deleted while one of its children stays.
   * @param {string} path object path without namespace
   * @param {(relativeId: string) => boolean} [shouldDelete] selects the objects to delete, default: all
   */
  async deleteObjects(path, shouldDelete) {
    try {
      const root = this.namespace + '.' + path.replace(/;/g, '_');
      const list = await this.getObjectListAsync({ startkey: root, endkey: root + '.\u9999' });
      const rows = list.rows.filter(row => row.id === root || row.id.startsWith(root + '.'));
      const parentsOf = id => {
        const parents = [];
        for (let pos = id.lastIndexOf('.'); pos >= root.length; pos = id.lastIndexOf('.')) {
          id = id.substring(0, pos);
          parents.push(id);
        }
        return parents;
      };
      const hasChildren = new Set();
      rows.forEach(row => parentsOf(row.id).forEach(id => hasChildren.add(id)));
      // An object stays if it is not selected, and so do all its parents.
      // A channel which is not selected stays only if it is empty already or one of its children stays.
      const keep = new Set();
      for (const row of rows) {
        const obj = row.value || {};
        let selected = !shouldDelete || shouldDelete(row.id.substring(root.length + 1));
        if (selected && obj.common && obj.common.custom && Object.keys(obj.common.custom).length > 0) {
          this.log.warn('Keep ' + row.id + ' because it has custom settings (e.g. history)');
          selected = false;
        }
        const isContainer = obj.type === 'channel' || obj.type === 'folder' || obj.type === 'device';
        if (!selected && (!isContainer || !hasChildren.has(row.id))) {
          keep.add(row.id);
          parentsOf(row.id).forEach(id => keep.add(id));
        }
      }
      const ids = rows.map(row => row.id).filter(id => !keep.has(id));
      // children first
      ids.sort((a, b) => b.length - a.length);
      for (const id of ids) {
        this.log.debug('Deleting filtered object: ' + id);
        await this.delForeignObjectAsync(id).catch(error => {
          this.log.warn('Could not delete ' + id + ': ' + error);
        });
      }
      if (ids.length > 0) {
        this.log.info(`Deleted ${ids.length} filtered objects below ${path}`);
      }
    } catch (error) {
      this.log.warn('Could not delete filtered objects below ' + path + ': ' + error);
    }
  }
  async getEvents() {
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': this.userAgent,
      Authorization: 'Bearer ' + this.session.access_token,
    };
    if (this.reLoginTimeout) {
      this.log.debug('Waiting for the next login, events skipped');
      return;
    }
    for (const installation of this.installationArray) {
      const installationId = installation.id.toString();
      const currentGatewayIndex = this.gateWayIndexOject[installationId];
      if (this.usesGatewayIndex() && !installation['gateways'][currentGatewayIndex - 1]) {
        this.log.warn('No gateway found for installation ' + installation.id + 'and index ' + currentGatewayIndex);
        continue;
      }
      if (this.isRateLimited()) {
        return;
      }
      // Note: The events endpoint /iot/v2/events-history/... was already V2 in the original code. No change needed here.
      // const gatewaySerial = installation['gateways'][currentGatewayIndex - 1].serial.toString();
      await this.requestClient({
        method: 'get',
        url:
          'https://api.viessmann-climatesolutions.com/iot/v2/events-history/installations/' +
          installationId +
          '/events',
        headers: headers,
      })
        .then((res) => {
          this.log.debug(JSON.stringify(res.data));
          if (!res.data) {
            return;
          }
          let data = res.data;
          const keys = Object.keys(res.data);
          if (keys.length === 1) {
            data = res.data[keys[0]];
          }
          if (data.length === 1) {
            data = data[0];
          }

          this.extractKeys(this, installationId + '.events', data, null, true);
        })
        .catch((error) => {
          if (error.response && error.response.status === 401) {
            error.response && this.log.debug(JSON.stringify(error.response.data));

            this.log.info('Get Events receive 401 error. Refresh Token in 30 seconds');
            this.refreshTokenTimeout && this.clearTimeout(this.refreshTokenTimeout);
            if (this.unloaded) {
              return;
            }
            this.refreshTokenTimeout = this.setTimeout(() => {
              this.refreshToken();
            }, 1000 * 30);

            return;
          }
          if (this.handleRateLimit(error)) {
            return;
          }
          if (error.response && error.response.status === 502) {
            this.log.info(JSON.stringify(error.response.data));
            this.log.info('Please check the connection of your gateway');
          }
          if (error.response && error.response.status === 504) {
            this.log.info('Viessmann API is not available please try again later');
          }
          if (error.request && !error.response) {
            this.log.info('Viessmann API did not answer the events (' + (error.message || error.code) + '), next try at the next poll');
            return;
          }
          this.log.error('Receiving Events');
          this.log.error(error);
          error.response && this.log.debug(JSON.stringify(error.response.data));
        });
    }
  }

  async refreshToken() {
    await this.requestClient({
      method: 'post',
      url: 'https://iam.viessmann-climatesolutions.com/idp/v3/token',
      headers: {
        'User-Agent': this.userAgent,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      data:
        'grant_type=refresh_token&client_id=' + this.config.client_id + '&refresh_token=' + this.session.refresh_token,
    })
      .then((res) => {
        this.log.debug('Token received, expires in ' + res.data.expires_in + ' s'); // never log the tokens
        this.session = { ...this.session, ...res.data }; // keeps the refresh token if the answer carries none
        this.rejectionLogged = false;
        this.setState('info.connection', this.installationArray.length > 0, true);
        return res.data;
      })
      .catch((error) => {
        this.setState('info.connection', false, true);
        this.log.error('refresh token failed');
        this.log.error(error);
        error.response && this.log.error(JSON.stringify(error.response.data));
        this.retryLogin(() => this.relogin());
      });
  }
  /**
   * Pauses all API requests until the rate limit resets
   * @param {any} error error of an API request
   * @returns {boolean} true if the error was a rate limit
   */
  handleRateLimit(error) {
    const until = rateLimitReset(error, Date.now());
    if (!until) {
      return false;
    }
    this.rateLimitUntil = until;
    this.log.warn('Rate limit reached. API requests paused until ' + new Date(until).toLocaleString());
    return true;
  }
  isRateLimited() {
    if (Date.now() < this.rateLimitUntil) {
      this.log.debug('Rate limit reached, request skipped until ' + new Date(this.rateLimitUntil).toLocaleString());
      return true;
    }
    return false;
  }
  getCodeChallenge() {
    const chars = '0123456789abcdef';
    let result = '';
    for (let i = 64; i > 0; --i) result += chars[Math.floor(Math.random() * chars.length)];
    let hash = crypto.createHash('sha256').update(result).digest('base64');
    hash = hash.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

    return [result, hash];
  }
  /**
   * Answers the lists of the settings page: installations and gateways the API delivered, all of them
   * @param {ioBroker.Message} obj
   */
  onMessage(obj) {
    if (!obj || !obj.callback) {
      return;
    }
    /** @type {{label: string, value: string}[]} */
    let list = [];
    if (obj.command === 'getInstallations') {
      list = this.knownInstallations.map((installation) => {
        const address = installation.address || {};
        const street = [address.street, address.houseNumber].filter((part) => part).join(' ');
        const city = [address.zip, address.city].filter((part) => part).join(' ');
        const text = [installation.description, street, city].filter((part) => part).join(', ');
        return { label: installation.id + (text ? ' ' + text : ''), value: String(installation.id) };
      });
      this.addStoredValues(list, ['installations']);
    } else if (obj.command === 'getGateways') {
      for (const installation of this.knownInstallations) {
        for (const gateway of installation.gateways || []) {
          list.push({
            label: [installation.id, gateway.gatewayType, gateway.serial].join(' ') + (gateway.aggregatedStatus === 'Offline' ? ' offline' : ''),
            value: installation.id + ':' + gateway.serial,
          });
        }
      }
      this.addStoredValues(list, ['gateways', 'legacyGateways']);
    }
    this.sendTo(obj.from, obj.command, list, obj.callback);
  }
  /**
   * Keeps stored values the API no longer delivers selectable, so they can be deselected
   * @param {{label: string, value: string}[]} list
   * @param {string[]} settings
   */
  addStoredValues(list, settings) {
    if (list.length === 0) {
      return;
    }
    for (const setting of settings) {
      for (const value of this.listSetting(setting)) {
        if (!list.some((item) => item.value === value)) {
          list.push({ label: value + ' (not delivered by the API)', value });
        }
      }
    }
  }
  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   * @param {() => void} callback
   */
  onUnload(callback) {
    try {
      this.unloaded = true;
      this.setState('info.connection', false, true);
      this.clearTimeout(this.refreshTimeout);
      this.clearTimeout(this.restartTimeout);
      this.reLoginTimeout && this.clearTimeout(this.reLoginTimeout);
      this.refreshTokenTimeout && this.clearTimeout(this.refreshTokenTimeout);
      this.updateInterval && this.clearInterval(this.updateInterval);
      this.eventInterval && this.clearInterval(this.eventInterval);
      this.clearInterval(this.refreshTokenInterval);
      callback();
    } catch (e) {
      this.log.error('Error: ' + e);
      callback();
    }
  }

  /**
   * Is called if a subscribed state changes
   * @param {string} id
   * @param {ioBroker.State | null | undefined} state
   */
  async onStateChange(id, state) {
    // also while waiting for the restart after the id layout was stored
    if (this.unloaded) {
      return;
    }
    if (state) {
      if (!state.ack) {
        if (id.indexOf('.setValue') === -1) {
          this.log.info('please use setValue Object to set values');
          return;
        }
        // const deviceId = id.split('.')[2];
        const parentPath = id.split('.').slice(1, -1).slice(1).join('.');

        const uriState = await this.getStateAsync(parentPath + '.uri');
        const idState = await this.getObjectAsync(parentPath + '.setValue');

        if (!idState) {
          this.log.info('No setValue object found for ' + parentPath);
          return;
        }

        const data = buildCommandData(idState.common.param, state.val);
        if (!data) {
          this.log.error('Command not sent: ' + id + ' needs a JSON object, e.g. {"slope": 1.4, "shift": 0}');
          return;
        }

        if (!uriState || !uriState.val) {
          this.log.info('No URI found');
          return;
        }
        let host = '';
        try {
          const url = new URL(String(uriState.val));
          host = url.protocol === 'https:' ? url.hostname : '';
        } catch {
          // no valid URL
        }
        if (!API_HOSTS.includes(host)) {
          this.log.error('Command not sent: ' + uriState.val + ' is no Viessmann API URL');
          return;
        }

        if (Date.now() < this.rateLimitUntil) {
          this.log.warn('Rate limit reached, command not sent: ' + id);
          return;
        }
        this.log.debug('Data to send: ' + JSON.stringify(data));

        const headers = {
          'Content-Type': 'application/json',
          Accept: '*/*',
          'User-Agent': this.userAgent,
          Authorization: 'Bearer ' + this.session.access_token,
        };
        await this.requestClient({
          method: 'post',
          url: String(uriState.val),
          headers: headers,
          data: data,
        })
          .then(async (res) => {
            this.log.debug(JSON.stringify(res.data));
            // the API documents success as the string "True"
            const success = res.data && res.data.data && res.data.data.success;
            if (success === false || String(success).toLowerCase() === 'false') {
              this.log.warn('Command not executed: ' + id + ' ' + JSON.stringify(res.data.data));
              return res.data;
            }
            // confirm the command, unless a newer value was written meanwhile; on failure setValue stays unacknowledged
            const current = await this.getStateAsync(id);
            if (current && current.val === state.val && !current.ack) {
              this.setState(id, state.val, true);
            }
            return res.data;
          })
          .catch((error) => {
            if (this.handleRateLimit(error)) {
              return;
            }
            this.log.error(error);
            if (error.response) {
              this.log.error(JSON.stringify(error.response.data));
            }
            if (
              error.response &&
              error.response.data &&
              error.response.data.extendedPayload &&
              error.response.data.extendedPayload.code === 404
            ) {
              this.log.error('Command not exist please. Please delete objects manually and restart the adapter');
              return;
            }
            this.log.error('URL: ' + uriState.val);
            this.log.error('Data: ' + JSON.stringify(data));
          });
        // several commands in a row cause one refresh
        this.clearTimeout(this.refreshTimeout);
        if (this.unloaded) {
          return;
        }
        this.refreshTimeout = this.setTimeout(async () => {
          await this.updateDevices();
        }, 10 * 1000);
      }
    }
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  /**
   * @param {Partial<utils.AdapterOptions>} [options={}]
   */
  module.exports = (options) => new Viessmannapi(options);
} else {
  // otherwise start the instance directly
  new Viessmannapi();
}
