import { rmSync } from 'node:fs';

export default async function globalTeardown() {
  if (process.env.BOT_E2E_TMPDIR_OWNED === '1' && process.env.BOT_E2E_TMPDIR) {
    rmSync(process.env.BOT_E2E_TMPDIR, { recursive: true, force: true });
  }
}
