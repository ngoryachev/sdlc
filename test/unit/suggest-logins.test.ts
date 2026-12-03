import { describe, it, expect } from 'vitest';
import { suggestLogins } from '../../ui/src/lib/logins.js';

describe('suggestLogins: what the Authors field offers', () => {
  it('matches anywhere in the login ignoring case, logins starting with the text first', () => {
    expect(suggestLogins([['big-Ann', 'bob', 'annette'], ['ANNA']], ' aNn ', [])).toEqual(['annette', 'ANNA', 'big-Ann']);
    expect(suggestLogins([['app/dependabot', 'debbie']], 'de', [])).toEqual(['debbie', 'app/dependabot']);
    expect(suggestLogins([['alice']], 'zed', [])).toEqual([]);
  });

  it('offers a login once when several repositories have it, in the first spelling', () => {
    expect(suggestLogins([['Alice', 'bob'], ['alice', 'BOB', 'carol']], '', [])).toEqual(['Alice', 'bob', 'carol']);
  });

  it('leaves out the logins already in the rule, whatever their case', () => {
    expect(suggestLogins([['Alice', 'alina']], 'al', ['aLICE'])).toEqual(['alina']);
  });

  it('has nothing to offer without repositories', () => {
    expect(suggestLogins([], 'a', [])).toEqual([]);
  });
});
