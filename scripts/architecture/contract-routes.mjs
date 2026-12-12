// Compare the mounted Express surface with published contracts. A static guard
// inventory does not prove runtime access, masking, or database isolation.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const system = fileURLToPath(new URL('../../systems/enterprise-admin/', import.meta.url));
const source = join(system, 'backend/src');
const ts = createRequire(join(system, 'backend/package.json'))('typescript');
const prefix = '/api/v1/admin';
const methods = ['get', 'post', 'put', 'patch', 'delete'];
const publicRoutes = ['GET /health', 'GET /ready', ...[
  '/auth/login', '/auth/refresh', '/pos/staff-login', '/line/webhook',
].map(path => 'POST ' + prefix + path)];
const texts = path => readFileSync(join(source, path), 'utf8');

export function openApiOperations() {
  const contracts = join(system, 'packages/contracts/src');
  const operations = new Map();
  for (const version of ['v1', 'v2']) {
    for (const name of readdirSync(join(contracts, version)).filter(p => p.endsWith('.openapi.json')).sort()) {
      const doc = JSON.parse(readFileSync(join(contracts, version, name), 'utf8'));
      for (const [path, rows] of Object.entries(doc.paths)) for (const method of methods) {
        if (!rows[method]) continue;
        const key = method.toUpperCase() + ' ' + path.replace(/\{(\w+)\}/g, ':$1');
        assert(!operations.has(key), 'Duplicate OpenAPI operation ' + key);
        const signature = key === 'POST ' + prefix + '/line/webhook';
        const requirements = rows[method].security ?? doc.security;
        if (signature) assert.deepEqual(requirements, [{ lineSignature: [] }], 'Expected LINE signature');
        else if (publicRoutes.includes(key)) assert.deepEqual(requirements, [], 'Expected public endpoint ' + key);
        else {
          assert.equal(requirements?.length, 1, 'Expected bearer identity ' + key);
          const [scheme] = Object.keys(requirements[0]);
          assert(['bearerAuth','posBearer'].includes(scheme)
            && doc.components.securitySchemes[scheme]?.scheme === 'bearer', 'Expected a token scheme ' + key);
        }
        operations.set(key, version + '/' + name.split('.')[0]);
      }
    }
  }
  return operations;
}

function combine(prefix, path) {
  return posix.join(prefix, path).replace(/\/$/, '') || '/';
}
function parseFile(path, read) {
  const file = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
  assert.equal(file.parseDiagnostics.length, 0, path);
  const imports = new Map(), values = new Map();
  for (const s of file.statements) {
    if (ts.isImportDeclaration(s) && s.importClause?.name && s.moduleSpecifier.text.startsWith('.')) {
      imports.set(s.importClause.name.text, posix.join(dirname(path), s.moduleSpecifier.text + '.ts'));
    }
    if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer) values.set(d.name.text, d.initializer);
    }
  }
  function literal(n) {
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isIdentifier(n) && values.has(n.text)) return literal(values.get(n.text));
    if (ts.isTemplateExpression(n)) {
      return n.head.text + n.templateSpans.map(s => literal(s.expression) + s.literal.text).join('');
    }
    throw Error('Unsupported route path in ' + path + ': ' + n.getText());
  }
  function middleware(n) {
    if (ts.isSpreadElement(n)) return middleware(n.expression);
    if (ts.isArrayLiteralExpression(n)) return n.elements.flatMap(middleware);
    if (ts.isIdentifier(n)) {
      if (values.has(n.text) && ts.isArrayLiteralExpression(values.get(n.text))) return middleware(values.get(n.text));
      return n.text === 'authMiddleware' ? ['auth'] : [];
    }
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      const conditional = [];
      const visit = node => {
        if (ts.isCallExpression(node) && node.expression.getText() === 'requirePermission') {
          conditional.push('conditional:' + literal(node.arguments[0]));
        }
        ts.forEachChild(node, visit);
      };
      visit(n.body);
      return conditional;
    }
    if (!ts.isCallExpression(n)) return [];
    const name = n.expression.getText(), first = n.arguments[0];
    if (name === 'validate') return ['validate'];
    if (name === 'requirePermission') return ['permission:' + literal(first)];
    if (name === 'requirePlan') return ['plan:' + literal(first)];
    if (name !== 'routePolicy') return [];
    assert(!first || ts.isObjectLiteralExpression(first), 'Unsupported routePolicy in ' + path);
    const result = [];
    let auth = true;
    for (const p of first?.properties ?? []) {
      assert(ts.isPropertyAssignment(p), 'Unsupported policy field in ' + path);
      const key = p.name.text;
      if (key === 'public' || key === 'auth') {
        assert([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(p.initializer.kind));
        const value = p.initializer.kind === ts.SyntaxKind.TrueKeyword;
        if (key === 'public' && value) return [];
        if (key === 'auth') auth = value;
      }
      if (['permission', 'plan'].includes(key)) result.push(key + ':' + literal(p.initializer));
      if (key === 'validation') result.push('validate');
    }
    return auth ? ['auth', ...result] : result;
  }
  function calls(receiver) {
    const result = [];
    const visit = n => {
      if (ts.isCallExpression(n) && ts.isElementAccessExpression(n.expression)
          && n.expression.expression.getText() === receiver) throw Error('Dynamic router access in ' + path);
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
        && n.expression.expression.getText() === receiver) {
        const method = n.expression.name.text;
        assert([...methods, 'use'].includes(method), 'Unreviewed registration ' + n.expression.getText());
        assert(ts.isExpressionStatement(n.parent), 'Chained route in ' + path);
        const line = file.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        result.push({ method, args: [...n.arguments], line });
      }
      ts.forEachChild(n, visit);
    };
    visit(file);
    return result;
  }
  return { file, imports, values, middleware, calls, literal };
}

