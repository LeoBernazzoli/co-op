#!/usr/bin/env node
// Fills a copy of bench/apps/ts-monorepo with the packages of the rest of the company: about 1,250
// source files that build, are tested and import each other and the kernel, none of which belong to
// either feature. The same files, byte for byte, at every call: the benchmark compares runs by their tree.
//
//   node bench/tasks/ts-monorepo/generate.mjs <copy of the app>
import fs from 'node:fs';
import path from 'node:path';

/** A package each, with the records it keeps. A package may refer to those above it, never below. */
const AREAS = {
  suppliers: 'supplier contract rate-card audit certificate',
  warehouses: 'site aisle bin dock inspection',
  fleet: 'vehicle route fuel-card service-visit driver-shift',
  procurement: 'requisition tender bid purchase-order approval',
  receiving: 'delivery pallet discrepancy unloading-slot quarantine',
  returns: 'return-case refund restock-note damage-report carrier-claim',
  payroll: 'pay-run payslip bonus deduction tax-form',
  staffing: 'employee position absence shift-plan training',
  recruiting: 'vacancy applicant interview offer referral',
  facilities: 'building room lease repair cleaning-round',
  security: 'badge visitor incident patrol camera',
  assets: 'laptop license-key phone-line desk-booking disposal',
  ledger: 'account journal posting closing cost-center',
  treasury: 'bank-account transfer forecast credit-line exposure',
  receivables: 'claim reminder installment write-off dispute',
  payables: 'bill payment-run voucher expense prepayment',
  budgets: 'budget allocation revision commitment variance',
  taxation: 'filing exemption assessment rate-change vat-number',
  marketing: 'campaign audience placement brochure sponsorship',
  loyalty: 'membership reward voucher-batch milestone partner-perk',
  events: 'fair booth speaker guest-list catering',
  content: 'article banner translation photo-shoot release-note',
  surveys: 'survey question answer panel finding',
  support: 'ticket macro escalation callback satisfaction-score',
  helpdesk: 'request workaround outage change-window runbook',
  warranties: 'warranty repair-order spare-part swap goodwill',
  assortment: 'range listing delisting seasonal-plan gap-analysis',
  imports: 'shipment customs-entry tariff-line origin-proof bond',
  exports: 'export-license manifest consignee sanction-check packing-list',
  packaging: 'carton label-design filler-material pack-test recycling-fee',
  planning: 'demand-plan promotion-plan stock-target scenario override',
  sourcing: 'sample factory-visit cost-sheet mould lead-time',
  quality: 'defect test-method test-run recall corrective-action',
  compliance: 'policy attestation finding-note data-request retention-rule',
  legal: 'matter hearing settlement trademark opinion',
  insurance: 'cover premium loss-event broker valuation',
  partners: 'reseller territory commission deal joint-plan',
  stores: 'branch till cash-count window-display opening-hour',
  energy: 'meter reading supply-contract saving-measure solar-array',
  sustainability: 'target footprint initiative donation certificate-of-origin',
  travel: 'trip booking per-diem mileage-claim visa',
  workshops: 'workbench tool-loan project material-order safety-check',
  archives: 'box document-scan loan-slip destruction-order index-card',
  analytics: 'metric dashboard alert data-source experiment',
};

const FIELDS = {
  title: { type: 'string', valid: (v) => `${v}.trim() !== ''`, problem: 'needs a title', sample: "'First one'" },
  owner: { type: 'string', valid: (v) => `${v}.trim() !== ''`, problem: 'needs an owner', sample: "'E-17'" },
  amount: { type: 'Cents', valid: (v) => `Number.isInteger(${v}) && ${v} >= 0`, problem: 'needs an amount in whole cents', sample: '12_500' },
  quantity: { type: 'number', valid: (v) => `Number.isInteger(${v}) && ${v} > 0`, problem: 'needs a positive quantity', sample: '3' },
  startsOn: { type: 'Day', valid: (v) => `isDay(${v})`, problem: 'needs a start day', sample: "'2026-03-02'" },
  lastsDays: { type: 'number', valid: (v) => `${v} >= 1`, problem: 'lasts at least a day', sample: '30' },
  priority: { type: "'low' | 'normal' | 'high'", sample: "'normal'" },
  active: { type: 'boolean', sample: 'true' },
};

// mulberry32: the same numbers on every machine and Node version.
let seed = 99;
function random() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}
const pick = (list) => list[Math.floor(random() * list.length)];

const pascal = (name) => name.replace(/(?:^|-)(\w)/g, (_, letter) => letter.toUpperCase());
const camel = (name) => pascal(name).replace(/^./, (letter) => letter.toLowerCase());
const plural = (name) => (/[^aeiou]y$/.test(name) ? `${name.slice(0, -1)}ies` : /(?:s|x|ch|sh)$/.test(name) ? `${name}es` : `${name}s`);
const words = (name) => name.replaceAll('-', ' ');
const a = (name) => `${/^[aeiou]/.test(name) ? 'an' : 'a'} ${words(name)}`;
const importLine = (names, from) => (names.length > 0 ? `import { ${names.join(', ')} } from '${from}';\n` : '');
/** The kernel's names a text uses, as an import. */
const kernel = (text) =>
  importLine(
    ['addDays', 'err', 'formatCents', 'isDay', 'ok', 'sum', 'Cents', 'Day', 'Result']
      .filter((name) => new RegExp(`\\b${name}\\b`).test(text))
      .map((name) => (/^[A-Z]/.test(name) ? `type ${name}` : name)),
    '@atlas/kernel',
  );

