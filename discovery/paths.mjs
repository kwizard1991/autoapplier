import path from 'node:path';
import { realpath, lstat, readFile } from 'node:fs/promises';
import { validateQueue } from '../shared/contracts.mjs';

export function samePath(left,right) {
  const normalize=value=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
  return normalize(left)===normalize(right);
}

export async function rootedPath(root, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.split(/[\\/]/u).includes('..')) throw new Error('Paths must be relative to root without traversal');
  const resolvedRoot = await realpath(root), target = path.resolve(resolvedRoot,relative);
  const contained = value => { const rel = path.relative(resolvedRoot,value); return !rel.startsWith('..') && !path.isAbsolute(rel); };
  if (!contained(target)) throw new Error('Path escapes root');
  let component = resolvedRoot;
  for (const segment of path.relative(resolvedRoot,target).split(path.sep)) {
    component = path.join(component,segment);
    try { if ((await lstat(component)).isSymbolicLink()) throw new Error('Symlink path components are not permitted'); }
    catch(error) { if (error.code !== 'ENOENT') throw error; break; }
  }
  let ancestor = target;
  while (true) {
    try { if (!contained(await realpath(ancestor))) throw new Error('Symlink path escapes root'); break; }
    catch(error) { if (error.code !== 'ENOENT') throw error; const parent = path.dirname(ancestor); if (parent === ancestor) throw error; ancestor = parent; }
  }
  return target;
}
export async function outputPath(root, relative, reserved) {
  const target = await rootedPath(root,relative);
  const segments = relative.split(/[\\/]/u).filter(x=>x && x !== '.');
  if (!relative.endsWith('.json') || (segments.length > 1 && segments[0] !== 'queues' && !(segments[0] === 'state' && segments[1] === 'discovery'))) throw new Error('Queue output must be a root JSON file or under queues/ or state/discovery/');
  if (/^(tracker|profile|package|discovery|application)(?:[-.]|$)/iu.test(segments[0]) || reserved.some(file=>samePath(file,target))) throw new Error('Output overlaps protected project input');
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error('Output must be a regular queue file');
    validateQueue(JSON.parse(await readFile(target,'utf8')));
  } catch(error) { if (error.code !== 'ENOENT') throw new Error(`Refusing existing non-queue output: ${error.message}`); }
  return target;
}
