// The five tasks of this scenario as edits a script can make, for bench/five-people.mjs: ../five-people/edits.mjs says how.
import { insert, move, only, swap } from '../five-people/edits.mjs';

const pkg = (name, file) => `packages/${name}/src/${file}.ts`;
const [PRODUCT, QUOTE, INVOICE, DATES, APP, HANDLERS, SERIALIZE] = [pkg('catalog', 'product'), pkg('pricing', 'quote'), pkg('documents', 'invoice'), pkg('kernel', 'dates'), pkg('api', 'app'), pkg('api', 'handlers/orders'), pkg('api', 'serialize')];
const OLD_MONEY = pkg('kernel', 'money');
const [MANIFEST, LOCK] = ['package.json', 'package-lock.json'];
const isTs = (path) => /^packages\/.*\.ts$/.test(path);

// What a teammate did, when it is in this checkout.
const hasMoney = (w) => w.has(pkg('money', 'index'));
const hasOrigin = (w) => /origin: string/.test(w.read(PRODUCT) ?? '');
const money = (w) => (hasMoney(w) ? '@atlas/money' : '@atlas/kernel');

// ---- imports and exports, on one line or one name a line --------------------------------------------------------

const STATEMENT = /^(import|export) (type )?\{([^}]*)\} from '([^']+)';$/gm;
const namesOf = (list) => list.split(',').map((name) => name.trim()).filter(Boolean);
const isType = (name) => name.startsWith('type ');
const byName = (a, b) => isType(a) - isType(b) || a.localeCompare(b);
const statement = (word, type, names, from, tall) => {
  const sorted = [...new Set(names)].sort(byName);
  return `${word} ${type ?? ''}{${tall ? `\n${sorted.map((name) => `  ${name},\n`).join('')}` : ` ${sorted.join(', ')} `}} from '${from}';`;
};
/** These names too, in the statement for `from`, which is there. */
const alsoNames = (text, from, ...names) => text.replace(STATEMENT, (whole, word, type, list, at) => (at === from && names.some((name) => !namesOf(list).includes(name)) ? statement(word, type, [...namesOf(list), ...names], at, list.includes('\n')) : whole));
/** What scripts/format.mjs does. */
const format = (text) => text.replace(STATEMENT, (whole, word, type, list, from) => (namesOf(list).length > 2 && !list.includes('\n') ? statement(word, type, namesOf(list), from, true) : whole));

