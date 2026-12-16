import { MessageError, message as textMessage } from '../public/message.js';
import { writeFileSync, readFileSync, unlinkSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { alive } from './health.js';

const leaseIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Only called while holding the directory's exclusive OS handle.
function checkPreviousLease(file) {
  let previous;
  try { previous = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw new MessageError(textMessage("error.lease_corrupt"));
  }
  if (!Number.isSafeInteger(previous?.pid) || previous.pid <= 0 || previous.pid > 0x7fffffff) {
    throw new MessageError(textMessage("error.lease_corrupt"));
  }
  // Pre-pipe services wrote only a PID and optionally a timestamp. Keep
  // respecting those owners even when the process probe returns EPERM.
  if (!Object.hasOwn(previous, 'leaseId')) {
    if (alive(previous.pid)) throw new MessageError(textMessage("error.lease_conflict"));
    return;
  }
  // A valid leaseId was written under this same pipe. Acquiring it proves
  // the old lease ended, even if its PID is now reused or inaccessible.
  if (typeof previous.leaseId !== 'string' || !leaseIdPattern.test(previous.leaseId)
    || !Number.isSafeInteger(previous.startedAt) || previous.startedAt <= 0) {
    throw new MessageError(textMessage("error.lease_corrupt"));
  }
}

export async function acquireLease(directory, name) {
  mkdirSync(directory, { recursive: true });
  const canonical = realpathSync.native(directory);
  const identity = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  const key = createHash('sha256').update(identity).update('\0').update(name).digest('hex');
  // libuv uses FILE_FLAG_FIRST_PIPE_INSTANCE on Windows. The OS closes the
  // exclusive handle after a crash; no stale-path deletion owns exclusion.
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\continuer-${key}` : process.platform === 'linux' ? `\0continuer-${key}` : null;
  if (!address) throw new MessageError(textMessage("error.lease_platform"));
  const guard = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    const failed = error => reject(error.code === 'EADDRINUSE' ? new MessageError(textMessage("error.lease_conflict")) : error);
    guard.once('error', failed);
    guard.listen(address, () => { guard.off('error', failed); resolve(); });
  });
  const file = join(canonical, `${name}.lock`), leaseId = randomUUID();
  try {
    checkPreviousLease(file);
    writeFileSync(file, JSON.stringify({ pid: process.pid, leaseId, startedAt: Date.now() }), { mode: 0o600 });
  } catch (error) { await new Promise(resolve => guard.close(resolve)); throw error; }
  guard.unref();
  let released;
  return () => {
    if (released) return released;
    try { if (JSON.parse(readFileSync(file, 'utf8')).leaseId === leaseId) unlinkSync(file); } catch {}
    released = new Promise(resolve => guard.close(resolve));
    return released;
  };
}
