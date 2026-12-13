import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inventoryWriters, legacyImports, publicDependencies } from './boundary-policy.mjs';

const backend = fileURLToPath(new URL('../../systems/enterprise-admin/backend/', import.meta.url));
const ts = createRequire(path.join(backend, 'package.json'))('typescript');
const repoPolicy = { publicDependencies, legacyImports, inventoryWriters };
const models = new Set(['product', 'productBatch', 'productBatchChange', 'inventoryTransaction', 'saleBatchAllocation',
  'stockEntry', 'stockBalance', 'stockReservation', 'stockReservationEvent', 'receiptCostLayer']);
const mutations = new Set(['create', 'createMany', 'createManyAndReturn', 'delete', 'deleteMany',
  'update', 'updateMany', 'updateManyAndReturn', 'upsert']);
const rawMethods = new Set(['$queryRaw', '$executeRaw', '$queryRawUnsafe', '$executeRawUnsafe']);
const writesStockSql = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?(?:"?public"?\s*\.\s*)?"?(?:products|product_batches|product_batch_changes|inventory_transactions|sale_batch_allocations|stock_entries|stock_balances|stock_reservations|stock_reservation_events|receipt_cost_layers)\b/i;
const purePackages = new Set(['zod', 'decimal.js', '@pharmasaas/types']);
function namedImports(literal) {
  const parent = literal.parent;
  if (!ts.isImportDeclaration(parent) || parent.importClause?.name) return [];
  const bindings = parent.importClause?.namedBindings;
  return bindings && ts.isNamedImports(bindings) ? bindings.elements.map(name => (name.propertyName ?? name.name).text) : [];
}
const member = node => ts.isPropertyAccessExpression(node) ? node.name.text
  : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
const moduleName = file => /^modules\/([^/]+)\//.exec(file)?.[1];
const inDomain = file => file.startsWith('kernel/') || file.split('/').includes('domain');

function importSource(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === 'require')) return node.arguments[0];
}

// Detect module cycles including edges via grandfathered deep imports. Report each
// back edge with the path that introduced it, even if direction checks also failed.
function cycles(graph, errors) {
  const visited = new Set();
  const stack = [];
  function visit(name) {
    const start = stack.indexOf(name);
    if (start !== -1) { errors.push('module cycle: ' + [...stack.slice(start), name].join(' -> ')); return; }
    if (visited.has(name)) return;
    visited.add(name);
    stack.push(name);
    for (const target of graph.get(name) ?? []) visit(target);
    stack.pop();
  }
  for (const name of graph.keys()) visit(name);
}

