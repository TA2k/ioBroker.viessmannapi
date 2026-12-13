//v3.0viessmannapi
const JSONbig = require('json-bigint')({ storeAsString: true });
// Objects this process has checked: full id -> common.type of a state, or true for a channel.
// The API sometimes changes the shape of a value (object -> null or single value, number -> string), so before a
// write the existing object is checked once against the value (ensureState).
const knownObjects = {};

/** Same rule as js-controller's strict object check: does a value fit common.type? */
function typeMatches(commonType, value) {
  if (value === null || value === undefined) {
    return true;
  }
  if (commonType === 'mixed') {
    return typeof value !== 'object';
  }
  if (commonType === 'json' || commonType === 'array' || commonType === 'object') {
    return typeof value === 'string';
  }
  return commonType === typeof value;
}

/**
 * Makes sure a state object that fits the value exists at id.
 * - missing: created with common
 * - a channel (the API delivered an object before): null is not written, a single value replaces the channel
 *   by a state; children are left alone
 * - common.type missing or not fitting: set to the type of the value, mixed if it changes again in this process
 *
 * @returns {Promise<boolean>} true if the value may be written
 */
async function ensureState(adapter, id, value, common) {
  const key = adapter.namespace + '.' + id;
  const known = knownObjects[key];
  if (known === true && value === null) {
    return false;
  }
  if (typeof known === 'string' && typeMatches(known, value)) {
    return true;
  }
  const obj = await adapter.getObjectAsync(id);
  let type = common.type;
  if (!obj) {
    await adapter.setObjectNotExistsAsync(id, { type: 'state', common: common, native: {} });
  } else if (obj.type !== 'state') {
    if (value === null) {
      knownObjects[key] = true;
      return false;
    }
    await adapter.setObjectAsync(id, { type: 'state', common: common, native: {} });
    adapter.log.info(id + ': the API now delivers a single value instead of an object, replaced the ' + obj.type + ' by a state');
  } else {
    type = obj.common && obj.common.type;
    if (!type || !typeMatches(type, value)) {
      type = typeof known === 'string' || value === null ? 'mixed' : typeof value;
      await adapter.extendObjectAsync(id, { common: { type: type } });
      adapter.log.info(id + ': value does not fit common.type, set it to ' + type);
    }
  }
  knownObjects[key] = type;
  return true;
}

async function writeState(adapter, id, value, common) {
  try {
    if (await ensureState(adapter, id, value, common)) {
      await adapter.setState(id, value, true);
    }
  } catch (error) {
    adapter.log.error('Cannot write ' + id + ': ' + error);
  }
}

/**
 * An array no longer has the index-named entry id (it got shorter or has null there): writes null with ack once
 * if id is a known state, then marks it with false so later polls skip it. ensureState treats false like an unknown
 * id, so a value that comes back is written normally after one object read.
 *
 * @returns {boolean} false if id is neither a known state nor marked (end of the clean-up), unless it is a hole
 */
function clearIndex(adapter, id, hole) {
  id = id.replace(/;/g, '_');
  const key = adapter.namespace + '.' + id;
  if (typeof knownObjects[key] === 'string') {
    writeState(adapter, id, null, {});
  } else if (knownObjects[key] !== false && !hole) {
    return false;
  }
  knownObjects[key] = false;
  return true;
}

/** Clears prefix<from>, prefix<from+1> ... up to the first id this process does not know (see clearIndex). */
function clearIndicesFrom(adapter, prefix, from) {
  // shortcut: only indices seen in this process are cleared, leftovers from before a restart stay until the array grows again
  for (let i = from; clearIndex(adapter, prefix + (i < 10 ? '0' + i : i)); i++);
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
    if (typeof element === 'string' || typeof element === 'number' || typeof element === 'boolean') {
      let name = element;
      if (typeof element !== 'string') {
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
    if (!Array.isArray(element) && objectKeys.length === 0) {
      // e.g. "commands": {} — nothing to show, the channel is created once the API delivers keys (#132)
      return;
    }
    if (!knownObjects[adapter.namespace + '.' + path]) {
      await adapter
        .setObjectNotExistsAsync(path, {
          type: 'channel',
          common: {
            name: channelName || '',
            write: false,
            read: true,
          },
          native: {},
        })
        .then(() => {
          knownObjects[adapter.namespace + '.' + path] = true;
        })
        .catch((error) => {
          adapter.log.error(error);
        });
    }
    if (Array.isArray(element)) {
      extractArray(adapter, element, '', path, write, preferedArrayName, forceIndex);
      return;
    }
    const extractKey = async (key) => {
      // not for numbers: JSONbig.parse(number) turns numbers with 16-17 significant digits (e.g. 1566.1000000000001)
      // into strings, so the value flips between number and string. Everything else as before (a one-element
      // array like ["0"] still becomes 0, existing objects depend on that).
      const wasArray = Array.isArray(element[key]);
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
        if (wasArray || element[key] === null) {
          // a one-element array or null: the index-named states of an earlier, longer array are stale now
          clearIndicesFrom(adapter, path + '.' + key, 1);
        }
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
          await adapter.setState(path + '.' + key, element[key], true);
        }
      }
    };
    // the callbacks run unawaited (fire-and-forget), an error must not become an unhandled rejection
    objectKeys.forEach((key) =>
      extractKey(key).catch((error) => adapter.log.error('Error extract key: ' + path + '.' + key + ' ' + error)),
    );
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
    const extractElement = async (arrayElement, index) => {
      index = index + 1;
      if (index < 10) {
        index = '0' + index;
      }
      let arrayPath = key + index;
      if (typeof arrayElement === 'string') {
        extractKeys(adapter, path + '.' + key + '.' + arrayElement, arrayElement, preferedArrayName, forceIndex, write);
        return;
      }
      if (arrayElement === null) {
        clearIndex(adapter, path + '.' + key + index, true);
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
      if (arrayElement.name && typeof arrayElement.name === 'string') {
        arrayPath = arrayElement.name.replace(/\./g, '');
        arrayPath = arrayPath.replace(/;/g, '_');
      }
      if (arrayElement.start_date_time && typeof arrayElement.start_date_time === 'string') {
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
    };
    element.forEach((arrayElement, index) =>
      extractElement(arrayElement, index).catch((error) =>
        adapter.log.error('Cannot extract array element ' + (index + 1) + ' of ' + path + '.' + key + ': ' + error),
      ),
    );
    // the array got shorter: null the index-named states behind its end
    clearIndicesFrom(adapter, path + '.' + key, element.length + 1);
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
