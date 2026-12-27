import { createHash, randomBytes } from 'crypto';
import { EditChunk } from './changeModeChunker.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Logger } from './logger.js';

interface CacheEntry {
  chunks: EditChunk[];
  timestamp: number;
  promptHash: string;
}

// Per-user cache directory: a shared directory in os.tmpdir() lets another
// local user pre-create or read entries (issue #113). POSIX systems get a uid
// suffix; Windows already has a per-user temp dir and falls back to username.
function cacheDirName(): string {
  if (typeof process.getuid === 'function') {
    return `gemini-mcp-chunks-${process.getuid()}`;
  }
  try {
    return `gemini-mcp-chunks-${os.userInfo().username}`;
  } catch {
    return 'gemini-mcp-chunks';
  }
}

const CACHE_DIR = path.join(os.tmpdir(), cacheDirName());
const CACHE_TTL = 10 * 60 * 1000;
const MAX_CACHE_FILES = 50;
const CACHE_DIR_MODE = 0o700;
const CACHE_FILE_MODE = 0o600;
const CACHE_KEY_BYTES = 16; // 128-bit random capability key -> 32 hex chars

/** Cache keys are 128-bit random tokens: 32 lowercase hex characters. */
export const CACHE_KEY_RE = /^[a-f0-9]{32}$/;

export function isValidCacheKey(key: unknown): key is string {
  return typeof key === 'string' && CACHE_KEY_RE.test(key);
}

