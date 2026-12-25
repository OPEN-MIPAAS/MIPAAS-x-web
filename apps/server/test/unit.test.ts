/**
 * Unit tests against published reference values: the Fernet spec vector, RFC 6238 Appendix B,
 * Werkzeug-format hashes produced by Python's hashlib, and the clinical calculators.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cha2ds2va } from '../src/modules/clinical-tools/calculators/cha2ds2va.ts';
import { ckdEpi2021, egfr } from '../src/modules/clinical-tools/calculators/egfr.ts';
import { news2, news2Input } from '../src/modules/clinical-tools/calculators/news2.ts';
import { fernetDecrypt, fernetEncrypt, InvalidFernetToken } from '../src/lib/crypto/fernet.ts';
import { hashPassword, needsRehash, verifyPassword } from '../src/lib/crypto/password.ts';
import { safeEqual } from '../src/lib/crypto/tokens.ts';
import { base32Decode, base32Encode, hotp } from '../src/lib/crypto/totp.ts';
import { containsPattern } from '../src/lib/coerce.ts';
import { boundedJson, parseJson } from '../src/lib/json.ts';
import { contentDisposition } from '../src/lib/http.ts';
import { parseDateTime, parseDay } from '../src/lib/time.ts';
import { safeFilename, sniffType } from '../src/lib/uploads.ts';
import { roundHalfEven } from '../src/modules/patient/ehr.service.ts';

describe('Fernet (https://github.com/fernet/spec, generate.json)', () => {
  const secret = 'cw_0x689RpI-jtRR7oE8h_eQsKImvJapLeSbXpwF4e4=';
  const token =
    'gAAAAAAdwJ6wAAECAwQFBgcICQoLDA0ODy021cpGVWKZ_eEwCGM4BLLF_5CV9dOPmrhuVUPgJobwOz7JcbmrR64jVmpU4IwqDA==';

  it('produces the spec token for the spec inputs', () => {
    const iv = Buffer.from([...Array(16).keys()]);
    assert.equal(fernetEncrypt(secret, 'hello', { iv, timeSeconds: 499162800 }), token);
  });

  it('decrypts it and rejects a tampered token', () => {
    assert.equal(fernetDecrypt(secret, token), 'hello');
    const tampered = `${token.slice(0, 40)}${token[40] === 'A' ? 'B' : 'A'}${token.slice(41)}`;
    assert.throws(() => fernetDecrypt(secret, tampered), InvalidFernetToken);
  });
});

describe('TOTP (RFC 6238 Appendix B, SHA-1)', () => {
  it('matches every SHA-1 test vector', () => {
    const key = Buffer.from('12345678901234567890');
    const vectors: [number, string][] = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ];
    for (const [time, code] of vectors) {
      assert.equal(hotp(key, Math.floor(time / 30), 8), code, `T=${time}`);
    }
  });

  it('round-trips base32 (RFC 4648)', () => {
    assert.equal(base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI');
    assert.equal(base32Decode('mzxw6ytboi======').toString(), 'foobar');
  });
});

describe('passwords (Werkzeug format)', () => {
  // Generated with Python hashlib, exactly as Werkzeug's generate_password_hash does.
  const legacyScrypt =
    'scrypt:32768:8:1$aB3dE5gH7jK9mN1p$d35b9461dc97d3123429319ba79dda7fb770c11e3231184288b649afb7b6c355662c9ffefe2f92f0a931e6f50ccf2bbd73246169c3fdc9da49009d8a97583f3d';
  const legacyPbkdf2 =
    'pbkdf2:sha256:600000$aB3dE5gH7jK9mN1p$e37a9e5d70e3a5754269bc8fc47e57b3c3b7191445862a6965d042ac6d343d5c';

  it('verifies hashes created by the Python API and asks to upgrade them', async () => {
    for (const stored of [legacyScrypt, legacyPbkdf2]) {
      assert.equal(await verifyPassword(stored, 'Correct-horse-9'), true);
      assert.equal(await verifyPassword(stored, 'correct-horse-9'), false);
      assert.equal(needsRehash(stored), true);
    }
  });

  it('creates hashes with the OWASP scrypt setting (N=2^15, r=8, p=3)', async () => {
    const stored = await hashPassword('Correct-horse-9');
    assert.match(stored, /^scrypt:32768:8:3\$[A-Za-z0-9]{16}\$[0-9a-f]{128}$/u);
    assert.equal(await verifyPassword(stored, 'Correct-horse-9'), true);
    assert.equal(needsRehash(stored), false);
  });

  it('refuses malformed hashes and oversized passwords without throwing', async () => {
    assert.equal(await verifyPassword('garbage', 'x'), false);
    assert.equal(await verifyPassword('scrypt:1048577:8:1$s$00', 'x'), false);
    assert.equal(await verifyPassword(legacyScrypt, 'x'.repeat(5000)), false);
  });
});

describe('NEWS2 (RCP 2017, Charts 1 and 2)', () => {
  const normal = news2Input.parse({
    respiration_rate: 16,
    spo2: 97,
    on_oxygen: false,
    systolic_bp: 120,
    pulse: 70,
    consciousness: 'alert',
    temperature_c: 37,
  });

  it('scores a normal set of observations 0 (low risk)', () => {
    const result = news2(normal);
    assert.equal(result.score, 0);
    assert.equal(result.clinical_risk, 'low');
    assert.equal(result.response, 'Ward-based response');
  });

  it('scores each band edge as Chart 1 does', () => {
    const score = (patch: Partial<typeof normal>) => news2({ ...normal, ...patch }).score;
    assert.equal(score({ respiration_rate: 8 }), 3);
    assert.equal(score({ respiration_rate: 9 }), 1);
    assert.equal(score({ respiration_rate: 21 }), 2);
    assert.equal(score({ respiration_rate: 25 }), 3);
    assert.equal(score({ spo2: 91 }), 3);
    assert.equal(score({ spo2: 93 }), 2);
    assert.equal(score({ spo2: 95 }), 1);
    assert.equal(score({ systolic_bp: 90 }), 3);
    assert.equal(score({ systolic_bp: 100 }), 2);
    assert.equal(score({ systolic_bp: 110 }), 1);
    assert.equal(score({ systolic_bp: 220 }), 3);
    assert.equal(score({ pulse: 40 }), 3);
    assert.equal(score({ pulse: 50 }), 1);
    assert.equal(score({ pulse: 110 }), 1);
    assert.equal(score({ pulse: 130 }), 2);
    assert.equal(score({ pulse: 131 }), 3);
    assert.equal(score({ temperature_c: 35.0 }), 3);
    assert.equal(score({ temperature_c: 36.0 }), 1);
    assert.equal(score({ temperature_c: 38.1 }), 1);
    assert.equal(score({ temperature_c: 39.1 }), 2);
    assert.equal(score({ consciousness: 'new_confusion' }), 3);
    assert.equal(score({ on_oxygen: true }), 2);
  });

  it('uses SpO2 Scale 2 with the oxygen bands', () => {
    const scale2 = (spo2: number, onOxygen: boolean) =>
      news2({ ...normal, spo2, spo2_scale: 2, on_oxygen: onOxygen }).parameters.spo2;
    assert.equal(scale2(83, false), 3);
    assert.equal(scale2(85, false), 2);
    assert.equal(scale2(87, false), 1);
    assert.equal(scale2(90, true), 0);
    assert.equal(scale2(95, false), 0);
    assert.equal(scale2(93, true), 1);
    assert.equal(scale2(96, true), 2);
    assert.equal(scale2(98, true), 3);
  });

  it('applies the Chart 2 triggers, including a single red score', () => {
    const red = news2({ ...normal, consciousness: 'voice' });
    assert.equal(red.score, 3);
    assert.equal(red.clinical_risk, 'low-medium');
    assert.equal(red.response, 'Urgent ward-based response');
    assert.equal(
      news2({ ...normal, respiration_rate: 22, pulse: 115, temperature_c: 38.5 }).clinical_risk,
      'medium',
    );
    assert.equal(news2({ ...normal, respiration_rate: 26, spo2: 90, on_oxygen: true }).clinical_risk, 'high');
  });
});

describe('eGFR (CKD-EPI 2021) and KDIGO categories', () => {
  it('matches an independent implementation of the published equation', () => {
    // Reference values computed separately from the NKF equation.
    const cases: [number, number, 'female' | 'male', number][] = [
      [0.8, 50, 'female', 89.707],
      [1.0, 60, 'male', 86.163],
      [2.5, 70, 'male', 26.964],
      [0.5, 30, 'female', 129.317],
      [5.0, 80, 'female', 8.255],
    ];
    for (const [scr, age, sex, expected] of cases) {
      assert.ok(Math.abs(ckdEpi2021(scr, age, sex) - expected) < 0.001, `${scr} ${age} ${sex}`);
    }
  });

  it('converts umol/L and assigns the GFR category', () => {
    const result = egfr({ serum_creatinine: 88.4, unit: 'umol/L', age: 60, sex: 'male' });
    assert.equal(result.serum_creatinine_mg_dl, 1);
    assert.equal(result.egfr, 86);
    assert.equal(result.gfr_category, 'G2');
    assert.equal(egfr({ serum_creatinine: 2.5, unit: 'mg/dL', age: 70, sex: 'male' }).gfr_category, 'G4');
    assert.equal(egfr({ serum_creatinine: 5, unit: 'mg/dL', age: 80, sex: 'female' }).gfr_category, 'G5');
    assert.equal(egfr({ serum_creatinine: 0.5, unit: 'mg/dL', age: 30, sex: 'female' }).gfr_category, 'G1');
  });
});

describe('CHA2DS2-VA (2024 ESC, Table 10)', () => {
  const none = {
    age: 50,
    chronic_heart_failure: false,
    hypertension: false,
    diabetes: false,
    prior_stroke_tia_thromboembolism: false,
    vascular_disease: false,
  };

  it('weights age and prior stroke 2 and has no sex criterion', () => {
    assert.equal(cha2ds2va(none).score, 0);
    assert.equal(cha2ds2va({ ...none, age: 65 }).score, 1);
    assert.equal(cha2ds2va({ ...none, age: 75 }).score, 2);
    assert.equal(cha2ds2va({ ...none, prior_stroke_tia_thromboembolism: true }).score, 2);
    const all = cha2ds2va({
      age: 80,
      chronic_heart_failure: true,
      hypertension: true,
      diabetes: true,
      prior_stroke_tia_thromboembolism: true,
      vascular_disease: true,
    });
    assert.equal(all.score, 8);
  });

  it('quotes the guideline statement for the score', () => {
    assert.match(cha2ds2va({ ...none, hypertension: true }).guideline_statement, /should be considered/u);
    assert.match(
      cha2ds2va({ ...none, hypertension: true, diabetes: true }).guideline_statement,
      /are recommended/u,
    );
  });
});

describe('input handling helpers', () => {
  it('escapes LIKE wildcards so a search for % matches only %', () => {
    assert.equal(containsPattern('50%_off\\'), '%50\\%\\_off\\\\%');
  });

  it('never stores truncated JSON', () => {
    const big = boundedJson({ text: 'x'.repeat(5000) });
    assert.deepEqual(JSON.parse(big), { truncated: true, original_length: 5011 });
    assert.equal(parseJson('{"broken', null), null);
  });

  it('builds a header-safe Content-Disposition', () => {
    const header = contentDisposition('rëport"\r\nX-Evil: 1.pdf', true);
    assert.ok(!header.includes('\r') && !header.includes('\n'));
    assert.match(header, /^attachment; filename="/u);
    assert.match(header, /filename\*=UTF-8''r%C3%ABport/u);
  });

  it('cleans file names and sniffs types by content, not by name', () => {
    assert.equal(safeFilename('../../etc/passwd'), 'passwd');
    assert.equal(safeFilename('C:\\Users\\me\\scan (1).dcm'), 'scan _1_.dcm');
    assert.equal(sniffType(Buffer.from('%PDF-1.7 ...'))?.contentType, 'application/pdf');
    assert.equal(sniffType(Buffer.from('<html>')), null);
  });

  it('parses dates strictly and date-times as UTC without an offset', () => {
    assert.equal(parseDay('2024-02-29', 'd'), '2024-02-29');
    assert.throws(() => parseDay('2023-02-29', 'd'));
    assert.throws(() => parseDay('1850-01-01', 'd'));
    assert.equal(parseDateTime('2026-01-02T03:04', 't')?.toISOString(), '2026-01-02T03:04:00.000Z');
    assert.equal(parseDateTime('2026-01-02T03:04:05+05:30', 't')?.toISOString(), '2026-01-01T21:34:05.000Z');
    assert.throws(() => parseDateTime('tomorrow', 't'));
  });

  it('rounds halves to even like the Python API', () => {
    assert.deepEqual([0.5, 1.5, 2.5, 2.4, 2.6].map(roundHalfEven), [0, 2, 2, 2, 3]);
  });

  it('compares secrets in constant time', () => {
    assert.equal(safeEqual('abc', 'abc'), true);
    assert.equal(safeEqual('abc', 'abd'), false);
    assert.equal(safeEqual('abc', 'abcd'), false);
  });
});
