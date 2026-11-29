import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { moveSdkProject, sdkProjectName } from './sdk-projects.js';

const BASE = '/Users/someone/agents/ada/missions/';
/** A path of 278 characters. */
const LONG = `/tmp/${'deep/'.repeat(54)}end`;

describe('the name of the SDK project folder (§3.3)', () => {
  it('replaces each UTF-16 unit outside a-z, A-Z and 0-9 with a hyphen', () => {
    expect(sdkProjectName(`${BASE}m_under_score`)).toBe('-Users-someone-agents-ada-missions-m-under-score');
    expect(sdkProjectName(`${BASE}dot.name.v2`)).toBe('-Users-someone-agents-ada-missions-dot-name-v2');
    expect(sdkProjectName(`${BASE}with space`)).toBe('-Users-someone-agents-ada-missions-with-space');
    expect(sdkProjectName(`${BASE}UpperCase`)).toBe('-Users-someone-agents-ada-missions-UpperCase');
    expect(sdkProjectName(`${BASE}caffè-ñ`)).toBe('-Users-someone-agents-ada-missions-caff---');
  });

  it('cuts a name longer than 200 characters to 200, then adds a hyphen and a base-36 hash of the whole path', () => {
    expect(LONG).toHaveLength(278);
    const name = sdkProjectName(LONG);
    expect(name).toBe(`${LONG.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)}-oedwuk`);
    expect(name).toHaveLength(207);
    // Exactly 200 characters stay whole.
    const two = `/${'a'.repeat(199)}`;
    expect(sdkProjectName(two)).toBe(`-${'a'.repeat(199)}`);
  });

  it('gives the same names as the rule in the installed SDK', () => {
    // The rule is copied from the SDK. This reads the SDK's own functions from its file and runs them.
    const require = createRequire(import.meta.url);
    const file = join(dirname(require.resolve('@anthropic-ai/claude-agent-sdk')), 'sdk.mjs');
    const src = readFileSync(file, 'utf8');
    const hash = /function (\w+)\(e\)\{let t=0;for\(let n=0;n<e\.length;n\+\+\)t=\(t<<5\)-t\+e\.charCodeAt\(n\)\|0;return t\}/.exec(src);
    const rest =
      /var (\w+)=200;function (\w+)\(e\)\{return Math\.abs\((\w+)\(e\)\)\.toString\(36\)\}function (\w+)\(e\)\{return e\.replace\(\/\[\^a-zA-Z0-9\]\/g,"-"\)\}function (\w+)\(e\)\{let t=\4\(e\);if\(t\.length<=\1\)return t;return`\$\{t\.slice\(0,\1\)\}-\$\{\2\(e\)\}`\}/.exec(
        src,
      );
    expect(hash, 'the hash function of the SDK').not.toBeNull();
    expect(rest, 'the naming function of the SDK').not.toBeNull();
    const sdkName = new Function(`${hash![0]}\n${rest![0]}\nreturn ${rest![5]};`)() as (p: string) => string;
    for (const p of [`${BASE}m_under_score`, `${BASE}dot.name.v2`, `${BASE}with space`, `${BASE}UpperCase`, `${BASE}caffè-ñ`, LONG, `/${'x'.repeat(300)}`]) {
      expect(sdkProjectName(p)).toBe(sdkName(p));
    }
  });
});

describe('the rename of the SDK project folder', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'mission-agent-projects-'));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const projectOf = (path: string) => join(tmp, 'projects', sdkProjectName(path));

  it('renames the folder of the old path to the name of the new path, with its files', () => {
    mkdirSync(projectOf('/r/missions/m_abc'), { recursive: true });
    writeFileSync(join(projectOf('/r/missions/m_abc'), 's1.jsonl'), '{"a":1}\n');
    const r = moveSdkProject(tmp, '/r/missions/m_abc', '/r/missions/news');
    expect(r.moved).toBe(true);
    expect(existsSync(projectOf('/r/missions/m_abc'))).toBe(false);
    expect(readFileSync(join(projectOf('/r/missions/news'), 's1.jsonl'), 'utf8')).toBe('{"a":1}\n');
  });

  it('does nothing when the old folder does not exist, and leaves both when the new one exists', () => {
    expect(moveSdkProject(tmp, '/r/missions/m_abc', '/r/missions/news')).toEqual({ moved: false, none: true, reason: 'the mission has no conversation folder yet' });
    mkdirSync(projectOf('/r/missions/m_abc'), { recursive: true });
    mkdirSync(projectOf('/r/missions/news'), { recursive: true });
    const r = moveSdkProject(tmp, '/r/missions/m_abc', '/r/missions/news');
    expect(r.moved).toBe(false);
    expect(r.moved === false && r.none).toBe(false);
    expect(existsSync(projectOf('/r/missions/m_abc'))).toBe(true);
    expect(existsSync(projectOf('/r/missions/news'))).toBe(true);
  });
});
