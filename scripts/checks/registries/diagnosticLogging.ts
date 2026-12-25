import assert from 'node:assert/strict';

import { parseSync, Visitor } from 'oxc-parser';

import {
  ACTIVE_LOG_MESSAGES,
  LOG_BOOLEAN_FIELDS,
  LOG_NUMBER_FIELDS,
  LOG_STRING_FIELDS,
} from '../../../src/backend/services/diagnostics/diagnosticLogSchema.ts';

export const REPORT_APP_FAILURE_OWNERS = new Set([
  'src/shared/core/logger/appFailureReporting.ts',
  'src/frontend/components/ErrorBoundary/index.tsx',
  'src/bootstrap/components/AppBootstrapProvider/index.tsx',
  'src/bootstrap/runtime/diagnosticRecording.ts',
  'src/backend/data/db/DbService.ts',
  'src/backend/ai/agent/host/DurableAgentHost.ts',
  'src/backend/services/jobs/runtime/index.ts',
]);

type AstNode = { type: string; [key: string]: unknown };

function unwrapExpression(node: AstNode): AstNode {
  let current = node;
  while (
    current.type === 'ChainExpression' ||
    current.type === 'TSAsExpression' ||
    current.type === 'TSTypeAssertion' ||
    current.type === 'TSNonNullExpression' ||
    current.type === 'ParenthesizedExpression'
  ) {
    const inner = current.expression as AstNode | undefined;
    if (!inner) break;
    current = inner;
  }
  return current;
}

function isStringErrorExpression(rawNode: AstNode): boolean {
  const node = unwrapExpression(rawNode);
  if (node.type === 'Literal' && typeof node.value === 'string') return true;
  if (node.type === 'TemplateLiteral') return true;
  if (
    node.type === 'CallExpression' &&
    (node.callee as { type?: string; name?: string } | undefined)?.type === 'Identifier' &&
    (node.callee as { name?: string }).name === 'String'
  ) {
    return true;
  }
  if (
    node.type === 'MemberExpression' &&
    (node.property as { type?: string; name?: string } | undefined)?.type === 'Identifier' &&
    (node.property as { name?: string }).name === 'message'
  ) {
    return true;
  }
  if (node.type === 'ConditionalExpression') {
    return (
      isStringErrorExpression(node.consequent as AstNode) ||
      isStringErrorExpression(node.alternate as AstNode)
    );
  }
  return false;
}

export function validateDiagnosticLoggingFiles(
  files: readonly { relPath: string; code: string }[],
  activeMessages: ReadonlySet<string> = ACTIVE_LOG_MESSAGES,
): void {
  const matchedMessages = new Set<string>();
  const stringErrorOffenders: string[] = [];
  const fieldTypeOffenders: string[] = [];
  const reportFailureOffenders: string[] = [];

  for (const { relPath, code } of files) {
    if (
      relPath !== 'src/backend/services/diagnostics/diagnosticLogSchema.ts' &&
      relPath !== 'src/backend/services/diagnostics/diagnosticMetadata.ts'
    ) {
      for (const message of activeMessages) {
        if (code.includes(message)) matchedMessages.add(message);
      }
    }

    const needsAst =
      code.includes('.warn(') ||
      code.includes('.error(') ||
      code.includes('.info(') ||
      code.includes('reportAppFailure') ||
      code.includes('appFailureReporting');
    if (!needsAst) continue;

    const ast = parseSync(relPath, code).program;
    new Visitor({
      ImportDeclaration(node) {
        if (REPORT_APP_FAILURE_OWNERS.has(relPath)) return;
        const source = typeof node.source?.value === 'string' ? node.source.value : '';
        if (!source.endsWith('appFailureReporting')) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === 'ImportNamespaceSpecifier') {
            reportFailureOffenders.push(relPath);
          } else if (
            specifier.type === 'ImportSpecifier' &&
            specifier.imported.type === 'Identifier' &&
            specifier.imported.name === 'reportAppFailure'
          ) {
            reportFailureOffenders.push(relPath);
          }
        }
      },
      CallExpression(node) {
        if (
          !REPORT_APP_FAILURE_OWNERS.has(relPath) &&
          ((node.callee.type === 'Identifier' && node.callee.name === 'reportAppFailure') ||
            (node.callee.type === 'MemberExpression' &&
              node.callee.property.type === 'Identifier' &&
              node.callee.property.name === 'reportAppFailure'))
        ) {
          reportFailureOffenders.push(relPath);
        }

        if (node.callee.type !== 'MemberExpression' || node.callee.property.type !== 'Identifier') {
          return;
        }
        const method = node.callee.property.name;
        if (method !== 'warn' && method !== 'error' && method !== 'info') return;

        for (const arg of node.arguments) {
          if (arg.type !== 'ObjectExpression') continue;
          for (const prop of arg.properties) {
            if (prop.type !== 'Property' || prop.computed) continue;
            const key =
              prop.key.type === 'Identifier'
                ? prop.key.name
                : prop.key.type === 'Literal'
                  ? String(prop.key.value)
                  : null;
            if (!key) continue;

            if (
              (method === 'warn' || method === 'error') &&
              key === 'error' &&
              isStringErrorExpression(prop.value as unknown as AstNode)
            ) {
              stringErrorOffenders.push(`${relPath} (${method})`);
            }

            const valueNode = unwrapExpression(prop.value as unknown as AstNode);
            if (valueNode.type === 'TemplateLiteral') {
              if (LOG_NUMBER_FIELDS.has(key)) {
                fieldTypeOffenders.push(`${relPath}: number field "${key}" got template string`);
              } else if (LOG_BOOLEAN_FIELDS.has(key)) {
                fieldTypeOffenders.push(`${relPath}: boolean field "${key}" got template string`);
              }
            } else if (valueNode.type === 'Literal') {
              if (
                LOG_NUMBER_FIELDS.has(key) &&
                (typeof valueNode.value === 'string' || typeof valueNode.value === 'boolean')
              ) {
                fieldTypeOffenders.push(
                  `${relPath}: number field "${key}" got ${typeof valueNode.value} literal`,
                );
              } else if (
                LOG_STRING_FIELDS.has(key) &&
                (typeof valueNode.value === 'number' || typeof valueNode.value === 'boolean')
              ) {
                fieldTypeOffenders.push(
                  `${relPath}: string field "${key}" got ${typeof valueNode.value} literal`,
                );
              } else if (LOG_BOOLEAN_FIELDS.has(key) && typeof valueNode.value !== 'boolean') {
                fieldTypeOffenders.push(
                  `${relPath}: boolean field "${key}" got ${typeof valueNode.value} literal`,
                );
              }
            }
          }
        }
      },
    }).visit(ast);
  }

  const deadMessages = [...activeMessages].filter((message) => !matchedMessages.has(message));
  assert.deepEqual(
    deadMessages,
    [],
    `ACTIVE_LOG_MESSAGES contains templates not emitted in production code: ${deadMessages.join(', ')}`,
  );
  assert.deepEqual(
    stringErrorOffenders,
    [],
    `Pass an Error object instead of { error: <string> } in logger.warn/error: ${stringErrorOffenders.join(', ')}`,
  );
  assert.deepEqual(
    fieldTypeOffenders,
    [],
    `Diagnostic log field type mismatches detected: ${fieldTypeOffenders.join('; ')}`,
  );
  assert.deepEqual(
    [...new Set(reportFailureOffenders)].sort(),
    [],
    `reportAppFailure may only be called from calibrated Sentry safety-net owners: ${[...new Set(reportFailureOffenders)].sort().join(', ')}`,
  );
}
