// The fixture is a real release, without the code: run this after a change
// of the release contract.
//   node test/make-fixture.mjs <a release built by gruitlog-releases (dist)>
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const read = (name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const manifest = read('manifest.json');
const workers = {};
for (const name of Object.keys(manifest.components)) {
  const descriptor = read(`${name}.json`);
  workers[name] = { ...descriptor, modules: [{ name: descriptor.main_module, type: 'esm', content: `export default {}; // ${name} (test stub)\n` }] };
}
const assets = read('gruitlog-frontends-assets.json');
const fixture = {
  components: manifest.components,
  workers,
  database: read('database.json'),
  assets_config: assets.config,
  icon: Object.keys(assets.files).find((path) => /^\/icons\/.*\.png$/.test(path)),
};
writeFileSync(new URL('./fixtures/release.json', import.meta.url), `${JSON.stringify(fixture, null, 1)}\n`);
