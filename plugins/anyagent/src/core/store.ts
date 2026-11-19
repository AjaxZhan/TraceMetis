import { mkdir, readFile, writeFile, rename, readdir, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, SessionSnapshot, SessionStore } from './types.js';
import { AnyAgentError } from './errors.js';

function validId(id: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new AnyAgentError('INVALID_ID', 'Invalid session ID.');
}
export class MemorySessionStore implements SessionStore {
  private snapshots = new Map<string, SessionSnapshot>();
  private journals = new Map<string, AgentEvent[]>();
  async save(s: SessionSnapshot): Promise<void> {
    this.snapshots.set(s.id, structuredClone(s));
  }
  async load(id: string): Promise<SessionSnapshot | undefined> {
    return structuredClone(this.snapshots.get(id));
  }
  async list(): Promise<SessionSnapshot[]> {
    return structuredClone([...this.snapshots.values()]);
  }
  async append(e: AgentEvent): Promise<void> {
    const journal = this.journals.get(e.sessionId) ?? [];
    journal.push(structuredClone(e));
    this.journals.set(e.sessionId, journal);
  }
  async events(id: string): Promise<AgentEvent[]> {
    return structuredClone(this.journals.get(id) ?? []);
  }
}
export class FileSessionStore implements SessionStore {
  constructor(public readonly directory: string) {}
  private path(id: string, extension: string): string {
    validId(id);
    return join(this.directory, `${id}.${extension}`);
  }
  private async init(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
  }
  async save(snapshot: SessionSnapshot): Promise<void> {
    await this.init();
    const path = this.path(snapshot.id, 'json');
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    await rename(temporary, path);
  }
  async load(id: string): Promise<SessionSnapshot | undefined> {
    try {
      const data = JSON.parse(await readFile(this.path(id, 'json'), 'utf8')) as SessionSnapshot;
      if (data.version !== 1 || data.id !== id)
        throw new AnyAgentError('INVALID_SNAPSHOT', 'Unsupported or invalid session snapshot.');
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  async list(): Promise<SessionSnapshot[]> {
    await this.init();
    const entries = await readdir(this.directory);
    const snapshots = await Promise.all(
      entries.filter((f) => f.endsWith('.json')).map((f) => this.load(f.slice(0, -5))),
    );
    return snapshots
      .filter((s): s is SessionSnapshot => !!s)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async append(event: AgentEvent): Promise<void> {
    await this.init();
    await appendFile(this.path(event.sessionId, 'jsonl'), JSON.stringify(event) + '\n', {
      mode: 0o600,
    });
  }
  async events(id: string): Promise<AgentEvent[]> {
    try {
      const lines = (await readFile(this.path(id, 'jsonl'), 'utf8')).split('\n');
      const events: AgentEvent[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line) as AgentEvent);
        } catch (error) {
          if (i < lines.length - 1) throw error;
        } // tolerate a crash-truncated last record
      }
      return events;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}
