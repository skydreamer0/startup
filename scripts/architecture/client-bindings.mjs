// A generated adapter is not proof of an SPA consumer. Record direct calls
// and indirect hand-offs separately. Source references are not runtime results.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { routes, targets } from './generate-http-clients.mjs';

const system = fileURLToPath(new URL('../../systems/enterprise-admin/', import.meta.url));
const ts = createRequire(join(system, 'backend/package.json'))('typescript');
const generated = 'api/contract-client.generated';
function sources(root, sub = '') {
  const files = {};
  for (const entry of readdirSync(join(root, sub), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ['__tests__','__mocks__','fixtures','tests'].includes(entry.name)) continue;
    const key = posix.join(sub,entry.name);
    if (entry.isDirectory()) Object.assign(files,sources(root,key));
    else if (entry.isFile() && /\.(?:tsx?|jsx?|mjs)$/.test(key)
        && !/(?:\.(?:spec|test|generated|d)\.[tj]sx?$|^setupTests\.ts$)/.test(key)) {
      files[key] = readFileSync(join(root,key),'utf8');
    }
  }
  return files;
}
function resolveLocal(file, specifier) {
  return specifier.startsWith('.') ? posix.join(posix.dirname(file),specifier).replace(/\.[jt]sx?$/, '') : specifier;
}
function modules(files) {
  const edges = new Map();
  const tree = new Map();
  for (const [file, source] of Object.entries(files)) {
    const deps = new Set();
    edges.set(file,deps);
    const node = ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true);
    assert.equal(node.parseDiagnostics.length,0,'Cannot parse SPA source '+file);
    tree.set(file,node);
    function visit(part) {
      const spec = ts.isImportDeclaration(part) && !part.importClause?.isTypeOnly ? part.moduleSpecifier
        : ts.isExportDeclaration(part) && !part.isTypeOnly ? part.moduleSpecifier
        : ts.isCallExpression(part) && part.expression.kind === ts.SyntaxKind.ImportKeyword ? part.arguments[0] : undefined;
      if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith('.')) {
        const base = resolveLocal(file,spec.text);
        for (const suffix of ['.tsx','.ts','.jsx','.js','/index.ts','/index.tsx']) {
          if (Object.hasOwn(files,base+suffix)) { deps.add(base+suffix); break; }
        }
      }
      ts.forEachChild(part,visit);
    }
    visit(node);
  }
  const reached = new Set();
  function trace(file) {
    if (reached.has(file)) return;
    reached.add(file);
    for (const next of edges.get(file) ?? []) trace(next);
  }
  assert(Object.hasOwn(files,'main.tsx'));
  trace('main.tsx');
  return { reached, tree };
}

function symbols(tree) {
  // Only local identifier bindings matter. No typecheck or resolving through
  // node_modules here; the two SPA builds perform their own full typechecks.
  const options = { noResolve:true, noLib:true, target:ts.ScriptTarget.Latest, jsx:ts.JsxEmit.Preserve };
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => '/';
  host.getSourceFile = file => tree.get(file.replace(/^\//, ''));
  const roots = [...tree].filter(([,node])=>node.text.includes('contract-client.generated')).map(([file])=>file);
  return ts.createProgram(roots,options,host).getTypeChecker();
}

export function inspect(files) {
  const { reached,tree } = modules(files);
  const checker = symbols(tree);
  const bindings = new Map();
  for (const [file,source] of tree) {
    if (!source.text.includes('contract-client.generated')) continue;
    const names = new Map();
    for (const stmt of source.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (resolveLocal(file,spec) !== generated) continue;
      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) continue;
      assert(!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings),
        'Prefer a named client import in '+file);
      for (const named of clause.namedBindings.elements) {
        if (named.isTypeOnly) continue;
        const sym = checker.getSymbolAtLocation(named.name);
        assert(sym,'Cannot bind named operation in '+file);
        names.set(sym,(named.propertyName ?? named.name).text);
      }
    }
    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
      if (ts.isIdentifier(node)) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        const id = names.get(symbol);
        if (id) {
          const parent = node.parent;
          const kind = ts.isCallExpression(parent) && parent.expression === node ? 'call' : 'reference';
          const bucket = bindings.get(id) ?? new Set();
          bucket.add((reached.has(file) ? '' : 'unlinked:')+kind+':'+file);
          bindings.set(id,bucket);
        }
      }
      ts.forEachChild(node,visit);
    }
    visit(source);
  }
  return Object.fromEntries([...bindings].map(([id,refs])=>[id,[...refs].sort()]));
}

