// Rebuilds src/lib/support/help-articles.json (Khaga Support help articles) from the product docs.
// Run after editing docs/user-guide.md or the other guides in HELP_SOURCES:
//   npx tsx scripts/build-help-articles.ts
// help-articles.test.ts fails while the JSON is out of date.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HELP_SOURCES, parseHelpDocs } from '../src/lib/support/help-parse';

const root = path.resolve(__dirname, '..');
const articles = parseHelpDocs(HELP_SOURCES.map((s) => ({
  name: path.basename(s.file, '.md'),
  markdown: readFileSync(path.join(root, s.file), 'utf8'),
  skip: s.skip,
})));
writeFileSync(path.join(root, 'src/lib/support/help-articles.json'), `${JSON.stringify(articles, null, 2)}\n`);
console.log(`${articles.length} help articles`);
