'use strict';

/**
 * Converts the value written to a single-parameter setValue state into the value sent to the API.
 *
 * ioBroker stores state values as primitives, so a Schedule or other object parameter arrives as a
 * JSON string. The API rejects it with "The parameter should be an object", so JSON objects and
 * arrays are parsed. Numeric strings become numbers, as before. Booleans stay booleans, because
 * Number(true) would send 1 to boolean parameters such as setActive.
 *
 * @param {ioBroker.StateValue} value value of the setValue state
 * @returns {any} value for the request body
 */
function parseCommandValue(value) {
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (typeof value === 'boolean' || value === null || value === '') {
    return value;
  }
  if (!isNaN(Number(value))) {
    return Number(value);
  }
  return value;
}

/**
 * Builds the request body of a command from the value written to its setValue state.
 *
 * A command with several parameters expects a JSON object such as {"slope": 1.4, "shift": 0}.
 * Its values are sent as written; only a quoted number for a number parameter becomes a number,
 * so true, "" and the text "0815" keep their type.
 *
 * @param {any} param common.param of the setValue object: a name, a list of {param, type} or empty
 * @param {ioBroker.StateValue} value value of the setValue state
 * @returns {Record<string, any> | null} request body, null if a multi-parameter value is no JSON object
 */
function buildCommandData(param, value) {
  /** @type {Record<string, any>} */
  const data = {};
  if (!param) {
    return data;
  }
  if (!Array.isArray(param)) {
    data[param] = parseCommandValue(value);
    return data;
  }
  let values;
  try {
    values = JSON.parse(String(value));
  } catch {
    return null;
  }
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return null;
  }
  for (const entry of param) {
    let entryValue = values[entry.param];
    if (typeof entryValue === 'undefined') {
      continue;
    }
    if (entry.type === 'number' && typeof entryValue === 'string' && entryValue.trim() !== '' && !isNaN(Number(entryValue))) {
      entryValue = Number(entryValue);
    }
    data[entry.param] = entryValue;
  }
  return data;
}

module.exports = { parseCommandValue, buildCommandData };
