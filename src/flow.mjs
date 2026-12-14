import { walk } from './walk.mjs';

const isFunction = (node) =>
  node?.type === 'FunctionDeclaration' ||
  node?.type === 'FunctionExpression' ||
  node?.type === 'ArrowFunctionExpression';

export function owner(node) {
  while (node && !isFunction(node) && node.type !== 'Program') {
    node = node.parent;
  }
  return node;
}

const branch = (a, b) => [a[0] | b[0], a[1] | b[1]];

// Structured forward flow with one bit for each live resource state. Join
// branches by union, retaining exceptional and normal exits through finally.
export function unreleased(body, events) {
  const inactive = 1;
  const live = 2;
  function visit(node, states) {
    if (!node || !states || isFunction(node)) {
      return [states, 0];
    }
    const event = events.get(node);
    if (event) {
      return [event === 'open' ? live : inactive, 0];
    }

    switch (node.type) {
      case 'IfStatement':
      case 'ConditionalExpression': {
        const [next] = visit(node.test, states);
        return branch(visit(node.consequent, next), visit(node.alternate, next));
      }
      case 'LogicalExpression':
        return branch([states, 0], visit(node.right, visit(node.left, states)[0]));
      case 'ReturnStatement':
      case 'ThrowStatement':
        return [0, visit(node.argument, states)[0]];
      case 'TryStatement': {
        let [next, end] = visit(node.block, states);
        if (node.handler) {
          [next, end] = branch([next, end], visit(node.handler.body, states));
        }
        if (!node.finalizer) {
          return [next, end];
        }
        const [out, abrupt] = visit(node.finalizer, next);
        const [resume, replace] = visit(node.finalizer, end);
        return [out, abrupt | resume | replace];
      }
      case 'WhileStatement':
      case 'ForStatement':
      case 'ForOfStatement':
      case 'ForInStatement':
        return branch([states, 0], visit(node.body, states));
      case 'BlockStatement':
      case 'Program':
      case 'SwitchCase': {
        let end = 0;
        for (const item of node.body ?? node.consequent) {
          const [next, abrupt] = visit(item, states);
          end |= abrupt;
          states = next;
          if (!states) {
            break;
          }
        }
        return [states, end];
      }
      case 'SwitchStatement':
        return node.cases.reduce(
          (result, item) => branch(result, visit(item, states)),
          [node.cases.some((item) => !item.test) ? 0 : states, 0],
        );
      default: {
        // Inspect subexpressions in source order, skipping uninvoked closures.
        let end = 0;
        walk(node, (child) => {
          if (child === node) {
            return;
          }
          if (isFunction(child)) {
            return false;
          }
          if (
            !events.has(child) &&
            !['LogicalExpression', 'ConditionalExpression', 'BlockStatement'].includes(child.type)
          ) {
            return;
          }
          const [next, abrupt] = visit(child, states);
          states = next;
          end |= abrupt;
          return false;
        });
        return [states, end];
      }
    }
  }
  return visit(body, inactive).some((state) => (state & live) !== 0);
}
