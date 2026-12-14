import { propertyName } from './ast.mjs';
import { owner, unreleased } from './flow.mjs';
import {
  binding,
  mayEscapeLetter,
  origin,
  sameSlot,
  statementPositions,
  unwrap,
} from './value-origin.mjs';
import { setVisitorKeys } from './walk.mjs';

// cancel() closes the readable side synchronously. Its promise waits for the
// source, including the other branch of a tee, which might never settle.
function onExit(node, positions) {
  const statement = node.parent;
  if (statement.type !== 'ExpressionStatement') {
    return false;
  }
  const block = statement.parent;
  if (block.type === 'BlockStatement') {
    const next = block.body[statementPositions(positions, block).get(statement) + 1];
    if (next?.type === 'ReturnStatement' || next?.type === 'ThrowStatement') {
      return true;
    }
  }
  for (let child = block; child.parent; child = child.parent) {
    if (child.parent.type === 'TryStatement' && child.parent.finalizer === child) {
      return true;
    }
    if (child.type.endsWith('FunctionExpression') || child.type === 'FunctionDeclaration') {
      break;
    }
  }
  return false;
}

export const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require ReadableStream readers to be retained and released in finally on all paths, and disallow awaiting cancel() on exit.',
      url: 'https://github.com/irvinebroque/oxlint-valid-stream-reader-lifecycle',
    },
    schema: [
      {
        type: 'object',
        properties: { blockingCancel: { type: 'boolean' } },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const source = context.sourceCode;
    setVisitorKeys(source.visitorKeys);
    const { text } = source;
    const escaped = mayEscapeLetter(text);
    if (!text.includes('getReader') && !escaped) {
      return {};
    }
    const checkBlocking =
      context.options[0]?.blockingCancel !== false &&
      text.includes('await') &&
      (text.includes('cancel') || escaped);
    const positions = new WeakMap();
    const streams = new Map();
    const exits = [];

    function warnBlocking(node) {
      context.report({
        node,
        message:
          'Waiting for stream cancellation can stall this exit or replace its error. Start cancellation with a rejection handler and release the reader lock in finally.',
      });
    }

    return {
      CallExpression(node) {
        const name = propertyName(node.callee);
        if (checkBlocking && name === 'getReader') {
          const scope = source.getScope(node).variableScope;
          if (!streams.has(scope)) {
            streams.set(scope, []);
          }
          streams.get(scope).push(origin(source, node.callee.object));
        }
        const get = unwrap(node.callee.object);
        if (
          name === 'read' &&
          get?.type === 'CallExpression' &&
          propertyName(get.callee) === 'getReader'
        ) {
          context.report({
            node: get,
            message: 'Keep the reader handle and release the lock in finally.',
          });
        }
      },
      VariableDeclarator(node) {
        const acquire = unwrap(node.init);
        if (
          acquire?.type !== 'CallExpression' ||
          propertyName(acquire.callee) !== 'getReader' ||
          node.id.type !== 'Identifier' ||
          node.parent.kind !== 'const'
        ) {
          return;
        }
        const root = owner(node);
        const events = new Map([[acquire, 'open']]);
        const aliases = [node.id];
        let read = false;
        for (const id of aliases) {
          for (const ref of binding(source, id)?.references ?? []) {
            if (ref.init) {
              continue;
            }
            let value = ref.identifier;
            while (unwrap(value.parent) === value) {
              value = value.parent;
            }
            const p = value.parent;
            // A return, opaque consumer, or closure can take over the stream.
            if (owner(p) !== root) {
              return;
            }
            if (
              p.type === 'VariableDeclarator' &&
              p.init === value &&
              p.parent.kind === 'const' &&
              p.id.type === 'Identifier'
            ) {
              if (!aliases.includes(p.id)) {
                aliases.push(p.id);
              }
            } else if (
              p.type === 'ReturnStatement' ||
              (p.type === 'CallExpression' && p.arguments.includes(value))
            ) {
              events.set(value, 'transfer');
            } else if (
              p.type === 'MemberExpression' &&
              p.object === value &&
              p.parent.type === 'CallExpression'
            ) {
              if (propertyName(p) === 'releaseLock') {
                events.set(p.parent, 'close');
              }
              if (propertyName(p) === 'read') {
                read = true;
              }
            } else if (
              p.type === 'UnaryExpression' &&
              p.operator === '!' &&
              p.parent.type === 'IfStatement' &&
              p.parent.test === p
            ) {
              events.set(p.parent.consequent, 'absent');
            } else if (p.type !== 'MemberExpression' && p.type !== 'UnaryExpression') {
              return;
            }
          }
        }
        if (read && unreleased(root.type === 'Program' ? root : root.body, events)) {
          context.report({
            node: acquire,
            message:
              'A path exits with the stream still locked. Release the reader in finally, including after cancellation.',
          });
        }
      },
      ...(checkBlocking
        ? {
            AwaitExpression(node) {
              let call = origin(source, node.argument);
              if (call.type === 'CallExpression' && propertyName(call.callee) === 'catch') {
                call = origin(source, call.callee.object);
              }
              if (
                call.type !== 'CallExpression' ||
                propertyName(call.callee) !== 'cancel' ||
                !onExit(node, positions)
              ) {
                return;
              }
              const receiver = origin(source, call.callee.object);
              if (
                receiver.type === 'CallExpression' &&
                propertyName(receiver.callee) === 'getReader'
              ) {
                warnBlocking(node);
              } else {
                exits.push({ node, receiver });
              }
            },
            'Program:exit'() {
              // Early exits (such as an oversized declaration) can precede getReader.
              for (const { node, receiver } of exits) {
                const readers = streams.get(source.getScope(node).variableScope);
                if (readers?.some((stream) => sameSlot(source, receiver, stream))) {
                  warnBlocking(node);
                }
              }
            },
          }
        : null),
    };
  },
};

export default {
  meta: { name: 'oxlint-valid-stream-reader-lifecycle' },
  rules: { 'valid-stream-reader-lifecycle': rule },
};
