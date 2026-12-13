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
const W = NS + '.inst.0.features.x.properties.week.value';
const week = (value) => [{ feature: 'x', properties: { week: { type: 'array', value } } }];
/** The states of the week array written in the last poll, by index ('' = the single value of a one-element array). */
const weekStates = (a) =>
  Object.fromEntries([...a.states].filter(([id]) => id.startsWith(W)).map(([id, v]) => [id.slice(W.length), v]));
const feature = (value) => [{ feature: 'device.serial', properties: { vin: { type: 'object', value } } }];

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

  it('replaces a channel by a state when the API now delivers a single value, children are left alone', async () => {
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
    expect(a.objects.has(NS + '.' + P + '.value.uid')).to.equal(true);
    expect(a.objects.has(NS + '.' + P + '.value.profile')).to.equal(true);
    expect(a.states.get(NS + '.' + P + '.value')).to.equal('W0L000');
    expect(a.strictWarnings()).to.deep.equal([]);
    expect(a.logs.filter((l) => l.startsWith('info:')).length).to.equal(1);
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

  it('does not rebuild objects on every poll when the API alternates between object and single value', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({ [P + '.value']: channel });
    let rebuilt = 0;
    const set = a.setObjectAsync;
    a.setObjectAsync = async (...args) => {
      rebuilt++;
      return set(...args);
    };
    for (const v of ['W0L000', { uid: 'u1' }, 'W0L000', { uid: 'u2' }, null, 'W0L000']) {
      await extract(extractKeys, a, feature(v));
      expect(a.strictWarnings()).to.deep.equal([]);
    }
    expect(rebuilt).to.equal(1);
  });

  it('keeps a state when the API now delivers an object and adds the children below it', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({ [P + '.value']: { type: 'state', common: { type: 'string' }, native: {} } });
    await extract(extractKeys, a, feature({ uid: 'u1' }));
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('state');
    expect(a.states.get(NS + '.' + P + '.value.uid')).to.equal('u1');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('corrects a common.type that does not fit the value (e.g. a number stored as string before)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter({ [P + '.value']: { type: 'state', common: { type: 'string' }, native: {} } });
    await extract(extractKeys, a, feature(1566.1));
    expect(a.objects.get(NS + '.' + P + '.value').common.type).to.equal('number');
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
    expect(writes).to.equal(1);
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('keeps a one-element array as the number it always became (unchanged behaviour)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, [
      { feature: 'heating.circuits', properties: { enabled: { type: 'array', value: ['0'] } } },
    ]);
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

  it('creates boolean states for a boolean array and turns the empty channels of older versions into states', async () => {
    const extractKeys = loadExtractKeys();
    const B = NS + '.inst.0.features.x.properties.b.value';
    const a = mockAdapter({ ['inst.0.features.x.properties.b.value01']: channel });
    await extract(extractKeys, a, [{ feature: 'x', properties: { b: { type: 'array', value: [true, false] } } }]);
    expect(a.objects.get(B + '01').type).to.equal('state');
    expect(a.objects.get(B + '02').common.type).to.equal('boolean');
    expect(a.states.get(B + '01')).to.equal(true);
    expect(a.states.get(B + '02')).to.equal(false);
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('writes null with ack to the indices behind a shortened array and the values again when it grows', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    const acks = {};
    const set = a.setState;
    a.setState = (id, val, ack) => {
      acks[NS + '.' + id] = ack;
      set(id, val);
    };
    await extract(extractKeys, a, week([1, 2, 3, 4]));
    await extract(extractKeys, a, week([5, 6]));
    expect(weekStates(a)).to.deep.equal({ '01': 5, '02': 6, '03': null, '04': null });
    expect(acks[W + '03']).to.equal(true);
    expect(acks[W + '04']).to.equal(true);
    await extract(extractKeys, a, week([7, 8, 9]));
    // value04 keeps its null from the poll before (nulled once, not again)
    expect(weekStates(a)).to.deep.equal({ '01': 7, '02': 8, '03': 9 });
    expect(a.objects.get(W + '03').common.type).to.equal('number');
    expect(a.objects.get(W + '04').common.type).to.equal('number');
    expect(a.strictWarnings()).to.deep.equal([]);
    expect(a.logs.filter((l) => /^(error|warn|info):/.test(l))).to.deep.equal([]);
  });

  it('nulls a stale index only once, not on every poll', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    let writes = 0;
    const set = a.setState;
    a.setState = (id, val) => {
      writes += id.endsWith('.value03') ? 1 : 0;
      set(id, val);
    };
    await extract(extractKeys, a, week([1, 2, 3]));
    await extract(extractKeys, a, week([5, 6]));
    expect(weekStates(a)).to.deep.equal({ '01': 5, '02': 6, '03': null });
    await extract(extractKeys, a, week([5, 6]));
    await extract(extractKeys, a, week([5]));
    expect(weekStates(a)).to.deep.equal({ '': 5, '01': null, '02': null });
    expect(writes).to.equal(2);
  });

  it('nulls the indices when the array shrinks to one element (written as a single value) or to null', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, week([1, 2, 3]));
    await extract(extractKeys, a, week([7]));
    expect(weekStates(a)).to.deep.equal({ '': 7, '01': null, '02': null, '03': null });
    await extract(extractKeys, a, week([1, 2, 3]));
    await extract(extractKeys, a, week(null));
    expect(weekStates(a)).to.deep.equal({ '': null, '01': null, '02': null, '03': null });
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('does not touch a sibling leaf named like an index (value and value01 as plain values)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    let reads = 0;
    const get = a.getObjectAsync;
    a.getObjectAsync = async (id) => {
      reads++;
      return get(id);
    };
    const nulls = [];
    const set = a.setState;
    a.setState = (id, val) => {
      if (val === null) {
        nulls.push(id);
      }
      set(id, val);
    };
    const data = [{ feature: 'x', properties: { week: { value: 5, value01: 7 } } }];
    await extract(extractKeys, a, data);
    expect(weekStates(a)).to.deep.equal({ '': 5, '01': 7 });
    reads = 0;
    await extract(extractKeys, a, data);
    expect(weekStates(a)).to.deep.equal({ '': 5, '01': 7 });
    expect(reads).to.equal(0);
    expect(nulls).to.deep.equal([]);
  });

  it('nulls a null element of an array and does not stop the clean-up at such a hole', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, week([1, 2, 3]));
    await extract(extractKeys, a, week([1, null, 3]));
    expect(weekStates(a)).to.deep.equal({ '01': 1, '02': null, '03': 3 });
    await extract(extractKeys, a, week([1]));
    expect(weekStates(a)).to.deep.equal({ '': 1, '01': null, '03': null });
    const b = mockAdapter();
    await extract(extractKeys, b, week([1, null, 3]));
    await extract(extractKeys, b, week([1, 2]));
    expect(weekStates(b)).to.deep.equal({ '01': 1, '02': 2, '03': null });
  });

  it('finds the indices of an array key with ; (written as _ in the id)', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    const data = (value) => [{ feature: 'x', properties: { week: { 'va;lue': value } } }];
    await extract(extractKeys, a, data([1, 2, 3]));
    await extract(extractKeys, a, data([1, 2]));
    expect(a.states.get(NS + '.inst.0.features.x.properties.week.va_lue02')).to.equal(2);
    expect(a.states.get(NS + '.inst.0.features.x.properties.week.va_lue03')).to.equal(null);
  });

  it('does not null index-named channels or id-named entries behind a shortened array', async () => {
    const extractKeys = loadExtractKeys();
    const E = NS + '.inst.0.features.x.properties.e.value';
    const a = mockAdapter();
    const data = (value) => [{ feature: 'x', properties: { e: { value } } }];
    await extract(extractKeys, a, data([{ a: 1 }, { a: 2 }, { id: 'z', a: 3 }]));
    await extract(extractKeys, a, data([{ a: 1 }]));
    expect([...a.states.keys()].filter((id) => id.startsWith(E))).to.deep.equal([E + '01.a']);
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

describe('extractKeys: empty objects in the API response (#132)', () => {
  const F = NS + '.inst.0.features.x';
  const ids = (a) => [...a.objects.keys()].filter((id) => id.startsWith(F)).sort();
  const command = {
    uri: 'https://api.viessmann-climatesolutions.com/iot/v2/features/x/commands/setMode',
    name: 'setMode',
    isExecutable: true,
    params: { mode: { type: 'string', required: true, constraints: { enum: ['a', 'b'] } } },
  };

  it('creates no channel for commands: {} and properties: {}', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, [{ feature: 'x', isEnabled: true, properties: {}, commands: {} }]);
    expect(ids(a)).to.deep.equal([F, F + '.feature', F + '.isEnabled']);
    expect(a.objects.get(F).type).to.equal('channel');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('still creates channel, states and setValue for a non-empty command', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, [{ feature: 'x', properties: { value: { type: 'string', value: 'a' } }, commands: { setMode: command } }]);
    const C = F + '.commands.setMode';
    expect(a.objects.get(F + '.commands').type).to.equal('channel');
    expect(a.objects.get(C).type).to.equal('channel');
    expect(a.states.get(C + '.uri')).to.equal(command.uri);
    expect(a.states.get(C + '.isExecutable')).to.equal(true);
    expect(a.objects.get(C + '.params.mode').type).to.equal('channel');
    expect(a.objects.get(C + '.setValue').common).to.include({ param: 'mode', type: 'mixed', write: true });
    expect(a.objects.get(C + '.setValue').common.states).to.deep.equal({ a: 'a', b: 'b' });
    expect(a.states.get(F + '.properties.value.value')).to.equal('a');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('creates no params channel for a command with params: {}, setValue is created as before', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, [{ feature: 'x', commands: { activate: { ...command, name: 'activate', params: {} } } }]);
    const C = F + '.commands.activate';
    expect(a.objects.has(C + '.params')).to.equal(false);
    expect(a.objects.get(C + '.setValue').common).to.include({ param: '', type: 'mixed', write: true });
    expect(a.states.get(C + '.uri')).to.equal(command.uri);
  });

  it('creates the channel and states once the API delivers content for a formerly empty object', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, [{ feature: 'x', commands: {} }]);
    expect(a.objects.has(F + '.commands')).to.equal(false);
    await extract(extractKeys, a, [{ feature: 'x', commands: { setMode: command } }]);
    expect(a.objects.get(F + '.commands').type).to.equal('channel');
    expect(a.objects.get(F + '.commands.setMode').type).to.equal('channel');
    expect(a.objects.has(F + '.commands.setMode.setValue')).to.equal(true);
    expect(a.states.get(F + '.commands.setMode.uri')).to.equal(command.uri);
  });

  it('leaves existing objects alone when an object turns empty and writes them again when content returns', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, feature({ uid: 'u1' }));
    const before = [...a.objects.keys()].sort();
    await extract(extractKeys, a, feature({}));
    expect([...a.objects.keys()].sort()).to.deep.equal(before);
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('channel');
    expect(a.states.has(NS + '.' + P + '.value.uid')).to.equal(false);
    await extract(extractKeys, a, feature({ uid: 'u2' }));
    expect(a.states.get(NS + '.' + P + '.value.uid')).to.equal('u2');
    await extract(extractKeys, a, feature('W0L000'));
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('state');
    await extract(extractKeys, a, feature({}));
    expect(a.objects.get(NS + '.' + P + '.value').type).to.equal('state');
    expect(a.strictWarnings()).to.deep.equal([]);
  });

  it('still nulls the indices behind an array that shrinks, also next to an empty element', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    await extract(extractKeys, a, week([1, 2, 3]));
    await extract(extractKeys, a, week([{}]));
    expect(weekStates(a)).to.deep.equal({ '02': null, '03': null });
    expect(a.objects.has(W + '01')).to.equal(true);
    expect(a.strictWarnings()).to.deep.equal([]);
  });
});

