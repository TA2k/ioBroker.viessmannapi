'use strict';

const { expect } = require('chai');
const { parseCommandValue, buildCommandData } = require('./commandValue');

describe('parseCommandValue', () => {
  it('parses a schedule JSON string into an object', () => {
    const schedule = { mon: [{ start: '04:00', end: '21:00', mode: 'normal' }] };
    expect(parseCommandValue(JSON.stringify(schedule))).to.deep.equal(schedule);
  });

  it('parses a JSON array string into an array', () => {
    expect(parseCommandValue('[1,2]')).to.deep.equal([1, 2]);
  });

  it('keeps invalid JSON as text', () => {
    expect(parseCommandValue('{not json')).to.equal('{not json');
  });

  it('converts numeric strings to numbers', () => {
    expect(parseCommandValue('19')).to.equal(19);
    expect(parseCommandValue(19)).to.equal(19);
  });

  it('keeps booleans as booleans', () => {
    expect(parseCommandValue(true)).to.equal(true);
    expect(parseCommandValue(false)).to.equal(false);
  });

  it('keeps plain text and empty values unchanged', () => {
    expect(parseCommandValue('standby')).to.equal('standby');
    expect(parseCommandValue('')).to.equal('');
    expect(parseCommandValue(null)).to.equal(null);
  });
});

describe('buildCommandData', () => {
  const params = [
    { param: 'active', type: 'mixed' },
    { param: 'level', type: 'number' },
    { param: 'name', type: 'mixed' },
  ];

  it('builds the body of a single-parameter command', () => {
    expect(buildCommandData('temperature', '55')).to.deep.equal({ temperature: 55 });
    expect(buildCommandData('', 1)).to.deep.equal({});
  });

  it('keeps the types of a multi-parameter JSON value', () => {
    expect(buildCommandData(params, '{"active":true,"level":"","name":"0815"}')).to.deep.equal({
      active: true,
      level: '',
      name: '0815',
    });
  });

  it('converts quoted numbers for number parameters only', () => {
    expect(buildCommandData(params, '{"level":"1.4","name":"12"}')).to.deep.equal({ level: 1.4, name: '12' });
  });

  it('returns null for a multi-parameter value that is no JSON object', () => {
    expect(buildCommandData(params, '{broken')).to.equal(null);
    expect(buildCommandData(params, '5')).to.equal(null);
  });
});