const MONEY = ['type Cents', 'Cents', 'formatCents', 'portion', 'sum'];
/** The money functions taken from the package they moved to: imported from there first, then no longer from the kernel, which are two edits. */
function fromMoney(text) {
  for (const [whole, word, type, list, from] of text.matchAll(STATEMENT)) {
    if (word !== 'import' || from !== '@atlas/kernel') continue;
    const [moved, stay] = [true, false].map((is) => namesOf(list).filter((name) => MONEY.includes(name) === is));
    if (!moved.length) continue;
    if (!stay.length && !text.includes("from '@atlas/money'")) return text.replace(whole, whole.replace('@atlas/kernel', '@atlas/money'));
    const there = [...text.matchAll(STATEMENT)].filter((other) => other[4] === '@atlas/money').flatMap((other) => namesOf(other[3]));
    if (moved.some((name) => !there.includes(name))) {
      return there.length ? alsoNames(text, '@atlas/money', ...moved) : text.replace(whole, `${whole}\n${statement(word, type, moved, '@atlas/money', list.includes('\n') && moved.length > 2)}`);
    }
    return stay.length ? text.replace(whole, statement(word, type, stay, from, list.includes('\n') && stay.length > 2)) : text.replace(`${whole}\n`, '');
  }
  return text;
}
const usesMoney = (w, path) => w.paths().some((file) => file.startsWith(path.replace('tsconfig.json', 'src/')) && /'@atlas\/money'/.test(w.read(file)));
const everyUser = { files: (w) => w.paths().filter((path) => isTs(path) && !/^packages\/(kernel|money)\//.test(path)), change: fromMoney };
const references = {
  files: (w) => w.paths().filter((path) => /^packages\/[\w-]+\/tsconfig\.json$/.test(path) && !path.includes('/money/')),
  change: (text, w, path) => (usesMoney(w, path) ? insert(text, '../money"', '    { "path": "../money" },\n', ['<    { "path": "../kernel" }']) : text),
};
const formatAll = { command: 'npm run format', files: (w) => (w.has('scripts/format.mjs') ? w.paths().filter(isTs) : []), change: format };
/** What everybody does once these are in their checkout: their own code uses the money package, and is formatted. */
const follow = [...[everyUser, references].map((goal) => ({ files: (w) => (hasMoney(w) ? goal.files(w) : []), change: goal.change })), formatAll];

/** A package from npm, as `npm install` writes it: both are in the lock file already, as what vitest needs. */
const install = (name, version, dev) => ({
  command: `npm install ${dev ? '--save-dev ' : ''}${name}`,
  files: () => [MANIFEST, LOCK],
  change(text, w, path) {
    const json = JSON.parse(text);
    const root = path === LOCK ? json.packages[''] : json;
    const kind = dev ? 'devDependencies' : 'dependencies';
    if (root[kind]?.[name]) return text;
    const all = Object.fromEntries(Object.entries({ ...root[kind], [name]: `^${version}` }).sort(([a], [b]) => a.localeCompare(b)));
    if (dev || root.dependencies) root[kind] = all;
    else {
      const { devDependencies, ...rest } = root;
      for (const key of Object.keys(root)) delete root[key];
      Object.assign(root, rest, { dependencies: all, devDependencies });
    }
    if (path === LOCK && !dev) delete json.packages[`node_modules/${name}`].dev;
    return `${JSON.stringify(json, null, 2)}\n`;
  },
});

/** Where people add a test to the API's, and an export to an index that ends with somebody else's. */
const API_TESTS = ["<it('tells a malformed request from one that is refused'", "<it('reports on the orders placed'", "<it('takes an order from placing to shipping'"];
const DOCUMENTS = pkg('documents', 'index');

// ---- a: a product must say where it is made, and so must every line of a quote ----------------------------------

const ORIGINS = { 'ATLAS-1': 'IT', 'COFFEE-1': 'BR', 'LAMP-1': 'CN', 'RADIO-1': 'VN' };
const CUSTOMS = (w) => `import { formatCents, sum } from '${money(w)}';
import type { Order } from '@atlas/orders';
import { amountRows } from './table';

/** What customs asks for: the value of the goods from each country, by country. */
export function customsRows(order: Order): string[] {
  const origins = [...new Set(order.quote.lines.map((line) => line.origin))].sort();
  return amountRows(origins.map((origin) => [origin, formatCents(sum(order.quote.lines.filter((line) => line.origin === origin).map((line) => line.total)))] as const));
}
`;
const CUSTOMS_TEST = `import { Catalog, SAMPLE_PRODUCTS } from '@atlas/catalog';
import { CustomerDirectory, SAMPLE_CUSTOMERS } from '@atlas/customers';
import { OrderRepository, OrderService } from '@atlas/orders';
import { expect, it } from 'vitest';
import { customsRows } from './index';

it('adds up the goods of each country', () => {
  const service = new OrderService({ catalog: new Catalog(SAMPLE_PRODUCTS), customers: new CustomerDirectory(SAMPLE_CUSTOMERS), orders: new OrderRepository() });
  const items = ['RADIO-1', 'ATLAS-1', 'LAMP-1'].map((sku) => ({ sku, quantity: 1 }));
  const placed = service.place({ customerId: 'C-1', items }, '2026-03-20');
  if (!placed.ok) throw new Error(placed.error);
  expect(customsRows(placed.value).map((row) => row.replace(/ +/, ' '))).toEqual(['CN 25.00', 'IT 40.00', 'VN 60.00']);
});
`;
/** Everyone who makes a line of a quote by hand, a teammate's new tests too when they are here. */
const everyLine = { files: (w) => (hasOrigin(w) ? w.paths().filter((path) => /\.test\.ts$/.test(path)) : []), change: (text) => text.replace(/(\{ sku: '[\w-]+', name: '[^']+'), (quantity: \d+, unitPrice)/g, "$1, origin: 'CN', $2") };
const a = [
  only(PRODUCT, (text) => insert(text, 'origin: string', '  /** The country it is made in, as two letters. */\n  origin: string;\n', ['  weightGrams: number;\n'])),
  only(pkg('catalog', 'sample'), (text) => text.replace(/^( {2}\{ sku: '([\w-]+)'.*weightGrams: \d+) \}/gm, (_, start, sku) => `${start}, origin: '${ORIGINS[sku]}' }`)),
  only(QUOTE, (text) => insert(text, 'origin: string', '  /** Where the product is made. */\n  origin: string;\n', ['export interface QuoteLine {\n  sku: string;\n  name: string;\n'])),
  only(QUOTE, (text) => swap(text, ['name: product.name, quantity', 'name: product.name, origin: product.origin, quantity'])),
  only(INVOICE, (text) => swap(text, ['${line.quantity} x ${line.name}`', '${line.quantity} x ${line.name} (${line.origin})`'])),
  only(SERIALIZE, (text) => swap(text, ['({ sku, name, quantity, unitPrice, discount, total }) => ({ sku, name, quantity', '({ sku, name, origin, quantity, unitPrice, discount, total }) => ({ sku, name, origin, quantity'])),
  only(pkg('documents', 'customs'), (text, w) => CUSTOMS(w)),
  only(DOCUMENTS, (text, w) => insert(text, './customs', "export { customsRows } from './customs';\n", ["<export { renderInvoice } from './invoice';", "export { renderInvoice } from './invoice';\n"], w.place), 2),
  only(pkg('documents', 'customs.test'), () => CUSTOMS_TEST),
  only(pkg('documents', 'documents.test'), (text) => swap(text, ["'1 x Desk lamp                              25.00'", "'1 x Desk lamp (CN)                         25.00'"])),
  only(pkg('api', 'app.test'), (text) => swap(text, ["name: 'Desk lamp', quantity: 1", "name: 'Desk lamp', origin: 'CN', quantity: 1"])),
  only(pkg('reports', 'reports.test'), (text) => swap(text, ['name: `Product ${sku}`, quantity', "name: `Product ${sku}`, origin: 'IT', quantity"])),
  everyLine,
  ...follow,
];

// ---- b: money goes from the kernel to a package of its own ------------------------------------------------------

const MONEY_INDEX = "export { formatCents, portion, sum, type Cents } from './money';\n";
const MONEY_CASES = `  it('takes a portion rounded to the cent', () => {
    expect(portion(1999, 1000)).toBe(200);
    expect(portion(1000, 0)).toBe(0);
  });

  it('adds up and prints', () => {
    expect(sum([])).toBe(0);
    expect(['0', '5', '-5', '123450'].map((n) => formatCents(Number(n)))).toEqual(['0.00', '0.05', '-0.05', '1234.50']);
  });
`;
const b = [
  move('mkdir -p packages/money/src && git mv packages/kernel/src/money.ts packages/money/src/money.ts', (path) => path === OLD_MONEY, () => pkg('money', 'money')),
  only(pkg('money', 'index'), (text) => (text === null ? MONEY_INDEX : text)),
  only('packages/money/tsconfig.json', () => '{\n  "extends": "../../tsconfig.base.json",\n  "references": []\n}\n'),
  only(pkg('money', 'money.test'), (text) => text ?? `import { describe, expect, it } from 'vitest';\nimport { formatCents, portion, sum } from './index';\n\ndescribe('money', () => {\n${MONEY_CASES}});\n`),
  only(pkg('kernel', 'index'), (text) => text.replace(/^export \{[^}]*\} from '\.\/money';\n/m, '')),
  only(pkg('kernel', 'kernel.test'), (text) => (text.slice(0, text.indexOf('describe(')) + text.slice(text.lastIndexOf("describe('days'"))).replace(STATEMENT, (whole, word, type, list, from) => (from === './index' && MONEY.some((name) => namesOf(list).includes(name)) ? statement(word, type, namesOf(list).filter((name) => !MONEY.includes(name)), from, list.includes('\n')) : whole))),
  everyUser,
  references,
  only('tsconfig.json', (text) => insert(text, 'packages/money"', '    { "path": "packages/money" },\n', ['    { "path": "packages/kernel" },\n'])),
  only('README.md', (text) => swap(text, ['kernel       money, results, ids, dates: used by everything\n', 'kernel       results, ids, dates: used by everything\nmoney        amounts in cents: portions, sums, how they are printed\n'])),
  formatAll,
];

// ---- c and d: both need the days between two dates ---------------------------------------------------------------

const [ONE_DAYS, OTHER_DAYS] = [
  '\n/** How many days after `from` the day `to` is: negative when it is before. */\nexport function daysBetween(from: Day, to: Day): number {\n  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);\n}\n',
  '\n/** The number of days from one day to another. */\nexport const daysBetween = (first: Day, last: Day): number => (Date.parse(last) - Date.parse(first)) / DAY_MS;\n',
];
/** The function, unless somebody else's is here: then theirs is used, and one of the two goes. */
const helper = (mine, theirs, anchor) => only(DATES, (text) => (text.includes(theirs) ? text.replace(mine, '') : insert(text, mine, mine, [anchor])));
const exported = only(pkg('kernel', 'index'), (text) => alsoNames(text, './dates', 'daysBetween'));
const anOrder = (w, placedOn, status) =>
  `{ id: 'O-1', customerId: 'C-1', placedOn: '${placedOn}', status: '${status}', quote: { lines: [{ sku: 'LAMP-1', name: 'Desk lamp',${hasOrigin(w) ? " origin: 'CN'," : ''} quantity: 1, unitPrice: 2500, discount: 0, total: 2500 }], subtotal: 2500, discount: 0, shipping: 690, tax: 702, total: 3892 } }`;

const REMINDER = (w) => `import type { Customer } from '@atlas/customers';
${hasMoney(w) ? "import { daysBetween } from '@atlas/kernel';\nimport { formatCents } from '@atlas/money';" : "import { daysBetween, formatCents } from '@atlas/kernel';"}
import type { Order } from '@atlas/orders';
import type { Mail } from './confirmation';
import { PAYMENT_DAYS } from './invoice';

/** The mail for an order that is not paid when it is due; null when there is nothing to ask for yet. */
export function reminderMail(order: Order, customer: Customer, today: string): Mail | null {
  const late = daysBetween(order.placedOn, today) - PAYMENT_DAYS;
  if (order.status !== 'placed' || late <= 0) return null;
  return { subject: \`Order \${order.id} is not paid\`, body: \`Dear \${customer.name},\\n\${formatCents(order.quote.total)} for order \${order.id} was due \${late} days ago.\` };
}
`;
const REMINDER_TEST = (w) => `import type { Customer } from '@atlas/customers';
import type { Order } from '@atlas/orders';
import { expect, it } from 'vitest';
import { reminderMail } from './index';

const shop: Customer = { id: 'C-1', name: 'Libreria Alba', country: 'IT', tier: 'standard' };
const order: Order = ${anOrder(w, '2026-02-10', 'placed')};

it('asks for the money once an order is late', () => {
  expect(reminderMail(order, shop, '2026-03-12')).toBeNull();
  expect(reminderMail(order, shop, '2026-03-20')?.body).toBe('Dear Libreria Alba,\\n38.92 for order O-1 was due 8 days ago.');
  expect(reminderMail({ ...order, status: 'paid' }, shop, '2026-03-20')).toBeNull();
});
`;
const REMIND = `  const remind: Handler = ({ id = '' }) => {
    const order = orders.find(id);
    const customer = order.ok ? customers.find(order.value.customerId) : order;
    if (!order.ok || !customer.ok) return respond(customer, (value) => value);
    const mail = reminderMail(order.value, customer.value, today());
    if (mail) sendMail(mail);
    return { status: 200, body: { sent: mail !== null } };
  };

`;
const c = [
  helper(ONE_DAYS, OTHER_DAYS, "  return new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);\n}\n"),
  exported,
  only(INVOICE, (text) => swap(text, ['\nconst PAYMENT_DAYS', '\nexport const PAYMENT_DAYS'])),
  only(pkg('documents', 'reminder'), (text, w) => REMINDER(w)),
  only(DOCUMENTS, (text, w) => insert(text, './reminder', "export { reminderMail } from './reminder';\n", ["export { renderInvoice } from './invoice';\n", "<export { renderInvoice } from './invoice';"], w.place), 2),
  only(HANDLERS, (text) => alsoNames(text, '@atlas/documents', 'reminderMail')),
  only(HANDLERS, (text) => insert(text, 'const remind:', REMIND, ['<  return { quote,'])),
  only(HANDLERS, (text) => swap(text, ['advanceTo, invoice };', 'advanceTo, invoice, remind };'])),
  only(APP, (text, w) => insert(text, 'order.remind', "    .add('POST', '/orders/:id/remind', order.remind)\n", ["    .add('GET', '/orders/:id/invoice', order.invoice)\n", "    .add('GET', '/orders/:id', order.get)\n"], w.place), 2),
  only(pkg('api', 'app.test'), (text, w) => insert(text, 'reminds nobody', "it('reminds nobody before an order is due', () => {\n  call('POST', '/orders', LAMP);\n  expect(call('POST', '/orders/O-1/remind').body).toEqual({ sent: false });\n  expect(call('POST', '/orders/O-9/remind').status).toBe(404);\n});\n\n", API_TESTS, w.place), 3),
  only(pkg('documents', 'reminder.test'), (text, w) => REMINDER_TEST(w)),
  ...follow,
];

const OPEN = `import { daysBetween, type Day } from '@atlas/kernel';
import type { Order } from '@atlas/orders';

export interface OpenOrder {
  id: string;
  customerId: string;
  /** Days since it was placed. */
  days: number;
  total: number;
}

/** The orders nobody has paid, the oldest first. */
export function openOrders(orders: readonly Order[], today: Day): OpenOrder[] {
  return orders
    .filter((order) => order.status === 'placed')
    .map((order) => ({ id: order.id, customerId: order.customerId, days: daysBetween(order.placedOn, today), total: order.quote.total }))
    .sort((a, b) => b.days - a.days || a.id.localeCompare(b.id));
}
`;
const PRINT = (w) => `import { formatCents } from '${money(w)}';
import colors from 'picocolors';
import type { OpenOrder } from './open';

/** A line for the terminal; in red after 30 days. */
export function openLine({ id, days, total }: OpenOrder): string {
  const line = \`\${id}  \${days} days  \${formatCents(total)}\`;
  return days > 30 ? colors.red(line) : line;
}
`;
const OPEN_TEST = (w) => `import type { Order } from '@atlas/orders';
import { expect, it } from 'vitest';
import { openLine, openOrders } from './index';

const order: Order = ${anOrder(w, '2026-02-10', 'placed')};

it('lists what is not paid, the oldest first', () => {
  const rows = openOrders([{ ...order, id: 'O-2', placedOn: '2026-03-01' }, order, { ...order, id: 'O-3', status: 'paid' }], '2026-03-20');
  expect(rows.map((row) => [row.id, row.days])).toEqual([['O-1', 38], ['O-2', 19]]);
  expect(rows.map(openLine)).toEqual([expect.stringContaining('O-1  38 days  38.92'), 'O-2  19 days  38.92']);
});
`;
const d = [
  install('picocolors', '1.1.1', false),
  helper(OTHER_DAYS, ONE_DAYS, "=> day.slice(0, 7);\n"),
  exported,
  only(pkg('reports', 'open'), () => OPEN),
  only(pkg('reports', 'print'), (text, w) => PRINT(w)),
  only(pkg('reports', 'index'), (text) => insert(text, './open', "export { openOrders, type OpenOrder } from './open';\nexport { openLine } from './print';\n", ["export { bestsellers, type Bestseller } from './bestsellers';\n"])),
  only(pkg('api', 'handlers/open'), () => "import type { Day } from '@atlas/kernel';\nimport type { OrderRepository } from '@atlas/orders';\nimport { openOrders } from '@atlas/reports';\nimport type { Handler } from '../http';\n\nexport const openHandler =\n  (orders: OrderRepository, today: () => Day): Handler =>\n  () => ({ status: 200, body: openOrders(orders.list(), today()) });\n"),
  only(APP, (text) => insert(text, './handlers/open', "import { openHandler } from './handlers/open';\n", ["<import { orderHandlers } from './handlers/orders';"])),
  only(APP, (text, w) => insert(text, 'openHandler(orders', "    .add('GET', '/reports/open', openHandler(orders, today))\n", ["<    .add('GET', '/reports/sales'", "    .add('GET', '/reports/sales', report.sales)\n"], w.place), 2),
  only(pkg('api', 'app.test'), (text, w) => insert(text, '/reports/open', "it('reports on the orders nobody has paid', () => {\n  call('POST', '/orders', LAMP);\n  expect(call('GET', '/reports/open').body).toEqual([{ id: 'O-1', customerId: 'C-1', days: 0, total: 3892 }]);\n});\n\n", API_TESTS, w.place), 3),
  only(pkg('reports', 'open.test'), (text, w) => OPEN_TEST(w)),
  ...follow,
];

// ---- e: a formatter, run over everybody's files -----------------------------------------------------------------

const FORMAT = `// Writes an import or an export of more than two names with one name a line, so that two people who add one do not meet.
//
//   npm run format
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { globSync } from 'tinyglobby';

const STATEMENT = /^(import|export) (type )?\\{ ([^}\\n]*) \\} from '([^']+)';$/gm;

export const sources = () => globSync('packages/*/src/**/*.ts');

export function format(text) {
  return text.replace(STATEMENT, (whole, word, type = '', list, from) => {
    const names = list.split(', ');
    return names.length > 2 ? \`\${word} \${type}{\\n\${names.map((name) => \`  \${name},\\n\`).join('')}} from '\${from}';\` : whole;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const path of sources()) writeFileSync(path, format(readFileSync(path, 'utf8')));
}
`;
const FORMAT_TEST = `import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { format, sources } from './format.mjs';

it('puts one name a line from the third on', () => {
  expect(format("import { a, b } from './a';")).toBe("import { a, b } from './a';");
  expect(format("export { a, b, type C } from './a';")).toBe("export {\\n  a,\\n  b,\\n  type C,\\n} from './a';");
});

it('has nothing left to do', () => {
  expect(sources().length).toBeGreaterThan(40);
  expect(sources().filter((path) => format(readFileSync(path, 'utf8')) !== readFileSync(path, 'utf8'))).toEqual([]);
});
`;
const e = [
  install('tinyglobby', '0.2.17', true),
  only('scripts/format.mjs', () => FORMAT),
  only(MANIFEST, (text) => insert(text, '"format"', '    "format": "node scripts/format.mjs",\n', ['    "typecheck": "tsc -b",\n'])),
  formatAll,
  only('vitest.config.ts', (text) => swap(text, ["include: ['packages/*/src/**/*.test.ts']", "include: ['packages/*/src/**/*.test.ts', 'scripts/*.test.ts']"])),
  only('README.md', (text) => insert(text, 'npm run format', 'npm run format     # one name a line in long imports and exports\n', ['npm test           # run the unit tests once\n'])),
  only('scripts/format.test.ts', () => FORMAT_TEST),
  ...follow,
];

/** By developer: the goals, and the task's own test file, which must be on main and pass. */
export const TASKS = {
  'dev-a': { goals: a, tests: pkg('documents', 'customs.test') },
  'dev-b': { goals: b, tests: pkg('money', 'money.test') },
  'dev-c': { goals: c, tests: pkg('documents', 'reminder.test') },
  'dev-d': { goals: d, tests: pkg('reports', 'open.test') },
  'dev-e': { goals: e, tests: 'scripts/format.test.ts' },
};
/** What anybody mends in a teammate's files, with both sides in the checkout and nobody at work on them any more. */
export const REPAIR = [everyLine, only(pkg('kernel', 'dates'), (text) => (text.includes(ONE_DAYS) ? text.replace(OTHER_DAYS, '') : text))];
/** The files that somebody moves or splits, and who. */
export const MOVED = { by: 'dev-b', files: (path) => path === OLD_MONEY };

/** The commands that test everything, or one file. The tools are in the folder above the clones. */
const tool = (name) => `../node_modules/.bin/${name}`;
export const check = (file) => (file ? [[tool('vitest'), 'run', file]] : [[tool('tsc'), '-b'], [tool('vitest'), 'run']]);
