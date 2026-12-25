/**
 * ESLint rule: at least N blank lines after every function (default 2).
 *
 * Applies to statement lists at module level and inside class bodies:
 *   - function declarations, exported or not;
 *   - variables initialised with a function or arrow function (`const run = async () => {}`);
 *   - class methods, accessors, constructors and function-valued class properties.
 *
 * Prettier collapses multiple blank lines into one ("Prettier collapses multiple blank lines into a
 * single blank line", https://prettier.io/docs/rationale), so this rule is fixable and the format
 * script runs Prettier first and `eslint --fix` second. Overload signatures (TSDeclareFunction)
 * stay attached to their implementation.
 */

/** @param {import('estree').Node | null | undefined} node */
function isFunctionValue(node) {
  return Boolean(node && (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression'));
}


/** @param {any} node */
function isFunctionStatement(node) {
  switch (node.type) {
    case 'FunctionDeclaration':
      return true;
    case 'ExportNamedDeclaration':
    case 'ExportDefaultDeclaration':
      return (
        Boolean(node.declaration && isFunctionStatement(node.declaration)) ||
        isFunctionValue(node.declaration)
      );
    case 'VariableDeclaration':
      return node.declarations.length === 1 && isFunctionValue(node.declarations[0].init);
    case 'MethodDefinition':
      return Boolean(node.value && node.value.body);
    case 'PropertyDefinition':
      return isFunctionValue(node.value);
    default:
      return false;
  }
}


/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'layout',
    docs: { description: 'Require at least N blank lines after each function' },
    fixable: 'whitespace',
    schema: [
      {
        type: 'object',
        properties: { count: { type: 'integer', minimum: 1, maximum: 4 } },
        additionalProperties: false,
      },
    ],
    messages: {
      tooFew: 'Leave at least {{count}} blank lines after a function (found {{found}}).',
    },
  },
  create(context) {
    const count = context.options[0]?.count ?? 2;
    const source = context.sourceCode;

    /** @param {any[]} statements */
    function check(statements) {
      for (let i = 0; i < statements.length - 1; i += 1) {
        const node = statements[i];
        if (!isFunctionStatement(node)) {
          continue;
        }

        // A comment on the function's closing line belongs to the function.
        let end = node;
        let next = source.getTokenAfter(node, { includeComments: true });
        while (next && next.loc.start.line === end.loc.end.line && next.type !== 'Punctuator') {
          end = next;
          next = source.getTokenAfter(next, { includeComments: true });
        }
        if (!next || next.range[0] >= statements[i + 1].range[1]) {
          continue;
        }

        const found = next.loc.start.line - end.loc.end.line - 1;
        if (found >= count) {
          continue;
        }

        const gap = source.text.slice(end.range[1], next.range[0]);
        const indent = gap.slice(gap.lastIndexOf('\n') + 1);
        context.report({
          loc: { start: end.loc.end, end: next.loc.start },
          messageId: 'tooFew',
          data: { count: String(count), found: String(Math.max(found, 0)) },
          fix: (fixer) =>
            fixer.replaceTextRange([end.range[1], next.range[0]], '\n'.repeat(count + 1) + indent),
        });
      }
    }

    return {
      Program: (node) => check(node.body),
      ClassBody: (node) => check(node.body),
    };
  },
};

export default rule;
