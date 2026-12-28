// Property-based tests (fast-check) for what the installer reads from
// outside: release versions, what an admin types, tokens from the login
// provider, and its own sealed state.
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { suggestSubdomain } from '../src/api';
import { normalizeRecoveryCode } from '../src/auth';
import { fromBase64, safeEqual, seal, toBase64, unseal } from '../src/crypto';
import { base64url, claimsOf, sameIssuer, withoutTrailingSlashes } from '../src/oidc';
import { compareVersions } from '../src/releases';

describe('compareVersions', () => {
  const pre = fc.array(fc.oneof(fc.nat({ max: 20 }).map(String), fc.constantFrom('dev', 'rc', 'beta')), { minLength: 1, maxLength: 3 }).map((p) => p.join('.'));
  const version = fc.tuple(fc.nat({ max: 3 }), fc.nat({ max: 3 }), fc.nat({ max: 120 }), fc.option(pre, { nil: undefined })).map(([a, b, c, p]) => `${a}.${b}.${c}${p ? `-${p}` : ''}`);

  it('a total order: reflexive, antisymmetric, transitive', async () => {
    await fc.assert(
      fc.property(version, version, version, (a, b, c) => {
        expect(compareVersions(a, a)).toBe(0);
        expect(compareVersions(a, b)).toBe(-compareVersions(b, a) || 0);
        if (compareVersions(a, b) <= 0 && compareVersions(b, c) <= 0) expect(compareVersions(a, c)).toBeLessThanOrEqual(0);
      }),
    );
  });

  it('a release above every pre-release of it, below the next patch', async () => {
    await fc.assert(
      fc.property(fc.nat({ max: 3 }), fc.nat({ max: 120 }), pre, (minor, patch, p) => {
        const release = `0.${minor}.${patch}`;
        expect(compareVersions(`${release}-${p}`, release)).toBe(-1);
        expect(compareVersions(release, `0.${minor}.${patch + 1}-${p}`)).toBe(-1);
      }),
    );
  });

  it('dev builds count numerically (dev.10 after dev.9)', async () => {
    await fc.assert(
      fc.property(fc.nat({ max: 1000 }), fc.nat({ max: 1000 }), (x, y) => {
        expect(compareVersions(`0.1.1-dev.${x}`, `0.1.1-dev.${y}`)).toBe(Math.sign(x - y) || 0);
      }),
    );
  });
});

describe('what an admin types', () => {
  it('suggestSubdomain: a usable subdomain for any account name', async () => {
    await fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 80 }), (name) => {
        expect(suggestSubdomain(name)).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
        expect(suggestSubdomain(name).length).toBeLessThanOrEqual(40);
      }),
    );
  });


  it('a recovery code matches however it is typed back', async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/), fc.constantFrom('', ' ', '-', '  '), fc.boolean(), (code, sep, lower) => {
        const typed = code.replace(/-/g, sep);
        expect(normalizeRecoveryCode(lower ? typed.toLowerCase() : typed)).toBe(normalizeRecoveryCode(code));
      }),
    );
    await fc.assert(
      fc.property(fc.string(), (s) => {
        expect(normalizeRecoveryCode(normalizeRecoveryCode(s))).toBe(normalizeRecoveryCode(s));
      }),
    );
  });



});

describe('tokens and sealed state', () => {
  it('claimsOf reads back any claims (accents included) and never throws', async () => {
    const part = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
    await fc.assert(
      fc.property(fc.record({ iss: fc.webUrl(), sub: fc.string(), email: fc.emailAddress(), name: fc.string({ unit: 'grapheme' }) }), (claims) => {
        expect(claimsOf(`${part({ alg: 'RS256' })}.${part(claims)}.sig`)).toEqual(claims);
      }),
    );
    await fc.assert(
      fc.property(fc.string(), (token) => {
        claimsOf(token);
      }),
    );
  });

  it('base64 round-trips any bytes; safeEqual agrees with ===', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), fc.string(), fc.string(), (bytes, a, b) => {
        expect(fromBase64(toBase64(bytes))).toEqual(bytes);
        expect(safeEqual(a, b)).toBe(a === b);
      }),
    );
  });

  it('seal/unseal round-trips any text; another password or salt cannot open it', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: 'grapheme' }), fc.string({ minLength: 1 }), fc.string(), async (text, password, salt) => {
        const sealed = await seal(text, password, salt);
        expect(await unseal(sealed, password, salt)).toBe(text);
        await expect(unseal(sealed, `${password}x`, salt)).rejects.toThrow();
        await expect(unseal(sealed, password, `${salt}x`)).rejects.toThrow();
      }),
      { numRuns: 30 },
    );
  });
});

describe('withoutTrailingSlashes', () => {
  it('takes off every slash at the end and nothing else', async () => {
    await fc.assert(
      fc.property(fc.string(), fc.nat({ max: 5 }), (text, slashes) => {
        const bare = withoutTrailingSlashes(text);
        expect(bare.endsWith('/')).toBe(false);
        expect(/^\/*$/.test(text.slice(bare.length)) && text.startsWith(bare)).toBe(true);
        expect(withoutTrailingSlashes(text + '/'.repeat(slashes))).toBe(bare);
      }),
    );
    expect(withoutTrailingSlashes('https://login.test/realms/a//')).toBe('https://login.test/realms/a');
  });

  it('stays fast on a long run of slashes in the middle', () => {
    const long = `https://login.test${'/'.repeat(200_000)}x`;
    const start = performance.now();
    expect(withoutTrailingSlashes(long)).toBe(long);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('sameIssuer: a slash at the end makes no difference, anything else does', () => {
    expect(sameIssuer('https://login.test/', 'https://login.test')).toBe(true);
    expect(sameIssuer('https://login.test', 'https://login.test//')).toBe(true);
    expect(sameIssuer('https://login.test/other', 'https://login.test')).toBe(false);
    expect(sameIssuer(undefined, 'https://login.test')).toBe(false);
  });
});