function ensureCacheDir(): void {
  // Create owner-only; recursive mkdir only applies mode to newly created dirs,
  // so chmod below also tightens a directory left world-readable by an older
  // version of this tool.
  fs.mkdirSync(CACHE_DIR, { recursive: true, mode: CACHE_DIR_MODE });

  const stat = fs.lstatSync(CACHE_DIR);
  if (!stat.isDirectory()) {
    throw new Error(`Cache path is not a directory (possible symlink): ${CACHE_DIR}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`Cache directory is owned by another user: ${CACHE_DIR}`);
  }
  fs.chmodSync(CACHE_DIR, CACHE_DIR_MODE);
}

/**
 * Caches chunks from a changeMode response
 * @param prompt The original prompt (recorded as a hash in the entry metadata)
 * @param chunks The parsed and chunked edits
 * @returns A random cache key for retrieval
 */
export function cacheChunks(prompt: string, chunks: EditChunk[]): string {
  ensureCacheDir();
  cleanExpiredFiles(); // Cleanup on each write

  // Random capability key: a key derived from the prompt would let any client
  // that knows the prompt read another session's cached chunks (issue #113).
  const promptHash = createHash('sha256').update(prompt).digest('hex');
  const cacheKey = randomBytes(CACHE_KEY_BYTES).toString('hex');
  const filePath = path.join(CACHE_DIR, `${cacheKey}.json`);

  // Store with metadata
  const cacheData: CacheEntry = {
    chunks,
    timestamp: Date.now(),
    promptHash
  };

  try {
    fs.writeFileSync(filePath, JSON.stringify(cacheData), { mode: CACHE_FILE_MODE });
    // Tighten a pre-existing file created by an older version (umask default).
    fs.chmodSync(filePath, CACHE_FILE_MODE);
    Logger.debug(`Cached ${chunks.length} chunks to file: ${cacheKey}.json`);
  } catch (error) {
    Logger.error(`Failed to cache chunks: ${error}`);
  }
  enforceFileLimits();
  return cacheKey;
}

/**
 * Retrieves cached chunks if they exist and haven't expired
 * @param cacheKey The cache key returned from cacheChunks
 * @returns The cached chunks or null if expired/not found
 */
export function getChunks(cacheKey: string): EditChunk[] | null {
  // Primary validation: cacheKey must be exactly 32 lowercase hex chars
  // (128-bit random token). This blocks path traversal payloads at the source.
  if (!isValidCacheKey(cacheKey)) {
    Logger.debug(`Rejected invalid cacheKey format: ${JSON.stringify(cacheKey)}`);
    return null;
  }

  const filePath = path.join(CACHE_DIR, `${cacheKey}.json`);
  
  // Defense-in-depth: ensure resolved path stays inside CACHE_DIR
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(CACHE_DIR) + path.sep)) {
    Logger.debug(`Rejected cacheKey escaping CACHE_DIR: ${cacheKey}`);
    return null;
  }
  
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    
    const fileContent = fs.readFileSync(filePath, 'utf-8');
    const data: CacheEntry = JSON.parse(fileContent);
    
    if (Date.now() - data.timestamp > CACHE_TTL) {
      fs.unlinkSync(filePath);
      Logger.debug(`Cache expired for ${cacheKey}, deleted file`);
      return null;
    }
    
    Logger.debug(`Cache hit for ${cacheKey}, returning ${data.chunks.length} chunks`);
    return data.chunks;
  } catch (error) {
    Logger.debug(`Cache read error for ${cacheKey}: ${error}`);
    // Note: intentionally NOT deleting the file here. The old behaviour
    // silently unlinked files on parse errors, which created a DELETE
    // path-traversal primitive when cacheKey was not validated upstream.
    // With the format check in fetch-chunk.tool.ts this path is unreachable
    // for valid callers, but leave the file alone regardless.
    return null;
  }
}

function cleanExpiredFiles(): void {
  try {
    ensureCacheDir();
    const files = fs.readdirSync(CACHE_DIR);
    const now = Date.now();
    let cleaned = 0;
    
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      
      const filePath = path.join(CACHE_DIR, file);
      try {
        const stats = fs.statSync(filePath);
        if (now - stats.mtimeMs > CACHE_TTL) {
          fs.unlinkSync(filePath);
          cleaned++;
        }
      } catch (error) {
        // Individual file error - continue with others
        Logger.debug(`Error checking file ${file}: ${error}`);
      }
    }
    
    if (cleaned > 0) {
      Logger.debug(`Cleaned ${cleaned} expired cache files`);
    }
  } catch (error) {
    // Non-critical, just log
    Logger.debug(`Cache cleanup error: ${error}`);
  }
}


 // maximum file count limit (FIFO) --> LRU?

function enforceFileLimits(): void {
  try {
    const files = fs.readdirSync(CACHE_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => ({
        name: f,
        path: path.join(CACHE_DIR, f),
        mtime: fs.statSync(path.join(CACHE_DIR, f)).mtimeMs
      }))
      .sort((a, b) => a.mtime - b.mtime); // Oldest first
    
    // Remove oldest files if over limit
    if (files.length > MAX_CACHE_FILES) {
      const toRemove = files.slice(0, files.length - MAX_CACHE_FILES);
      for (const file of toRemove) {
        try {
          fs.unlinkSync(file.path);
        } catch {}
      }
      Logger.debug(`Removed ${toRemove.length} old cache files to enforce limit`);
    }
  } catch (error) {
    Logger.debug(`Error enforcing file limits: ${error}`);
  }
}

export function getCacheStats(): { size: number; ttl: number; maxSize: number; cacheDir: string } {
  ensureCacheDir();
  let size = 0;
  
  try {
    const files = fs.readdirSync(CACHE_DIR);
    size = files.filter(f => f.endsWith('.json')).length;
  } catch {}
  
  return {
    size,
    ttl: CACHE_TTL,
    maxSize: MAX_CACHE_FILES,
    cacheDir: CACHE_DIR
  };
}

export function clearCache(): void { // !
  try {
    ensureCacheDir();
    const files = fs.readdirSync(CACHE_DIR);
    
    for (const file of files) {
      if (file.endsWith('.json')) {
        fs.unlinkSync(path.join(CACHE_DIR, file));
      }
    }
    
    Logger.debug('Cache emptied');
  } catch (error) {
    Logger.error(`Failed to empty cache: ${error}`);
  }
}