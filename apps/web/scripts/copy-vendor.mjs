// Copies the on-device report readers into public/vendor so they are served from our own site
// (no outside servers). Runs before every build and dev start.
import { cpSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const out = join(process.cwd(), 'public', 'vendor');
const nm = join(process.cwd(), 'node_modules');
mkdirSync(join(out, 'tesseract', 'core'), { recursive: true });
mkdirSync(join(out, 'tesseract', 'lang'), { recursive: true });
const copy = (from, to) => { if (!existsSync(from)) throw new Error(`missing ${from}`); cpSync(from, to); };
copy(join(nm, 'tesseract.js/dist/worker.min.js'), join(out, 'tesseract/worker.min.js'));
for (const f of ['tesseract-core-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js'])
  copy(join(nm, 'tesseract.js-core', f), join(out, 'tesseract/core', f));
copy(join(nm, '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'), join(out, 'tesseract/lang/eng.traineddata.gz'));
copy(join(nm, 'pdfjs-dist/legacy/build/pdf.worker.min.mjs'), join(out, 'pdf.worker.min.mjs'));
console.log('vendor files copied to public/vendor');