function recordFiles(area, name, parent) {
  const Type = pascal(name);
  const many = pascal(plural(name));
  const one = camel(name);
  const fields = ['title', ...['owner', 'amount', 'quantity', 'startsOn', 'lastsDays', 'priority', 'active'].filter(() => random() < 0.6)];
  // Every record has something to add up and something to filter by.
  if (!fields.includes('amount') && !fields.includes('quantity')) fields.push(pick(['amount', 'quantity']));
  if (!fields.includes('priority') && !fields.includes('active')) fields.push(pick(['priority', 'active']));
  const has = (field) => fields.includes(field);
  const total = has('amount') ? 'amount' : 'quantity';
  const parentKey = parent ? `${camel(parent.name)}Id` : null;
  const Parent = parent ? pascal(parent.name) : null;
  const parentFrom = parent ? (parent.area === area ? `../${parent.name}/store` : `@atlas/${parent.area}`) : null;

  const types = `/** ${a(name).replace('a', 'A')} in the ${area} records. */
export interface ${Type} {
  id: string;
${parent ? `  /** The ${words(parent.name)} it belongs to. */\n  ${parentKey}: string;\n` : ''}${fields.map((field) => `  ${field}: ${FIELDS[field].type};`).join('\n')}
}

/** ${a(name).replace('a', 'A')} that has not been filed yet. */
export type ${Type}Draft = Omit<${Type}, 'id'>;
`;

  const validate = `
/** What is wrong with a draft, one sentence each; empty when it can be filed. */
export function check${Type}(draft: ${Type}Draft): string[] {
  const problems: string[] = [];
${fields
  .filter((field) => FIELDS[field].valid)
  .map((field) => `  if (!(${FIELDS[field].valid(`draft.${field}`)})) problems.push('${a(name)} ${FIELDS[field].problem}');`)
  .join('\n')}
  return problems;
}
`;

  const store = `import type { ${Type} } from './types';

/** The ${words(plural(name))} on file, in the order they were filed. */
export class ${Type}Store {
  private readonly records = new Map<string, ${Type}>();

  save(${one}: ${Type}): void {
    this.records.set(${one}.id, ${one});
  }

  find(id: string): ${Type} | undefined {
    return this.records.get(id);
  }

  list(): ${Type}[] {
    return [...this.records.values()];
  }
${parent ? `\n  of${Parent}(${parentKey}: string): ${Type}[] {\n    return this.list().filter((${one}) => ${one}.${parentKey} === ${parentKey});\n  }\n` : ''}}
`;

  const service = `
/** Files ${a(name)}${parent ? ` under ${a(parent.name)} that is on file` : ''}, or says why it cannot be. */
export function file${Type}(store: ${Type}Store, ${parent ? `parents: ${Parent}Store, ` : ''}id: string, draft: ${Type}Draft): Result<${Type}> {
  const [problem] = check${Type}(draft);
  if (problem) return err(problem);
${parent ? `  if (!parents.find(draft.${parentKey})) return err(\`unknown ${words(parent.name)} \${draft.${parentKey}}\`);\n` : ''}  if (store.find(id)) return err(\`${words(name)} \${id} is already on file\`);
  const ${one} = { ...draft, id };
  store.save(${one});
  return ok(${one});
}

/** The ${total === 'amount' ? 'money' : 'pieces'} in all the ${words(plural(name))} that ${has('active') ? 'are active' : 'are not of low priority'}. */
export function total${Type}${pascal(total)}(store: ${Type}Store): ${total === 'amount' ? 'Cents' : 'number'} {
  return sum(store.list().filter((${one}) => ${has('active') ? `${one}.active` : `${one}.priority !== 'low'`}).map((${one}) => ${one}.${total}));
}
${
  has('startsOn')
    ? `
/** The ${words(plural(name))} that are running on a day. */
export function ${camel(plural(name))}On(store: ${Type}Store, day: Day): ${Type}[] {
  return store.list().filter((${one}) => ${one}.startsOn <= day && day < addDays(${one}.startsOn, ${has('lastsDays') ? `${one}.lastsDays` : pick([7, 14, 30, 90])}));
}
`
    : ''
}`;

  const format = `
/** One line for lists: \`${name.toUpperCase().slice(0, 3)}-1 First one\`, then what is worth knowing. */
export function describe${Type}(${one}: ${Type}): string {
  const parts = [\`\${${one}.id} \${${one}.title}\`];
${has('amount') ? `  parts.push(formatCents(${one}.amount));\n` : ''}${has('quantity') ? `  parts.push(\`\${${one}.quantity} pieces\`);\n` : ''}${has('startsOn') ? `  parts.push(\`from \${${one}.startsOn}\`);\n` : ''}${has('priority') ? `  if (${one}.priority === 'high') parts.push('urgent');\n` : ''}${has('active') ? `  if (!${one}.active) parts.push('inactive');\n` : ''}  return parts.join(', ');
}
`;

  const draft = `{ ${[...(parent ? [`${parentKey}: 'P-1'`] : []), ...fields.map((field) => `${field}: ${FIELDS[field].sample}`)].join(', ')} }`;
  const typeImport = `import type { ${Type}, ${Type}Draft } from './types';\n`;
  return {
    files: {
      'types.ts': `${kernel(types)}${kernel(types) && '\n'}${types}`,
      'validate.ts': `${kernel(validate)}import type { ${Type}Draft } from './types';\n${validate}`,
      'store.ts': store,
      'service.ts': `${kernel(service)}${parent ? `import type { ${Parent}Store } from '${parentFrom}';\n` : ''}import type { ${Type}Store } from './store';\n${typeImport}import { check${Type} } from './validate';\n${service}`,
      'format.ts': `${kernel(format)}import type { ${Type} } from './types';\n${format}`,
    },
    exports: `export { describe${Type} } from './${name}/format';
export { ${[`file${Type}`, ...(has('startsOn') ? [`${camel(plural(name))}On`] : []), `total${Type}${pascal(total)}`].join(', ')} } from './${name}/service';
export { ${Type}Store } from './${name}/store';
export type { ${Type}, ${Type}Draft } from './${name}/types';
export { check${Type} } from './${name}/validate';
`,
    many,
    draft,
    Type,
    total: { name: `total${Type}${pascal(total)}`, value: FIELDS[total].sample },
  };
}

function write(root, file, text) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function generate(root) {
  const areas = Object.keys(AREAS);
  for (const [index, area] of areas.entries()) {
    const names = AREAS[area].split(' ');
    const uses = new Set();
    const records = names.map((name, i) => {
      // The first record of a package belongs to one of an earlier package, the others to one of their own.
      let parent = null;
      if (i > 0) parent = { area, name: names[Math.floor(random() * i)] };
      else if (index > 0) {
        const other = areas[Math.floor(random() * index)];
        parent = { area: other, name: AREAS[other].split(' ')[0] };
        uses.add(other);
      }
      return { name, parent, ...recordFiles(area, name, parent) };
    });
    const dir = `packages/${area}`;
    for (const record of records) {
      for (const [file, text] of Object.entries(record.files)) write(root, `${dir}/src/${record.name}/${file}`, text);
    }
    write(root, `${dir}/src/index.ts`, records.map((record) => record.exports).join(''));

    const [, second] = records;
    const first = pascal(second.parent.name);
    write(
      root,
      `${dir}/src/${area}.test.ts`,
      `import { expect, it } from 'vitest';
import { describe${second.Type}, file${second.Type}, ${first}Store, ${second.Type}Store, ${second.total.name}, type ${first}, type ${second.Type}Draft } from './index';

const DRAFT: ${second.Type}Draft = ${second.draft};

it('files ${a(second.name)} once, under ${a(second.parent.name)} that exists', () => {
  const parents = new ${first}Store();
  const store = new ${second.Type}Store();
  expect(file${second.Type}(store, parents, 'X-1', DRAFT)).toEqual({ ok: false, error: 'unknown ${words(second.parent.name)} P-1' });
  parents.save({ id: 'P-1' } as ${first});
  expect(file${second.Type}(store, parents, 'X-1', DRAFT)).toEqual({ ok: true, value: { ...DRAFT, id: 'X-1' } });
  expect(file${second.Type}(store, parents, 'X-1', DRAFT)).toMatchObject({ ok: false });
  expect(file${second.Type}(store, parents, 'X-2', { ...DRAFT, title: ' ' })).toMatchObject({ ok: false });
  expect(${second.total.name}(store)).toBe(${second.total.value});
  expect(store.list().map(describe${second.Type})[0]).toContain('X-1 First one');
});
`,
    );
    const references = ['kernel', ...[...uses].sort()].map((name) => `    { "path": "../${name}" }`).join(',\n');
    write(root, `${dir}/tsconfig.json`, `{\n  "extends": "../../tsconfig.base.json",\n  "references": [\n${references}\n  ]\n}\n`);
  }

  const solution = path.join(root, 'tsconfig.json');
  const config = JSON.parse(fs.readFileSync(solution, 'utf8'));
  config.references.push(...areas.map((area) => ({ path: `packages/${area}` })));
  const lines = config.references.map((reference) => `    { "path": "${reference.path}" }`).join(',\n');
  fs.writeFileSync(solution, `{\n  "files": [],\n  "references": [\n${lines}\n  ]\n}\n`);
}

const [root] = process.argv.slice(2);
if (!root || !fs.existsSync(path.join(root, 'tsconfig.base.json'))) {
  console.error('usage: node bench/tasks/ts-monorepo/generate.mjs <copy of bench/apps/ts-monorepo>');
  process.exit(2);
}
generate(root);
