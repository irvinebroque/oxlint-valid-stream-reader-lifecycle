# oxlint-valid-stream-reader-lifecycle

Oxlint JS plugin that enforces safe `ReadableStream` reader lifecycles — catching discarded reader handles, paths that exit with a locked stream, and exit paths that block on `await cancel()`.

## The Problem

Acquiring a `ReadableStreamDefaultReader` via `stream.getReader()` locks the underlying stream exclusively to that reader. Mismanaging the reader handle causes hard-to-diagnose production failures:

1. **Discarded reader handles (`stream.getReader().read()`)**: Calling `.read()` directly on `getReader()` drops the reference to the reader, permanently locking the stream so no later code can read, pipe, or cancel it.
2. **Unreleased locks on normal, early-return, or exception paths**: Leaving a function without calling `reader.releaseLock()` in a `finally` block (or transferring the reader to another owner) leaves the stream locked if a read throws, an early `return` fires, or a branch exits unexpectedly. Calling `reader.cancel()` alone does **not** release the lock.
3. **Awaiting `cancel()` on exit paths**: `cancel()` closes the readable side synchronously, but its returned promise waits for the underlying source — including the other branch of a `tee()` or a stalled upstream socket — which may never settle or may reject and **replace** the original error propagating out of a `try`/`finally` block.

## Problematic Code

### Discarding the reader handle

```ts
async function peekChunk(stream: ReadableStream<Uint8Array>) {
  return await stream.getReader().read(); // Error: reader handle is lost; stream stays locked
}
```

### Exiting with the stream still locked

```ts
async function readFirst(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(); // Error: no releaseLock() on exit or throw
  return await reader.read();
}

async function readChecked(stream: ReadableStream<Uint8Array>, abort: boolean) {
  const reader = stream.getReader(); // Error: early return skips releaseLock()
  const { value } = await reader.read();
  if (abort) {
    return null;
  }
  reader.releaseLock();
  return value;
}
```

### Awaiting `cancel()` in `finally` or immediately before returning/throwing

```ts
async function readBounded(stream: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = stream.getReader();
  try {
    const chunk = await reader.read();
    if (chunk.value && chunk.value.byteLength > maxBytes) {
      await reader.cancel(); // Error: blocking cancel right before throw
      throw new Error('Payload too large');
    }
    return chunk.value;
  } finally {
    await reader.cancel(); // Error: can stall finally or mask the thrown error
    reader.releaseLock();
  }
}
```

## Safe Alternatives

### Release the reader in `finally` and kick off non-blocking cancellation

```ts
async function readBounded(stream: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = stream.getReader();
  let completed = false;
  try {
    const chunk = await reader.read();
    if (chunk.value && chunk.value.byteLength > maxBytes) {
      throw new Error('Payload too large');
    }
    completed = true;
    return chunk.value;
  } finally {
    if (!completed) {
      void reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
```

### Guard optional streams and transfer ownership explicitly

```ts
async function readOptional(stream?: ReadableStream<Uint8Array>) {
  const reader = stream?.getReader();
  if (!reader) {
    return null;
  }
  try {
    return await reader.read();
  } finally {
    reader.releaseLock();
  }
}

async function openReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  await reader.read();
  return reader; // Ownership transferred to caller
}
```

### Bound cancellation with a timeout if you need to observe settlement

```ts
async function closeWithinBudget(stream: ReadableStream<Uint8Array>, timeout: Promise<void>) {
  const reader = stream.getReader();
  try {
    await Promise.race([reader.cancel(), timeout]);
  } finally {
    reader.releaseLock();
  }
}
```

## Usage

Install the plugin alongside `oxlint`:

```sh
npm install --save-dev oxlint oxlint-valid-stream-reader-lifecycle
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-valid-stream-reader-lifecycle"],
  "rules": {
    "oxlint-valid-stream-reader-lifecycle/valid-stream-reader-lifecycle": "error"
  }
}
```

### Options

The rule accepts an optional configuration object:

- `blockingCancel` (`boolean`, default `true`): When `true`, flags `await reader.cancel()` and `await stream.cancel()` in `finally` blocks or immediately before a `return` or `throw`. Set `{ "blockingCancel": false }` to check only reader handle retention and lock release.

```json
{
  "jsPlugins": ["oxlint-valid-stream-reader-lifecycle"],
  "rules": {
    "oxlint-valid-stream-reader-lifecycle/valid-stream-reader-lifecycle": [
      "error",
      { "blockingCancel": false }
    ]
  }
}
```

You can also import the standalone rule programmatically:

```js
import { rule } from 'oxlint-valid-stream-reader-lifecycle';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'valid-stream-reader-lifecycle': rule,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
