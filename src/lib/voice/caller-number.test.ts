import { describe, expect, it } from 'vitest';
import { callerSpellings } from './caller-number';

describe('callerSpellings', () => {
  it('knows an Indian number with and without the trunk zero, and 00 for +', () => {
    for (const written of ['919000012345', '9109000012345', '00919000012345']) expect(callerSpellings(written)).toEqual(['919000012345', '9109000012345']);
  });

  it('guesses nothing in other countries or for a short number: there the zero makes another number', () => {
    for (const phone of ['393461234567', '3903461234567', '4931234567', '49301234567', '9012345', '12345', '91'])
      expect(callerSpellings(phone)).toEqual([phone]);
  });
});
