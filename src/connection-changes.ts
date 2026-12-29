import { withoutKey } from "./without-key";

export class ConnectionChangeError extends Error {}

const longestWait = 30_000;

export function inOrder<T>(queue: string, name: string, run: () => T | Promise<T>): Promise<T> {
  const queues = globalThis as typeof globalThis & { [key: symbol]: Promise<void> | undefined };
  const slot = Symbol.for(queue);
  const previous = queues[slot] ?? Promise.resolve();
  const tooLate = () => new ConnectionChangeError(
    `Another change to the ${name} connection is still running. Nothing was changed. Try again.`,
  );
  const asked = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(tooLate()), longestWait);
  });
  const result = Promise.race([previous, timeout]).finally(() => clearTimeout(timer)).then(() => {
    // A blocked process runs its timers late, so the time is read again before the start.
    if (performance.now() - asked >= longestWait) throw tooLate();
    return run();
  });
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

/** The service checks a key before it stores it. A timeout or a server error can also follow a stored key. */
function refusedKey(error: unknown) {
  const { status } = (error ?? {}) as { status?: unknown };
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408;
}

export async function saveKey<T>(
  name: string,
  key: string,
  ops: Operations & { writeSettings(): T },
): Promise<T> {
  const unknown = "It could not be checked what is stored now.";
  const unchanged = "Nothing was saved. The earlier connection was not changed.";
  function fail(reason: string, state: string): never {
    throw new ConnectionChangeError(withoutKey(`${reason} ${state}`.trim(), key));
  }

  let before: Copy | null;
  try {
    before = ops.readPointer();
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
    return fail(reason, before ? `Nothing was saved, and ${name} is disconnected.` : "Nothing was saved.");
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
    // Nothing was written. The same key can be there from before, and it is refused now.
    if (refusedKey(error)) return failed(message(error));
    rejection = message(error);
  }
  // An import can succeed even when its reply is lost.
  const readback = await ops.readKey().catch(() => null);
  if (readback !== key) {
    // Nothing proves that this save wrote the stored key, so it stays: it can be an older one.
    if (rejection !== undefined) {
      if (readback) return failed(rejection);
      // No key and an unreadable one give the same answer: claim nothing about a copy.
      if (!matches(before, ops.own)) {
        return fail(rejection, before ? "The earlier connection was not changed." : "");
      }
    }
    // The pointer says that its key was verified. This one can be the new key, so no call may use it.
    if (matches(before, ops.own)) await confirmed(ops.clearPointers);
    return failed(
      rejection ?? "Nango credential verification failed: the readback value did not match the saved credential.",
      true,
      `The ${name} connection could not be removed and may use a key that was not verified. Disconnect it and save the key again.`,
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
    if (!matches(now, ops.own)) {
      // After a refused import the same key can be one that was there before, so it stays.
      const deleted = rejection === undefined && await confirmed(() => ops.deleteCopy(ops.own));
      return failed(reason, !deleted);
    }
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
  try {
    const saved = ops.readPointer();
    // Only the pointer knows the address of another copy, so it stays until that copy is gone.
    if (saved && !matches(saved, ops.own)) await ops.deleteCopy(saved);
    if (!(await confirmed(ops.clearPointers)) && ops.readPointer()) throw failure;
  } catch {
    throw failure;
  }

  const cleared = await confirmed(ops.clearSettings);
  if (!(await confirmed(() => ops.deleteCopy(ops.own)))) {
    const detail = cleared ? "" : ", but its settings could not be cleared";
    throw new ConnectionChangeError(
      `${name} is disconnected here${detail}. The copy of the key at the connection service may still exist.`,
    );
  }
  if (!cleared) {
    throw new ConnectionChangeError(`${name} is disconnected, but its settings could not be cleared. Try again.`);
  }
}
