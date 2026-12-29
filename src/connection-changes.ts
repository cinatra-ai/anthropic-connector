export class ConnectionChangeError extends Error {}

type Copy = { providerConfigKey: string; connectionId: string };

type Operations = {
  own: Copy;
  readPointer(): Copy | null;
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
