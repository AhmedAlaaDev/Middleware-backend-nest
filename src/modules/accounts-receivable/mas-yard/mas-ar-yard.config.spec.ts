import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  MAS_AR_YARD_CONFIG_PATH_ENV,
  MasArYardConfigError,
  emptyMasArYardConfig,
  loadMasArYardConfig,
  normalizeMasArKey,
  parseMasArYardConfig,
} from './mas-ar-yard.config';

describe('MAS AR Yard configuration', () => {
  it('is closed when no file is named', () => {
    const { config, source } = loadMasArYardConfig({});
    expect(source).toBeNull();
    expect(config).toEqual(emptyMasArYardConfig());
    expect(config.postingProfile).toBeNull();
    expect(config.charges).toEqual({});
  });

  it('is closed when the named file does not exist', () => {
    const { source } = loadMasArYardConfig({
      [MAS_AR_YARD_CONFIG_PATH_ENV]: join(
        tmpdir(),
        'no-such-mas-ar-config.json',
      ),
    });
    expect(source).toBeNull();
  });

  it('refuses a file that exists but is not JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mas-ar-'));
    const path = join(dir, 'config.json');
    writeFileSync(path, '{ not json');
    expect(() =>
      loadMasArYardConfig({ [MAS_AR_YARD_CONFIG_PATH_ENV]: path }),
    ).toThrow(MasArYardConfigError);
  });

  it('normalizes keys the same way as source values', () => {
    const config = parseMasArYardConfig({
      locationBySource: { ' elmas   yard ': '005' },
      charges: {
        in: {
          item: 'Lift on',
          revenueAccount: '415701',
          costCenter: '2401',
          billingCode: 'YD-01',
          verified: true,
        },
      },
      shippingLines: {
        'Hapag  Lloyd': { group: 'Hapag', billingClassification: 'Yard-Hapag' },
      },
    });
    expect(config.locationBySource[normalizeMasArKey('ELMAS YARD')]).toBe(
      '005',
    );
    expect(config.charges[normalizeMasArKey('In ')].verified).toBe(true);
    expect(config.shippingLines[normalizeMasArKey('hapag lloyd')].group).toBe(
      'Hapag',
    );
  });

  it('treats an unset or blank value as not configured', () => {
    const config = parseMasArYardConfig({
      postingProfile: '   ',
      taxable: null,
      dimensions: { salesMan: '' },
    });
    expect(config.postingProfile).toBeNull();
    expect(config.taxable).toBeNull();
    expect(config.dimensions.salesMan).toBeNull();
  });

  it('does not treat a missing verified flag as verified', () => {
    const config = parseMasArYardConfig({
      charges: {
        out: {
          item: 'Lift off',
          revenueAccount: '415101',
          costCenter: '2401',
          billingCode: 'YD-02',
        },
      },
    });
    expect(config.charges.OUT.verified).toBe(false);
  });

  it('rejects wrong types and incomplete mappings', () => {
    expect(() => parseMasArYardConfig([])).toThrow(MasArYardConfigError);
    expect(() => parseMasArYardConfig({ postingProfile: 5 })).toThrow(
      MasArYardConfigError,
    );
    expect(() =>
      parseMasArYardConfig({ charges: { in: { item: 'Lift on' } } }),
    ).toThrow(/revenueAccount/);
    expect(() =>
      parseMasArYardConfig({ customerDefaults: { partyType: 'Company' } }),
    ).toThrow(/partyType/);
    expect(() =>
      parseMasArYardConfig({
        charges: {
          in: {
            item: 'x',
            revenueAccount: '1',
            costCenter: '2',
            billingCode: '3',
            verified: 'yes',
          },
        },
      }),
    ).toThrow(/verified/);
  });
});