// The two generated modules are intentionally broader than either SPA.
// Do not create an operation or a privileged button simply to reach a count.
export const adapterOnly = {
  'admin-ui': {
    createCustomerV1: 'existing directory is read-only',
    updateCustomerV1: 'existing directory is read-only',
    exportCustomersCsvV1: 'legacy CSV consumer, admin uses the workbook',
    exportOrdersCsvV1: 'legacy CSV consumer, admin uses the workbook',
    exportProductsCsvV1: 'legacy CSV consumer, admin uses the workbook',
    importProductsCsvV1: 'legacy CSV consumer, admin uses the workbook',
    pushLineMessageV1: 'external delivery not enabled by contract migration',
    readShiftReportV1: 'shift report displayed by POS',
    refuseDirectBatchChangesV1: 'retired writer must stay unavailable',
    syncAccountingOrderV1: 'legacy provider path cannot guarantee a simulation across versions',
    syncAccountingExpenseV1: 'legacy provider path cannot guarantee a simulation across versions',
  },
  'pos-ui': {
    deleteShiftV1: 'back-office operation',
    listShiftsV1: 'back-office list',
    logoutAdminV1: 'POS owns local session lifecycle',
    readAdminProfileV1: 'back-office profile',
    readCurrentTenantPlanV1: 'back-office plan',
    readShiftV1: 'back-office detail',
    refreshAdminAccessV1: 'no refresh or automatic resubmission in POS',
  },
};

export function checkUsage(usage, exceptions = adapterOnly) {
  for (const [target, rows] of Object.entries(usage)) {
    const unused = Object.entries(rows).filter(([,refs])=>!refs.some(ref=>!ref.startsWith('unlinked:'))).map(([id])=>id);
    assert.deepEqual(unused.sort(),Object.keys(exceptions[target]).sort(), 'Review changed SPA usage for '+target);
  }
}

export function listUsage(rows, read = target => sources(join(system,target,'src'))) {
  return Object.fromEntries(['admin-ui','pos-ui'].map(target => {
    const files = read(target);
    const bindings = inspect(files);
    const allowed = rows.filter(row => targets(row.path, row.method).includes(target));
    for (const key of Object.keys(bindings)) assert(allowed.some(row=>row.id===key),'Wrong client or missing operation: '+key);
    return [target, Object.fromEntries(allowed.map(({id,path,method}) => {
      const callers = bindings[id]??[];
      if(target==='admin-ui' && path==='/auth/refresh' && method==='post') {
        assert(files['api/client.ts'].includes("refreshPath: '/api/v1/admin/auth/refresh'"));
        assert(files['api/requestLifecycle.ts'].includes('axios.post<unknown>(refreshPath, body, { signal })'));
        callers.push('transport:api/requestLifecycle.ts');
      }
      return [id, callers];
    }))];
  }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2] ?? '--check';
  assert(['--write','--check','--json'].includes(mode));
  const usage = listUsage(await routes());
  checkUsage(usage);
  const data = JSON.stringify(usage,null,2)+'\n';
  const file = join(system,'infrastructure/api/http-client-usage.json');
  if (mode==='--json') process.stdout.write(data);
  else {
    if (mode==='--write') writeFileSync(file,data);
    else assert(readFileSync(file,'utf8')===data, 'Review SPA references and update http-client-usage.json');
    for (const [target, rows] of Object.entries(usage)) {
      const values = Object.values(rows);
      console.log(target, values.length, 'generated,', values.filter(refs=>refs.some(ref=>!ref.startsWith('unlinked:'))).length, 'referenced from entry modules');
    }
  }
}