// A compiled inventory registry is a finite list of manifests. Read only
// literals and named object spreads. Never execute a module or read settings.
function manifestReaders(registry, read) {
  const impl = parseFile('composition/inventory-readers.ts', read);
  const calls = impl.calls('router');
  assert(calls.length === 1 && calls[0].method === 'get' && calls[0].args[0].getText() === 'manifest.route',
    'Review the inventory reader mount');
  const policy = calls[0].args.find(a => ts.isSpreadElement(a))?.expression;
  assert(policy && ts.isCallExpression(policy) && policy.expression.getText() === 'routePolicy' &&
    policy.getText().replaceAll(/\s/g, '') === 'routePolicy({permission:manifest.capabilities[0],validation:{query:z.strictObject({})}})',
  'Review inventory reader access');
  const exported = registry.file.statements.filter(ts.isExportAssignment);
  const factory = exported[0]?.expression;
  assert(exported.length === 1 && ts.isCallExpression(factory) && factory.expression.getText() === 'inventoryReaderRoutes'
    && factory.arguments.length === 1 && ts.isArrayLiteralExpression(factory.arguments[0]), 'Unresolved extension registry');
  function fields(expr, visited = new Set()) {
    if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) return fields(expr.expression, visited);
    if (ts.isIdentifier(expr)) {
      assert(!visited.has(expr.text) && registry.values.has(expr.text), 'Unknown manifest ' + expr.text);
      return fields(registry.values.get(expr.text), new Set([...visited, expr.text]));
    }
    assert(ts.isObjectLiteralExpression(expr), 'Dynamic manifest');
    const result = {};
    for (const prop of expr.properties) {
      if (ts.isSpreadAssignment(prop)) Object.assign(result, fields(prop.expression, visited));
      else {
        assert(ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name), 'Dynamic property');
        result[prop.name.text] = prop.initializer;
      }
    }
    return result;
  }
  return factory.arguments[0].elements.map(entry => {
    assert(ts.isArrayLiteralExpression(entry) && entry.elements.length === 2, 'Invalid registry entry');
    const manifest = fields(entry.elements[0]);
    const path = registry.literal(manifest.route);
    assert.equal(path, '/' + registry.literal(manifest.id));
    assert(ts.isArrayLiteralExpression(manifest.capabilities) && manifest.capabilities.elements.length === 1);
    const permission = registry.literal(manifest.capabilities.elements[0]);
    const line = registry.file.getLineAndCharacterOfPosition(entry.getStart()).line + 1;
    return { path, line, checks: ['auth','permission:' + permission,'validate'] };
  });
}

