//v3.0viessmannapi
const JSONbig = require('json-bigint')({ storeAsString: true });
// Objects this process has checked or created: full id -> { kind: 'state', type } | { kind: 'channel' }.
// The API changes the shape of a value from time to time (object -> single value/null, number -> string).
// Objects are created once and would never follow such a change, so every write first makes sure the
// existing object fits the value (ensureState/ensureChannel); the cache keeps that to one read per object.
const knownObjects = {};

/** Same rule as js-controller's strict object check: does a value fit common.type? */
function typeMatches(commonType, value) {
  if (value === null || value === undefined) {
    return true;
  }
  const t = typeof value;
  if (commonType === 'mixed') {
    return t !== 'object';
  }
  if (commonType === 'json' || commonType === 'array' || commonType === 'object') {
    return t === 'string';
  }
  return commonType === t;
}

/** Deletes the objects below id, except those with history or other custom settings. */
async function removeChildren(adapter, id) {
  const root = adapter.namespace + '.' + id;
  const list = await adapter.getObjectListAsync({ startkey: root + '.', endkey: root + '.\u9999' });
  for (const row of (list && list.rows) || []) {
    if (row.value && row.value.common && row.value.common.custom) {
      adapter.log.info('Kept ' + row.id + ' because it has custom settings (e.g. history)');
      continue;
    }
    await adapter.delForeignObjectAsync(row.id);
    delete knownObjects[row.id];
  }
}

/**
 * Makes sure a state object that fits the value exists at id before it is written.
 * - missing: created with common
 * - channel/folder (the API delivered an object before): replaced by the state, stale children removed;
 *   a null value leaves the channel alone and is not written (the object may come back)
 * - common.type missing or not fitting the value: updated to the type of the value
 *
 * @returns {Promise<boolean>} true if the value may be written
 */
async function ensureState(adapter, id, value, common) {
  const key = adapter.namespace + '.' + id;
  const known = knownObjects[key];
  if (known && known.kind === 'state' && typeMatches(known.type, value)) {
    return true;
  }
  if (known && known.kind === 'channel' && value === null) {
    return false;
  }
  const obj = await adapter.getObjectAsync(id);
  if (!obj) {
    await adapter.setObjectNotExistsAsync(id, { type: 'state', common: common, native: {} });
    knownObjects[key] = { kind: 'state', type: common.type };
    return true;
  }
  if (obj.type !== 'state') {
    if (value === null) {
      adapter.log.debug(id + ' is a ' + obj.type + ', the API delivers null: not written');
      knownObjects[key] = { kind: 'channel' };
      return false;
    }
    await removeChildren(adapter, id);
    await adapter.setObjectAsync(id, { type: 'state', common: common, native: {} });
    adapter.log.info(id + ': the API now delivers a single value instead of an object, replaced the ' + obj.type + ' by a state');
    knownObjects[key] = { kind: 'state', type: common.type };
    return true;
  }
  const type = obj.common && obj.common.type;
  if (!type || !typeMatches(type, value)) {
    let newType = value === null || value === undefined ? type || 'mixed' : typeof value;
    // second change in this process: the API alternates, mixed stops rewriting the object on every poll
    if (known && known.typeChanged && newType !== 'object') {
      newType = 'mixed';
    }
    await adapter.extendObjectAsync(id, { common: { type: newType } });
    adapter.log.info(id + ': value type changed from ' + (type || 'none') + ' to ' + newType + ', updated the object');
    knownObjects[key] = { kind: 'state', type: newType, typeChanged: true };
    return true;
  }
  knownObjects[key] = { kind: 'state', type: type };
  return true;
}

/**
 * Makes sure a channel exists at id. A state there (the API delivered a single value before) becomes the
 * channel and loses its old value, unless it has custom settings (e.g. history): then it stays a state and
 * the children are created below it.
 */
async function ensureChannel(adapter, id, name) {
  const key = adapter.namespace + '.' + id;
  if (knownObjects[key] && knownObjects[key].kind === 'channel') {
    return;
  }
  const channel = { type: 'channel', common: { name: name || '', write: false, read: true }, native: {} };
  const obj = await adapter.getObjectAsync(id);
  if (!obj) {
    await adapter.setObjectNotExistsAsync(id, channel);
  } else if (obj.type === 'state') {
    if (obj.common && obj.common.custom) {
      adapter.log.info(id + ': the API now delivers an object instead of a single value, kept the state because it has custom settings');
    } else {
      await adapter.setObjectAsync(id, channel);
      await adapter.delStateAsync(id);
      adapter.log.info(id + ': the API now delivers an object instead of a single value, replaced the state by a channel');
    }
  }
  knownObjects[key] = { kind: 'channel' };
}

