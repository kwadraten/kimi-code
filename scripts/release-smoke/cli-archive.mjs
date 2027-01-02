import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { list } from 'tar';

export function integrityOf(bytes) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64');
}

export function stageArchive(source, work, expected) {
  const bytes = readFileSync(source);
  const integrity = integrityOf(bytes);
  if (integrity !== expected) throw new Error(`CLI archive integrity mismatch: expected ${expected}, got ${integrity}`);
  const staged = join(work, 'candidate.tgz');
  writeFileSync(staged, bytes, { flag: 'wx' });
  return staged;
}

function archiveFiles(file) {
  const files = new Map();
  list({
    file, sync: true, strict: true,
    onReadEntry(entry) {
      if (entry.type === 'Directory') return;
      const name = entry.path.slice('package/'.length);
      if (entry.type !== 'File' || !entry.path.startsWith('package/') || !name || name.includes('\\')
          || name.split('/').some(part => ['', '.', '..'].includes(part)) || files.has(name)) {
        throw new Error(`Unexpected CLI archive member: ${entry.path}`);
      }
      const hash = createHash('sha256');
      const capture = name === 'package.json' || name === 'README.md';
      const chunks = [];
      const record = { mode: entry.mode, bytes: entry.size };
      files.set(name, record);
      entry.on('data', chunk => {
        hash.update(chunk);
        if (capture) chunks.push(chunk);
      });
      entry.on('end', () => {
        record.digest = hash.digest('hex');
        if (capture) record.text = Buffer.concat(chunks).toString('utf8');
      });
    },
  });
  return files;
}

function contentDigest(files, manifest) {
  const pkg = { ...manifest };
  if (pkg.devDependencies) {
    pkg.devDependencies = Object.fromEntries(Object.keys(pkg.devDependencies).toSorted().map(key => [key, pkg.devDependencies[key]]));
  }
  const rows = [...files.keys()].toSorted((a, b) => a < b ? -1 : a > b ? 1 : 0).map(path => {
    const { mode, digest } = files.get(path);
    return [path, mode, path === 'package.json' ? pkg : digest];
  });
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export function inspectArchive(file, name, version) {
  const files = archiveFiles(file);
  const required = new Map();
  function need(path) {
    const entry = files.get(path);
    if (!entry?.bytes || !entry.digest) throw new Error(`Missing or empty archive file: ${path}`);
    required.set(path, entry.digest);
    return entry;
  }
  const manifest = JSON.parse(need('package.json').text);
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error(`Expected ${name}@${version}, found ${manifest.name}@${manifest.version}`);
  }
  if (manifest.bin?.kimi !== 'dist/main.mjs' || !(need('dist/main.mjs').mode & 0o111)) {
    throw new Error('Expected an executable bin.kimi at dist/main.mjs');
  }
  for (const path of files.keys()) if (path.startsWith('dist/')) need(path);
  if (manifest.scripts?.postinstall !== 'node scripts/postinstall.mjs') throw new Error('Unexpected CLI postinstall');
  need('scripts/postinstall.mjs');
  const web = [...files.keys()].find(path => /^(?:web-dist|dist-web)\//.test(path));
  if (web !== undefined) throw new Error(`The CLI ships no Web interface, but the archive contains ${web}`);
  const engines = manifest.engines?.node;
  const readmeMinimum = files.get('README.md')?.text?.match(/Node\.js (\d+\.\d+\.\d+) or later/)?.[1];
  const declaredMinimum = engines?.match(/^>=(\d+\.\d+\.\d+)$/)?.[1];
  const node = { engines, readmeMinimum, agreement: declaredMinimum && readmeMinimum ? declaredMinimum === readmeMinimum : null };
  return { required, node, contentDigest: contentDigest(files, manifest) };
}

export function verifyInstalled(root, required) {
  const base = realpathSync(root);
  for (const [name, digest] of required) {
    const path = join(base, name);
    if (!lstatSync(path).isFile() || realpathSync(path) !== path ||
        createHash('sha256').update(readFileSync(path)).digest('hex') !== digest) {
      throw new Error(`Installed file differs from archive: ${name}`);
    }
  }
}
