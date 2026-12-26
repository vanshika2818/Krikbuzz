import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const enginesDir = path.join(root, 'node_modules', '@prisma', 'engines');
if (existsSync(enginesDir)) {
  const engines = readdirSync(enginesDir);
  const queryEngine = engines.find((name) => /^libquery_engine-.*\.so\.node$/.test(name) || /^libquery_engine-.*\.dylib\.node$/.test(name) || /^query_engine-.*\.dll\.node$/.test(name));
  const schemaEngine = engines.find((name) => /^schema-engine-/.test(name) && !name.endsWith('.sha256'));
  if (queryEngine) process.env.PRISMA_QUERY_ENGINE_LIBRARY ||= path.join(enginesDir, queryEngine);
  if (schemaEngine) process.env.PRISMA_SCHEMA_ENGINE_BINARY ||= path.join(enginesDir, schemaEngine);
}

const cli = path.join(root, 'node_modules', 'prisma', 'build', 'index.js');
if (!existsSync(cli)) throw new Error('Prisma CLI is missing. Run npm install first.');
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { cwd: root, env: process.env, stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
