'use strict';

const { expect } = require('chai');

const NS = 'viessmannapi.0';

/** Fresh module instance per test: extractKeys keeps a process wide cache of known objects. */
function loadExtractKeys() {
  delete require.cache[require.resolve('./extractKeys')];
  return require('./extractKeys').extractKeys;
}

/** In-memory adapter with the object/state methods extractKeys uses. */
function mockAdapter(seed) {
  const objects = new Map();
  const states = new Map();
  const full = (id) => (id.startsWith(NS + '.') ? id : NS + '.' + id);
  for (const [id, obj] of Object.entries(seed || {})) {
    objects.set(full(id), obj);
  }
  const logs = [];
  const log = (level) => (msg) => logs.push(level + ': ' + msg);
  const adapter = {
    namespace: NS,
    objects,
    states,
    logs,
    log: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
    getObjectAsync: async (id) => objects.get(full(id)) || null,
    setObjectNotExistsAsync: async (id, obj) => {
      if (!objects.has(full(id))) {
        objects.set(full(id), obj);
      }
    },
    setObjectAsync: async (id, obj) => {
      objects.set(full(id), obj);
    },
    extendObjectAsync: async (id, obj) => {
      const cur = objects.get(full(id)) || { common: {} };
      objects.set(full(id), { ...cur, ...obj, common: { ...cur.common, ...obj.common } });
    },
    getObjectListAsync: async ({ startkey, endkey }) => ({
      rows: [...objects.keys()]
        .filter((id) => id >= startkey && id <= endkey)
        .sort()
        .map((id) => ({ id, value: objects.get(id) })),
    }),
    delForeignObjectAsync: async (id) => {
      objects.delete(id);
      states.delete(id);
    },
    delStateAsync: async (id) => {
      states.delete(full(id));
    },
    setState: (id, val) => {
      states.set(full(id), val);
    },
  };
  // js-controller warnings (adapter/validator.js performStrictObjectCheck) for a setState
  adapter.strictWarnings = () => {
    const out = [];
    for (const [id, val] of states) {
      const obj = objects.get(id);
      if (!obj) {
        out.push('no object: ' + id);
      } else if (!obj.common || !obj.common.type) {
        out.push('missing common.type: ' + id);
      } else if (val !== null) {
        const t = obj.common.type;
        const ok =
          (t === 'mixed' && typeof val !== 'object') ||
          (t !== 'object' && t === typeof val) ||
          (['array', 'json', 'object'].includes(t) && typeof val === 'string');
        if (!ok) {
          out.push('wrong type: ' + id);
        }
      }
    }
    return out;
  };
  return adapter;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const P = 'inst.0.features.device.serial.properties.vin';

/** Runs extractKeys like main.js does for one feature and waits for the fire-and-forget callbacks. */
async function extract(extractKeys, adapter, data) {
  adapter.states.clear();
  await extractKeys(adapter, 'inst.0.features', data, 'feature', null, false, 'desc');
  await settle();
}

const channel = { type: 'channel', common: { name: '' }, native: {} };
const feature = (value) => [
  { feature: 'device.serial', properties: { vin: { type: 'object', value } } },
];

describe('extractKeys: changing shapes in the API response', () => {
  it('creates a state for a single value and a channel for an object (unchanged behaviour)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, feature('W0L000'));
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('state');
    expect(a.objects.get(NS + '.' + P + '.value').common.type).to.equal('string');
    expect(a.states.get(NS + '.' + P + '.value')).to.equal('W0L000');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('replaces a channel by a state when the API now delivers a single value, and removes the stale children', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({
      [P + '.value']: channel,
      [P + '.value.uid']: { type: 'state', common: { type: 'string' }, native: {} },
      [P + '.value.profile']: { type: 'state', common: { type: 'string' }, native: {} },
    });
    await extract(extractKeys, a, feature('W0L000'));
    const obj = a.objects.get(NS + '.' + P + '.value');
    expect(obj.type).to.equal('state');
    expect(obj.common.type).to.equal('string');
    expect(a.objects.has(NS + '.' + P + '.value.uid')).to.equal(false);
    expect(a.objects.has(NS + '.' + P + '.value.profile')).to.equal(false);
    expect(a.states.get(NS + '.' + P + '.value')).to.equal('W0L000');
    expect(a.strictWarnings()).to.deep.equal([]);
    expect(a.logs.filter((l) => l.startsWith('info:')).length).to.equal(1);
  });

  it('keeps children with history settings (common.custom) when replacing a channel', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({
      [P + '.value']: channel,
      [P + '.value.uid']: { type: 'state', common: { type: 'string', custom: { 'influxdb.0': { enabled: true } } }, native: {} },
      [P + '.value.profile']: { type: 'state', common: { type: 'string' }, native: {} },
    });
    await extract(extractKeys, a, feature('W0L000'));
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('state');
    expect(a.objects.has(NS + '.' + P + '.value.uid')).to.equal(true);
    expect(a.objects.has(NS + '.' + P + '.value.profile')).to.equal(false);
  });

  it('does not write null into an existing channel and leaves it in place (no warning, structure kept)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({
      [P + '.value']: channel,
      [P + '.value.uid']: { type: 'state', common: { type: 'string' }, native: {} },
    });
    await extract(extractKeys, a, feature(null));
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('channel');
    expect(a.objects.has(NS + '.' + P + '.value.uid')).to.equal(true);
    expect(a.states.has(NS + '.' + P + '.value')).to.equal(false);
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('turns a channel into a state when a value follows a null (the cache does not hide the change)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({ [P + '.value']: channel });
    await extract(extractKeys, a, feature(null));
    await extract(extractKeys, a, feature('W0L000'));
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('state');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('replaces a state by a channel when the API now delivers an object, and removes the old value', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({ [P + '.value']: { type: 'state', common: { type: 'string', name: 'value' }, native: {} } });
    a.states.set(NS + '.' + P + '.value', 'old');
    await extractKeys(a, 'inst.0.features', feature({ uid: 'u1', profile: 'p1' }), 'feature', null, false, 'desc');
    await settle();
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('channel');
    expect(a.states.has(NS + '.' + P + '.value')).to.equal(false);
    expect(a.states.get(NS + '.' + P + '.value.uid')).to.equal('u1');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('keeps a state with history settings when an object arrives and adds the children below it', async () => {
    const extractKeys = loadExtractKeys();
    const custom = { 'influxdb.0': { enabled: true } };
    const a = mockAdapter({ [P + '.value']: { type: 'state', common: { type: 'string', custom }, native: {} } });
    await extract(extractKeys, a, feature({ uid: 'u1' }));
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('state');
    expect(a.objects.get(NS + '.' + P + '.value').common.custom).to.deep.equal(custom);
    expect(a.states.get(NS + '.' + P + '.value.uid')).to.equal('u1');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('updates common.type when the type of a value changes', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, feature(42));
    expect(a.objects.get(NS + '.' + P + '.value').common.type).to.equal('number');
    await extract(extractKeys, a, feature('standby'));
    expect(a.objects.get(NS + '.' + P + '.value').common.type).to.equal('string');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('adds a missing common.type to an existing state', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({ [P + '.value']: { type: 'state', common: { name: 'value' }, native: {} } });
    await extract(extractKeys, a, feature(true));
    expect(a.objects.get(NS + '.' + P + '.value').common.type).to.equal('boolean');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('leaves compatible types alone (mixed, json/object with strings, null for any type)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({ [P + '.value']: { type: 'state', common: { type: 'mixed' }, native: {} } });
    let writes = 0;
    const ext = a.extendObjectAsync;
    a.extendObjectAsync = async (...args) => {
      writes++;
      return ext(...args);
    };
    await extract(extractKeys, a, feature(5));
    await extract(extractKeys, a, feature('x'));
    await extract(extractKeys, a, feature(null));
    expect(writes).to.equal(0);
    expect(a.objects.get(NS + '.' + P + '.value').common.type).to.equal('mixed');
  });

  it('switches to mixed instead of rewriting the object on every poll when the type keeps changing', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    let writes = 0;
    const ext = a.extendObjectAsync;
    a.extendObjectAsync = async (...args) => {
      writes++;
      return ext(...args);
    };
    for (const v of [1, 'a', 2, 'b', 3, 'c']) {
      await extract(extractKeys, a, feature(v));
    }
    expect(a.objects.get(NS + '.' + P + '.value').common.type).to.equal('mixed');
    expect(writes).to.equal(2);
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('keeps a one-element array as the number it always became (unchanged behaviour)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, [{ feature: 'heating.circuits', properties: { enabled: { type: 'array', value: ['0'] } } }]);
    expect(a.states.get(NS + '.inst.0.features.heating.circuits.properties.enabled.value')).to.equal(0);
    expect(a.objects.get(NS + '.inst.0.features.heating.circuits.properties.enabled.value').type).to.equal('state');
  });

  it('keeps numbers with 16-17 significant digits as numbers (no JSON re-parse for numbers)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, feature(1566.1000000000001));
    expect(a.states.get(NS + '.' + P + '.value')).to.equal(1566.1000000000001);
    expect(a.objects.get(NS + '.' + P + '.value').common.type).to.equal('number');
  });

  it('still parses JSON delivered as a string (unchanged behaviour)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, feature('{"uid":"u1"}'));
    expect(a.states.get(NS + '.' + P + '.value.uid')).to.equal('u1');
    await extract(extractKeys, a, [{ feature: 'x', properties: { n: { value: '19' } } }]);
    expect(a.states.get(NS + '.inst.0.features.x.properties.n.value')).to.equal(19);
  });

  it('reads each object only once per process when nothing changes', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    let reads = 0;
    const get = a.getObjectAsync;
    a.getObjectAsync = async (id) => {
      reads++;
      return get(id);
    };
    await extract(extractKeys, a, feature('W0L000'));
    const first = reads;
    await extract(extractKeys, a, feature('W0L000'));
    expect(reads).to.equal(first);
  });
});