export function checkBoundaries(directory = backend, policy = repoPolicy) {
  const config = ts.readConfigFile(path.join(directory, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const settings = ts.parseJsonConfigFileContent(config.config, ts.sys, directory);
  if (settings.errors.length) throw new Error(ts.flattenDiagnosticMessageText(settings.errors[0].messageText, '\n'));
  const cache = ts.createModuleResolutionCache(directory, name => name, settings.options);
  const sourceRoot = path.join(directory, 'src');
  const files = ts.sys.readDirectory(sourceRoot, ['.ts', '.tsx', '.mts', '.cts'], ['**/node_modules', '**/__tests__'])
    .filter(file => !/\.(test|spec)\.[^/]+$/.test(file));
  const program = ts.createProgram(files, settings.options);
  const checker = program.getTypeChecker();
  const errors = [];
  const graph = new Map();
  const pendingImports = new Map(policy.legacyImports.map(rule => [rule.from + ' -> ' + rule.to, rule]));
  const observedImports = new Set();
  const counts = new Map();
  for (const [key, rule] of pendingImports) {
    if (!rule.owner || !rule.names?.length || !/#\d+/.test(rule.retire)) errors.push('legacy import needs an owner and removal issue: ' + key);
  }
  for (const file of files) {
    const from = path.relative(sourceRoot, file).split(path.sep).join('/');
    const owner = moduleName(from);
    const pure = inDomain(from);
    const source = program.getSourceFile(file);
    const report = (node, message) => errors.push(from + ':' + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1) + ' ' + message);
    function checkImport(literal) {
      if (!ts.isStringLiteralLike(literal)) { report(literal, 'module target must be a literal'); return; }
      const spec = literal.text;
      const result = ts.resolveModuleName(spec, file, settings.options, ts.sys, cache).resolvedModule;
      if (!result || result.isExternalLibraryImport || result.resolvedFileName.includes('/node_modules/')) {
        if (spec.startsWith('.') || spec.startsWith('@/')) report(literal, 'unresolved local import ' + spec);
        else if (pure && !purePackages.has(spec)) report(literal, 'domain dependency ' + spec);
        return;
      }
      const to = path.relative(sourceRoot, result.resolvedFileName).split(path.sep).join('/');
      if (to.startsWith('../')) { report(literal, 'local dependency outside backend/src: ' + spec); return; }
      const target = moduleName(to);
      const entersComposition = /^(?:(?:app|server)\.ts$|(?:composition|application)\/)/;
      if (entersComposition.test(to) && !entersComposition.test(from)) {
        report(literal, 'lower layer depends on composition root ' + to);
      }
      if (to.includes('/__tests__/') || /\.(?:test|spec)\.[^/]+$/.test(to)) report(literal, 'runtime depends on a test file ' + to);
      if (pure && !(to.startsWith('kernel/') || (inDomain(to) && owner && owner === target))) {
        report(literal, 'domain depends on implementation ' + to);
      }
      if (!target || owner === target) return;
      if (!owner) {
        if (from === 'app.ts' && /^modules\/[^/]+\/[^/]+\.routes\.ts$/.test(to)) return;
        if (from !== 'app.ts' && !from.startsWith('composition/') && !from.startsWith('application/')) {
          report(literal, 'only a composition root may depend on modules here: ' + to);
        }
      } else {
        if (!graph.has(owner)) graph.set(owner, new Set());
        graph.get(owner).add(target);
      }
      if (to !== 'modules/' + target + '/public.ts') {
        const key = from + ' -> ' + to;
        const rule = pendingImports.get(key);
        const names = namedImports(literal);
        if (rule && names.length && names.every(name => rule.names.includes(name))) observedImports.add(key);
        else report(literal, 'deep import ' + to);
      } else if (owner && !policy.publicDependencies[owner]?.includes(target)) {
        report(literal, 'undeclared module direction ' + owner + ' -> ' + target);
      }
    }
    function inventoryModel(receiver) {
      if (!receiver) return undefined;
      const direct = member(receiver);
      if (direct || !ts.isIdentifier(receiver)) return direct;
      // Resolve a local delegate alias without relying on variable names or shadowed bindings.
      const declaration = checker.getSymbolAtLocation(receiver)?.valueDeclaration;
      if (!declaration) return undefined;
      if (ts.isVariableDeclaration(declaration) && declaration.initializer) return member(declaration.initializer);
      if (ts.isBindingElement(declaration)) return (declaration.propertyName ?? declaration.name).text;
    }
    function walk(node) {
      if (/^modules\/[^/]+\/public\.ts$/.test(from) && ts.isExportDeclaration(node) && node.moduleSpecifier
          && (!node.exportClause || ts.isNamespaceExport(node.exportClause))) {
        report(node, 'public entry must export named contracts');
      }
      const literal = importSource(node);
      if (literal) checkImport(literal);
      if (ts.isTaggedTemplateExpression(node) && rawMethods.has(member(node.tag))) {
        const template = node.template;
        const sql = ts.isNoSubstitutionTemplateLiteral(template) ? template.text
          : [template.head.text, ...template.templateSpans.map(span => span.literal.text)].join('?');
        if (writesStockSql.test(sql)) report(node, 'raw SQL writes inventory outside the posting interface');
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const operation = member(callee);
        if (rawMethods.has(operation)) {
          const sql = node.arguments[0];
          if (!sql || !ts.isStringLiteralLike(sql) || writesStockSql.test(sql.text)) {
            report(node, 'dynamic or mutating inventory SQL requires a reviewed adapter');
          }
        }
        const model = inventoryModel(callee.expression);
        if (models.has(model) && mutations.has(operation)) {
          const action = model + '.' + operation;
          const key = from + ':' + action;
          counts.set(key, (counts.get(key) ?? 0) + 1);
          if (counts.get(key) > (policy.inventoryWriters[from]?.[action] ?? 0)) report(node, 'unreviewed inventory write ' + action);
        }
        if (pure && (ts.isIdentifier(callee) && callee.text === 'fetch'
            || operation === 'fetch' && callee.expression.getText(source) === 'globalThis')) report(node, 'domain performs HTTP fetch');
      }
      if (pure && ts.isNewExpression(node) && ['WebSocket', 'XMLHttpRequest', 'EventSource'].includes(node.expression.getText(source))) {
        report(node, 'domain opens a network connection');
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
  }
  for (const key of pendingImports.keys()) if (!observedImports.has(key)) errors.push('remove obsolete deep-import exception: ' + key);
  for (const [file, actions] of Object.entries(policy.inventoryWriters)) {
    for (const [action, expected] of Object.entries(actions)) {
      if ((counts.get(file + ':' + action) ?? 0) < expected) errors.push('reduce obsolete inventory writer count: ' + file + ':' + action);
    }
  }
  cycles(graph, errors);
  return errors;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const errors = checkBoundaries();
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('Backend module boundaries passed.');
}
