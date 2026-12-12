import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAst } from 'vite';
import { describe, expect, it } from 'vitest';

// The Mini App has no build step and no browser in the tests, so one mistake slipped past everything else: the DOM's
// replaceChildren() and append() print a null or false argument as the word "null" or "false". `h()` leaves such
// children out, but a direct call does not. This reads public/app.js and finds every call that could pass one.

const NODE_METHODS = new Set(['replaceChildren', 'append', 'prepend', 'before', 'after', 'replaceWith']);

type Node = { type: string; start: number; end: number; [key: string]: any };

function mayBeEmpty(node: Node): boolean {
  switch (node.type) {
    case 'ParenthesizedExpression': return mayBeEmpty(node.expression);
    case 'Literal': return node.value === null || node.value === false || node.value === undefined;
    case 'Identifier': return node.name === 'undefined';
    case 'ConditionalExpression': return mayBeEmpty(node.consequent) || mayBeEmpty(node.alternate);
    case 'LogicalExpression': return node.operator === '&&' || mayBeEmpty(node.right);
    default: return false;
  }
}

/** Every argument of replaceChildren / append and friends that may be null, undefined, false or a bare `&&`. */
export function offenders(source: string): string[] {
  const found: string[] = [];
  const flag = (arg: Node) => found.push(`line ${source.slice(0, arg.start).split('\n').length}: ${source.slice(arg.start, arg.end).replace(/\s+/g, ' ').slice(0, 80)}`);
  const visit = (node: any) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' && NODE_METHODS.has(node.callee.property?.name)) {
      for (const arg of node.arguments as Node[]) {
        if (arg.type === 'SpreadElement') {
          // A spread of a list written out in place: look at what is in it. Other spreads are lists that were built from nodes.
          let list = arg.argument as Node;
          while (list.type === 'ParenthesizedExpression') list = list.expression;
          if (list.type === 'ArrayExpression') for (const item of list.elements as Node[]) if (item && item.type !== 'SpreadElement' && mayBeEmpty(item)) flag(item);
        } else if (mayBeEmpty(arg)) flag(arg);
      }
    }
    for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value);
  };
  visit(parseAst(source));
  return found;
}

describe('the Mini App never prints "null"', () => {
  it('passes nothing that can be null or false to replaceChildren, append and friends', () => {
    const source = readFileSync(join(import.meta.dirname, '../public/app.js'), 'utf8');
    expect(offenders(source)).toEqual([]);
  });

  it('would notice the mistake (so a pass means something)', () => {
    expect(offenders("box.replaceChildren(h('a'), cond ? h('b') : null)")).toHaveLength(1);
    expect(offenders("box.replaceChildren(h('a'), cond && h('b'))")).toHaveLength(1);
    expect(offenders("box.append(x ? 'one' : false)")).toHaveLength(1);
    expect(offenders("box.replaceChildren(...[h('a'), maybe ? h('b') : null])")).toHaveLength(1);
    expect(offenders("box.replaceChildren(h('a'), (cond ? h('b') : null))")).toHaveLength(1);
  });

  it('shows the Back link in a browser tab, where Telegram’s own back button is only a stub', () => {
    // Telegram's script defines a BackButton even outside Telegram, so "has a BackButton" cannot decide it.
    const source = readFileSync(join(import.meta.dirname, '../public/app.js'), 'utf8');
    const line = source.split('\n').find((l) => l.startsWith('const backLink ='));
    expect(line, 'backLink is defined on one line').toBeTruthy();
    expect(line).toContain('inTelegram');
  });

  it('leaves alone what is safe', () => {
    expect(offenders("box.replaceChildren(h('a'), ...rows.map((r) => h('b', null, r)), ...(more ? [h('c')] : []))")).toEqual([]);
    expect(offenders('box.replaceChildren(...[a, b].flat(Infinity).filter(Boolean))')).toEqual([]);
    expect(offenders('box.append(child instanceof Node ? child : document.createTextNode(String(child)))')).toEqual([]);
    expect(offenders("fill(box, h('a'), cond ? h('b') : null)")).toEqual([]);
    expect(offenders("h('div', null, cond ? h('b') : null)")).toEqual([]);
  });
});