async function writeState(adapter, id, value, common) {
  try {
    if (await ensureState(adapter, id, value, common)) {
      adapter.setState(id, value, true);
    }
  } catch (error) {
    adapter.log.error(error);
  }
}
async function extractKeys(adapter, path, element, preferedArrayName, forceIndex, write, channelName) {
  try {
    if (element === null || element === undefined) {
      adapter.log.debug('Cannot extract empty: ' + path);
      return;
    }

    const objectKeys = Object.keys(element);

    if (!write) {
      write = false;
    }
    path = path.replace(/;/g, '_');
    if (typeof element === 'string' || typeof element === 'number') {
      let name = element;
      if (typeof element === 'number') {
        name = element.toString();
      }
      await writeState(adapter, path, element, {
        name: name,
        role: getRole(element, write),
        type: typeof element,
        write: write,
        read: true,
      });
      return;
    }
    try {
      await ensureChannel(adapter, path, channelName);
    } catch (error) {
      adapter.log.error(error);
    }
    if (Array.isArray(element)) {
      extractArray(adapter, element, '', path, write, preferedArrayName, forceIndex);
      return;
    }
    objectKeys.forEach(async (key) => {
      // not for numbers: JSONbig.parse(number) turns numbers with 16-17 significant digits (e.g. 1566.1000000000001)
      // into strings, so the value flips between number and string. Everything else as before (a one-element
      // array like ["0"] still becomes 0, existing objects depend on that).
      if (typeof element[key] !== 'number' && isJsonString(element[key])) {
        element[key] = JSONbig.parse(element[key]);
      }

      if (Array.isArray(element[key])) {
        extractArray(adapter, element, key, path, write, preferedArrayName, forceIndex);
      } else if (
        element[key] !== null &&
        typeof element[key] === 'object' &&
        (path + '.' + key).indexOf('.entries.value') === -1
      ) {
        extractKeys(adapter, path + '.' + key, element[key], preferedArrayName, forceIndex, write);
      } else {
        /** @type {string} */
        let type = typeof element[key];
        key = key.replace(/\./g, '_').replace(/;/g, '_');
        if ((path + '.' + key).indexOf('.entries.value') !== -1) {
          const entries = await adapter.getObjectAsync(path + '.' + key);
          if (entries) {
            if (!entries.common.type) {
              adapter.log.debug(path);
              await adapter.delObjectAsync(path + '.' + key, { recursive: true });
            }
          }
          element[key] = JSON.stringify(element[key]);
          type = 'json';
        }
        const isNew = !knownObjects[adapter.namespace + '.' + path + '.' + key];
        const writable = await ensureState(adapter, path + '.' + key, element[key], {
          name: key,
          role: getRole(element[key], write),
          type: type,
          write: write,
          read: true,
        }).catch((error) => {
          adapter.log.error(error);
          return false;
        });
        if (isNew) {
          if (key === 'isExecutable') {
            const setStatePath = path + '.setValue';
            /** @type {Record<string, any>} */
            const common = {
              name: 'Einstellungen sind hier änderbar / You can change the settings here',
              role: 'value',
              type: 'mixed',
              write: true,
              read: true,
              param: '',
            };

            if (element.params && Object.keys(element.params).length > 0) {
              if (Object.keys(element.params).length > 1) {
                common.param = [];
                common.type = 'object';
                for (const param of Object.keys(element.params)) {
                  const curparam = {
                    param: param,
                    type: 'mixed',
                  };

                  if (element.params[param] && element.params[param].type === 'number') {
                    curparam.type = 'number';
                  }
                  if (element.params[param] && element.params[param].constraints) {
                    const constrains = element.params[param].constraints;
                    if (constrains.min) {
                      curparam.min = constrains.min;
                    }
                    if (constrains.max) {
                      curparam.max = constrains.max;
                    }
                    if (constrains.enum) {
                      curparam.states = {};
                      for (const cenum of constrains.enum) {
                        curparam.states[cenum] = cenum;
                      }
                    }
                  }
                  common.param.push(curparam);
                }
              } else {
                const param = Object.keys(element.params)[0];
                common.param = param;
                if (element.params[param] && element.params[param].type === 'number') {
                  common.type = 'number';
                }
                if (element.params[param] && element.params[param].constraints) {
                  const constrains = element.params[param].constraints;
                  if (constrains.min) {
                    common.min = constrains.min;
                  }
                  if (constrains.max) {
                    common.max = constrains.max;
                  }
                  if (constrains.enum) {
                    common.states = {};
                    for (const cenum of constrains.enum) {
                      common.states[cenum] = cenum;
                    }
                  }
                }
              }
            }
            await adapter.setObjectNotExistsAsync(setStatePath, {
              type: 'state',
              common: common,
              native: {},
            });
          }
        }
        if (writable) {
          adapter.setState(path + '.' + key, element[key], true);
        }
      }
    });
  } catch (error) {
    adapter.log.error('Error extract keys: ' + path + ' ' + JSON.stringify(element));
    adapter.log.error(error);
  }
}
function extractArray(adapter, element, key, path, write, preferedArrayName, forceIndex) {
  try {
    if (key) {
      element = element[key];
    }
    element.forEach(async (arrayElement, index) => {
      index = index + 1;
      if (index < 10) {
        index = '0' + index;
      }
      let arrayPath = key + index;
      if (typeof arrayElement === 'string') {
        extractKeys(adapter, path + '.' + key + '.' + arrayElement, arrayElement, preferedArrayName, forceIndex, write);
        return;
      }
      if (typeof arrayElement[Object.keys(arrayElement)[0]] === 'string') {
        arrayPath = arrayElement[Object.keys(arrayElement)[0]];
      }
      Object.keys(arrayElement).forEach((keyName) => {
        if (keyName.endsWith('Id')) {
          if (arrayElement[keyName] && arrayElement[keyName].replace) {
            arrayPath = arrayElement[keyName].replace(/\./g, '');
            arrayPath = arrayPath.replace(/;/g, '_');
          } else {
            arrayPath = arrayElement[keyName];
          }
        }
      });
      Object.keys(arrayElement).forEach((keyName) => {
        if (keyName.endsWith('Name')) {
          arrayPath = arrayElement[keyName];
        }
      });

      if (arrayElement.id) {
        if (arrayElement.id.replace) {
          arrayPath = arrayElement.id.replace(/\./g, '');
          arrayPath = arrayPath.replace(/;/g, '_');
        } else {
          arrayPath = arrayElement.id;
        }
      }
      if (arrayElement.name) {
        arrayPath = arrayElement.name.replace(/\./g, '');
        arrayPath = arrayPath.replace(/;/g, '_');
      }
      if (arrayElement.start_date_time) {
        arrayPath = arrayElement.start_date_time.replace(/\./g, '');
      }
      if (preferedArrayName && arrayElement[preferedArrayName]) {
        arrayPath = arrayElement[preferedArrayName]; //.replace(/\./g, "");
      }

      if (forceIndex) {
        arrayPath = key + index;
      }
      //special case array with 2 string objects
      if (
        Object.keys(arrayElement).length === 2 &&
        typeof Object.keys(arrayElement)[0] === 'string' &&
        typeof Object.keys(arrayElement)[1] === 'string' &&
        typeof arrayElement[Object.keys(arrayElement)[0]] !== 'object' &&
        typeof arrayElement[Object.keys(arrayElement)[1]] !== 'object' &&
        arrayElement[Object.keys(arrayElement)[0]] !== 'null'
      ) {
        let subKey = arrayElement[Object.keys(arrayElement)[0]];
        const subValue = arrayElement[Object.keys(arrayElement)[1]];
        const subName = Object.keys(arrayElement)[0] + ' ' + Object.keys(arrayElement)[1];
        if (key) {
          subKey = key + '.' + subKey;
        }
        await writeState(adapter, path + '.' + subKey, subValue, {
          name: subName,
          role: getRole(subValue, write),
          type: typeof subValue,
          write: write,
          read: true,
        });
        return;
      }
      extractKeys(adapter, path + '.' + arrayPath, arrayElement, preferedArrayName, forceIndex, write);
    });
  } catch (error) {
    adapter.log.error('Cannot extract array ' + path);
    adapter.log.error(error);
  }
}
function isJsonString(str) {
  try {
    JSON.parse(str);
    // eslint-disable-next-line
  } catch (e) {
    return false;
  }
  return true;
}
function getRole(element, write) {
  if (typeof element === 'boolean' && !write) {
    return 'indicator';
  }
  if (typeof element === 'boolean' && write) {
    return 'switch';
  }
  if (typeof element === 'number' && !write) {
    return 'value';
  }
  if (typeof element === 'number' && write) {
    return 'level';
  }
  if (typeof element === 'string') {
    return 'text';
  }
  return 'state';
}
module.exports = {
  extractKeys,
};
