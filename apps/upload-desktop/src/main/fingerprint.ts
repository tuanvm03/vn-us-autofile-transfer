import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';

function readWindowsMachineGuid(): string {
  if (process.platform !== 'win32') {
    return '';
  }
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', timeout: 2500, windowsHide: true },
    );
    const match = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(output);
    return match?.[1]?.trim() ?? '';
  } catch {
    return '';
  }
}

/**
 * Generates a deterministic hardware/OS fingerprint (`vn-win-<32hex>`) conforming to
 * `@autofile/shared` `isValidMachineFingerprint` (16..128 safe ASCII characters).
 */
export function generateMachineFingerprint(): string {
  const machineGuid = readWindowsMachineGuid();
  const cpuModel = os.cpus()[0]?.model ?? 'unknown-cpu';
  const rawIdentity = [
    process.platform,
    os.arch(),
    os.hostname(),
    os.userInfo().username,
    cpuModel,
    String(os.totalmem()),
    machineGuid,
  ].join('|');

  const digest = createHash('sha256').update(rawIdentity).digest('hex').slice(0, 32);
  return `vn-win-${digest}`;
}

export function getDefaultDeviceName(): string {
  const host = os.hostname().trim() || 'WindowsPC';
  const user = os.userInfo().username.trim() || 'Staff';
  return `VN-${host}-${user}`.slice(0, 80);
}
