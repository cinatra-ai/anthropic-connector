import { withoutKey } from "./without-key";

export class ConnectionChangeError extends Error {}

export function inOrder<T>(queue: string, name: string, run: () => T | Promise<T>): Promise<T> {
  const queues = globalThis as typeof globalThis & { [key: symbol]: Promise<void> | undefined };
  const slot = Symbol.for(queue);
  const previous = queues[slot] ?? Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConnectionChangeError(
      `Another change to the ${name} connection is still running. Nothing was changed. Try again.`,
    )), 30_000);
  });
  const result = Promise.race([previous, timeout]).finally(() => clearTimeout(timer)).then(run);
  // A timed-out waiter must not let the next change pass its predecessor.
  queues[slot] = Promise.allSettled([previous, result]).then(() => {});
  return result;
}

type Copy = { providerConfigKey: string; connectionId: string };

type Operations = {
  own: Copy;
  readPointer(): Copy | null;
  setup(): Promise<unknown>;
  importKey(key: string): Promise<unknown>;
  readKey(): Promise<string | null>;
  writePointer(): Promise<unknown>;
  clearPointers(): Promise<unknown>;
  deleteCopy(copy: Copy): Promise<unknown>;
  clearSettings(): void;
};

function matches(pointer: Copy | null, own: Copy) {
  return pointer?.providerConfigKey === own.providerConfigKey && pointer.connectionId === own.connectionId;
}

async function confirmed(change: () => unknown) {
  try {
    await change();
    return true;
  } catch {
    return false;
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function saveKey<T>(
  name: string,
  key: string,
  ops: Operations & { writeSettings(): T },
): Promise<T> {
  const unknown = "It could not be checked what is stored now.";
  const unchanged = "Nothing was saved. The earlier connection was not changed.";
  function fail(reason: string, state: string): never {
    throw new ConnectionChangeError(withoutKey(`${reason} ${state}`, key));
  }

  let used: boolean;
  try {
    used = matches(ops.readPointer(), ops.own);
  } catch {
    return fail("The connection could not be stored.", unknown);
  }

  function failed(reason: string, copyMayRemain = false, ifOwn = unchanged): never {
    let now;
    try {
      now = ops.readPointer();
    } catch {
      return fail(reason, unknown);
    }
    if (matches(now, ops.own)) return fail(reason, ifOwn);
    if (now) {
      return fail(reason, copyMayRemain
        ? "The earlier connection was not changed. A copy of the new key may still exist at the connection service."
        : unchanged);
    }
    if (copyMayRemain) {
      return fail(reason, `${name} is not connected. A copy of the key may still exist at the connection service.`);
    }
    return fail(reason, used ? `Nothing was saved, and ${name} is disconnected.` : "Nothing was saved.");
  }

  try {
    await ops.setup();
  } catch (error) {
    return failed(message(error));
  }

  let rejection: string | undefined;
  try {
    await ops.importKey(key);
  } catch (error) {
    rejection = message(error);
  }
  // An import can succeed even when its reply is lost.
  const readback = await ops.readKey().catch(() => null);
  const remove = () => confirmed(() => ops.deleteCopy(ops.own));
  if (readback !== key) {
    if (rejection !== undefined) {
      if (!used) return failed(rejection, !(await remove()));
      return failed(rejection, false, readback ? unchanged :
        "The connection service did not show which key it keeps. Check the connection.");
    }
    if (used) await confirmed(ops.clearPointers);
    const deleted = await remove();
    return failed(
      "Nango credential verification failed: the readback value did not match the saved credential.",
      !deleted,
      deleted
        ? `The ${name} connection has no key any more. Disconnect it and save the key again.`
        : `The ${name} connection could not be removed and may use a key that was not verified. Disconnect it and save the key again.`,
    );
  }

  try {
    await ops.writePointer();
  } catch {
    const reason = "The connection could not be stored.";
    let now;
    try {
      now = ops.readPointer();
    } catch {
      return fail(reason, unknown);
    }
    if (!matches(now, ops.own)) return failed(reason, !(await remove()));
  }

  try {
    return await ops.writeSettings();
  } catch {
    throw new ConnectionChangeError(withoutKey(
      `The ${name} key is saved and in use, but the settings could not be written.`, key,
    ));
  }
}

export async function disconnect(name: string, ops: Operations) {
  const failure = new ConnectionChangeError(`The ${name} connection could not be removed. Try again.`);
  let saved: Copy | null;
  try {
    saved = ops.readPointer();
    if (!(await confirmed(ops.clearPointers)) && ops.readPointer()) throw failure;
  } catch {
    throw failure;
  }

  const cleared = await confirmed(ops.clearSettings);
  const remove = (copy: Copy) => confirmed(() => ops.deleteCopy(copy));
  const otherDeleted = !saved || matches(saved, ops.own) || await remove(saved);
  const ownDeleted = await remove(ops.own);
  if (!otherDeleted || !ownDeleted) {
    const detail = cleared ? "" : ", but its settings could not be cleared";
    throw new ConnectionChangeError(
      `${name} is disconnected here${detail}. The copy of the key at the connection service may still exist.`,
    );
  }
  if (!cleared) {
    throw new ConnectionChangeError(`${name} is disconnected, but its settings could not be cleared. Try again.`);
  }
}
