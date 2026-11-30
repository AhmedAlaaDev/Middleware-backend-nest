import { Injectable } from '@nestjs/common';

import {
  loadMasArYardConfig,
  type MasArYardConfig,
} from './mas-ar-yard.config';

/**
 * Reads the MAS AR Yard configuration when it is needed, not at startup. A corrected
 * file takes effect without a restart, and a missing file closes the gates instead of
 * breaking the server.
 */
@Injectable()
export class MasArYardConfigProvider {
  public current(): { config: MasArYardConfig; source: string | null } {
    return loadMasArYardConfig();
  }
}
