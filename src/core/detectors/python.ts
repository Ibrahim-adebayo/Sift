import { existsSync, readdirSync } from 'node:fs';
import { join, relative, basename, sep } from 'node:path';
import { safeRead, hasAncestorFile } from './utils.js';
import type { RawService } from './types.js';

const MARKERS = ['pyproject.toml', 'requirements.txt', 'Pipfile', 'setup.py', 'manage.py'];

const ENTRY_CANDIDATES = [
  'main.py',
  'app.py',
  'app/main.py',
  'src/main.py',
  'src/app.py',
  'application.py',
];

const CELERY_WALK_IGNORED_DIRS = new Set([
  'node_modules',
  '__pycache__',
  'migrations',
  'venv',
  '.venv',
  'env',
  'site-packages',
  'staticfiles',
  'static',
  'media',
]);

/**
 * Walks the project tree (starting at `dir`, where manage.py lives) looking
 * for the module that actually instantiates the Celery app, e.g.
 * `app = Celery(...)`. This is what `celery -A` needs to point at — it does
 * NOT need to be next to settings.py, since Django resolves settings
 * independently via DJANGO_SETTINGS_MODULE.
 */
function findCeleryAppDir(dir: string, depth = 0): string | null {
  if (depth > 5) return null;

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  if (entries.some((e) => e.isFile() && e.name === 'celery.py')) {
    const content = safeRead(join(dir, 'celery.py'));
    if (/=\s*Celery\(/.test(content)) return dir;
  }

  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      entry.name.startsWith('.') ||
      CELERY_WALK_IGNORED_DIRS.has(entry.name)
    )
      continue;
    const found = findCeleryAppDir(join(dir, entry.name), depth + 1);
    if (found) return found;
  }

  return null;
}

function pythonRunner(dir: string): string {
  if (existsSync(join(dir, 'poetry.lock'))) return 'poetry run ';
  if (existsSync(join(dir, 'Pipfile'))) return 'pipenv run ';
  return '';
}

function toModule(candidate: string): string {
  return candidate.replace(/\.py$/, '').replace(/\//g, '.');
}

/** Converts an absolute dir found by findCeleryAppDir into the dotted path celery -A expects. */
function toCeleryAppPath(root: string, celeryDir: string): string {
  const rel = relative(root, celeryDir);
  if (!rel) return basename(root); // celery.py sits directly next to manage.py
  return rel.split(sep).join('.');
}

function detectCeleryService(dir: string, runner: string): RawService[] {
  const services: RawService[] = [];
  const celeryDir = findCeleryAppDir(dir);
  if (celeryDir) {
    const appPath = toCeleryAppPath(dir, celeryDir);
    services.push({
      name: 'worker',
      command: `${runner}celery -A ${appPath} worker -l info`,
      type: 'worker',
    });
    services.push({
      name: 'beat',
      command: `${runner}celery -A ${appPath} beat -l info`,
      type: 'worker',
    });
  }
  return services;
}

export function detectPythonServices(dir: string): RawService[] {
  const hasManifest = MARKERS.some((m) => existsSync(join(dir, m)));
  const hasEntryFile = ENTRY_CANDIDATES.some((c) => existsSync(join(dir, c)));
  if (!hasManifest && !hasEntryFile) return [];
  // No local manifest, but an ancestor has one: this dir is just a regular
  // module within that project (e.g. a package folder that happens to
  // contain a main.py), not a standalone script.
  if (!hasManifest && hasAncestorFile(dir, MARKERS)) return [];

  const runner = pythonRunner(dir);

  if (existsSync(join(dir, 'manage.py'))) {
    const services: RawService[] = [
      { name: 'server', command: `${runner}python manage.py runserver`, type: 'server' },
    ];
    const depsText = [
      safeRead(join(dir, 'pyproject.toml')),
      safeRead(join(dir, 'requirements.txt')),
      safeRead(join(dir, 'Pipfile')),
    ]
      .join('\n')
      .toLowerCase();
    if (depsText.includes('celery')) {
      services.push({
        name: 'worker',
        command: `${runner}celery -A app worker -l info`,
        type: 'worker',
        guessed: true,
      });
    }
    services.push(...detectCeleryService(dir, runner));
    return services;
  }

  for (const candidate of ENTRY_CANDIDATES) {
    const full = join(dir, candidate);
    if (!existsSync(full)) continue;
    const content = safeRead(full);

    const fastapiMatch = content.match(/(\w+)\s*=\s*FastAPI\(/);
    if (fastapiMatch) {
      const module = toModule(candidate);
      return [
        {
          name: 'server',
          command: `${runner}uvicorn ${module}:${fastapiMatch[1]} --reload`,
          type: 'server',
        },
        ...detectCeleryService(dir, runner),
      ];
    }

    const flaskMatch = content.match(/(\w+)\s*=\s*Flask\(/);
    if (flaskMatch) {
      const module = toModule(candidate);
      return [
        { name: 'server', command: `${runner}flask --app ${module} run --debug`, type: 'server' },
        ...detectCeleryService(dir, runner),
      ];
    }

    if (/import\s+streamlit/.test(content)) {
      return [{ name: 'app', command: `${runner}streamlit run ${candidate}`, type: 'client' }];
    }
  }

  if (existsSync(join(dir, 'main.py'))) {
    return [{ name: 'server', command: `${runner}python main.py`, type: 'server' }];
  }

  return [];
}