describe('extractKeys: errors stay inside one key', () => {
  /** Collects unhandled rejections while fn runs (they crash the adapter process in js-controller). */
  async function unhandled(fn) {
    const seen = [];
    const listener = (e) => seen.push(String(e));
    const mochaListeners = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', listener);
    try {
      await fn();
      await settle();
    } finally {
      process.removeListener('unhandledRejection', listener);
      mochaListeners.forEach((l) => process.on('unhandledRejection', l));
    }
    return seen;
  }
  const X = NS + '.inst.0.features.x.properties';

  it('logs a failing DB call for one key and writes the other keys', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    const set = a.setState;
    a.setState = (id, val) =>
      id.endsWith('.a.value') || id.endsWith('.value01') ? Promise.reject(new Error('db down')) : set(id, val);
    const seen = await unhandled(() =>
      extract(extractKeys, a, [
        { feature: 'x', properties: { a: { value: 1 }, b: { value: 2 }, c: { value: [3, 4] } } },
      ]),
    );
    expect(seen).to.deep.equal([]);
    expect(a.states.get(X + '.b.value')).to.equal(2);
    expect(a.states.get(X + '.c.value02')).to.equal(4);
    expect(a.logs.filter((l) => l.includes('db down')).sort()).to.deep.equal([
      'error: Cannot write inst.0.features.x.properties.c.value01: Error: db down',
      'error: Error extract key: inst.0.features.x.properties.a.value Error: db down',
    ]);
  });

  it('skips null array elements and non-string names without an error', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    const seen = await unhandled(() =>
      extract(extractKeys, a, [
        {
          feature: 'x',
          properties: { p: { value: [1.5, null, 2] }, q: { value: [{ name: 5, start_date_time: 6, v: 1 }] } },
        },
      ]),
    );
    expect(seen).to.deep.equal([]);
    expect(a.logs.filter((l) => l.startsWith('error:'))).to.deep.equal([]);
    expect(a.states.get(X + '.p.value01')).to.equal(1.5);
    expect(a.states.get(X + '.p.value03')).to.equal(2);
    expect(a.states.get(X + '.q.value01.v')).to.equal(1);
  });

  it('logs an unexpected error in an array element and goes on with the next one', async () => {
    const extractKeys = loadExtractKeys();
    const a = mockAdapter();
    const broken = {
      get id() {
        throw new Error('broken element');
      },
    };
    const seen = await unhandled(() =>
      extract(extractKeys, a, [{ feature: 'x', properties: { p: { value: [broken, 2] } } }]),
    );
    expect(seen).to.deep.equal([]);
    expect(a.logs.filter((l) => l.includes('broken element'))).to.deep.equal([
      'error: Cannot extract array element 1 of inst.0.features.x.properties.p.value: Error: broken element',
    ]);
    expect(a.states.get(X + '.p.value02')).to.equal(2);
  });
});