export function survey(read = texts, contracts = openApiOperations()) {
  const entries = new Map();
  function record(method, path, file, line, checks) {
    const key = method.toUpperCase() + ' ' + path;
    assert(!entries.has(key), 'Duplicate HTTP operation ' + key);
    const auth = checks.includes('auth');
    assert.equal(auth, !publicRoutes.includes(key), 'Review route identity ' + key);
    entries.set(key, {
      operation: key, source: file + ':' + line, auth,
      guards: [...new Set(checks.filter(x => x.startsWith('permission:') || x.startsWith('plan:') || x.startsWith('conditional:')))],
      validationMiddleware: checks.includes('validate'), contract: contracts.get(key) ?? null,
    });
  }
  const stack = new Set();
  function descend(file, base, inherited) {
    assert(!stack.has(file) && !file.startsWith('..'), 'Invalid router dependency ' + file);
    stack.add(file);
    const router = parseFile(file, read);
    if (file === 'composition/module-registry.ts') {
      for (const row of manifestReaders(router, read)) {
        record('get', combine(base, row.path), file, row.line, inherited.concat(row.checks));
      }
      stack.delete(file);
      return;
    }
    const policies = [];
    const calls = router.calls('router');
    assert(calls.length, 'No direct router registrations in ' + file);
    for (const { method, args, line } of calls) {
      const first = args[0];
      const isPath = method !== 'use' || ts.isStringLiteralLike(first) || ts.isTemplateExpression(first)
        || (ts.isIdentifier(first) && router.values.has(first.text) && ts.isStringLiteralLike(router.values.get(first.text)));
      const path = isPath ? combine(base, router.literal(args.shift())) : base;
      const ancestry = inherited.concat(policies.flatMap(item =>
        item.path === path || path.startsWith(item.path + '/') ? item.checks : []));
      if (method === 'use') {
        const last = args.at(-1);
        const child = ts.isIdentifier(last) && router.imports.get(last.text);
        if (child && child.endsWith('.routes.ts')) {
          descend(child, path, ancestry.concat(args.slice(0, -1).flatMap(router.middleware)));
        } else {
          policies.push({ path, checks: args.flatMap(router.middleware) });
        }
      } else {
        assert(args.length, 'No handler ' + path);
        record(method, path, file, line, ancestry.concat(args.slice(0, -1).flatMap(router.middleware)));
      }
    }
    stack.delete(file);
  }
  const root = parseFile('app.ts', read);
  let mount = 0;
  for (const { method, args, line } of root.calls('app')) {
    if (method === 'use' && args.at(-1).getText() === 'apiRouter') {
      assert.equal(root.literal(args[0]), prefix);
      mount++;
    } else if (method !== 'use') {
      // These decorate command errors or validate upload headers. Their
      // handlers are counted at their real mounts, never as two endpoints.
      if (args.at(-1).getText() === 'checkoutErrorContract' || args[0].getText() === 'receiptOriginalUploadPath') continue;
      record(method, root.literal(args[0]), 'app.ts', line, args.slice(1, -1).flatMap(root.middleware));
    }
  }
  assert.equal(mount, 1, 'Expected one admin mount');
  for (const { method, args } of root.calls('apiRouter')) {
    assert.equal(method, 'use', 'Review direct admin route');
    if (!ts.isStringLiteralLike(args[0])) {
      assert(['setTenantContext', 'defaultRateLimit'].includes(args[0].getText()), 'Review global router middleware');
      continue;
    }
    const child = root.imports.get(args.at(-1).getText());
    assert(child, 'Unresolved router ' + args.at(-1).getText());
    descend(child, combine(prefix, root.literal(args[0])), args.slice(1, -1).flatMap(root.middleware));
  }
  for (const key of [...publicRoutes, ...contracts.keys()]) assert(entries.has(key), 'Missing HTTP operation ' + key);
  for (const row of entries.values()) assert(row.contract, 'Missing OpenAPI contract ' + row.operation);
  return [...entries.values()].sort((a,b) => a.operation < b.operation ? -1 : 1);
}

export function checkRoutePolicies(rows, policy) {
  const byName = new Map(rows.map(row => [row.operation, row]));
  for (const [name, expected] of Object.entries(policy)) {
    const row = byName.get(name);
    assert(row, 'Published operation not mounted ' + name);
    assert.deepEqual({ auth: row.auth, guards: row.guards, validation: row.validationMiddleware },
      expected, 'Review change to route middleware ' + name);
  }
  for (const row of rows) assert(Object.hasOwn(policy, row.operation), 'Unreviewed access policy ' + row.operation);
}

export function accessSnapshot() {
  const dir = join(system, 'infrastructure/api');
  const policy = {};
  for (const path of readdirSync(dir).filter(name => name.endsWith('-route-policies.json')).sort()) {
    for (const [name, item] of Object.entries(JSON.parse(readFileSync(join(dir, path), 'utf8')))) {
      assert(!Object.hasOwn(policy, name), 'Duplicate access policy ' + name);
      policy[name] = item;
    }
  }
  return policy;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rows = survey();
  checkRoutePolicies(rows, accessSnapshot());
  const methods = Object.fromEntries(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].map(m =>
    [m, rows.filter(r => r.operation.startsWith(m + ' ')).length]));
  const counts = { registered: rows.length, ...methods, authenticated: rows.filter(r => r.auth).length,
    described: rows.filter(r => r.contract).length };
  if (process.argv[2] === '--json') console.log(JSON.stringify({ counts, rows }, null, 2));
  else console.log('Declared HTTP routes, excluding HEAD aliases and middleware', counts);
}
