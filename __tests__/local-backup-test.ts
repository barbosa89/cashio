/// <reference types="node" />

import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system/legacy';
import { backupDatabaseAsync, openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';

import { createLocalBackup, removeLocalBackupFile, restoreLocalBackup } from '@/lib/backup/local-backup';

jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: jest.fn(),
  randomUUID: jest.fn(),
}));
jest.mock('expo-file-system/legacy', () => ({
  get cacheDirectory() {
    return mockCacheUri;
  },
  EncodingType: { Base64: 'base64' },
  copyAsync: jest.fn(),
  deleteAsync: jest.fn(),
  getInfoAsync: jest.fn(),
  readAsStringAsync: jest.fn(),
  writeAsStringAsync: jest.fn(),
}));
jest.mock('expo-sqlite', () => ({
  backupDatabaseAsync: jest.fn(),
  openDatabaseAsync: jest.fn(),
}));

let directory: string;
let mockCacheUri: string;
type DatabaseHandle = {
  sqlite: DatabaseSync;
  databasePath: string;
  closeAsync(): Promise<void>;
  getFirstAsync(sql: string): Promise<unknown>;
};

const handles: DatabaseHandle[] = [];

function makeDatabase(path: string): DatabaseHandle {
  const sqlite = new DatabaseSync(path);
  const handle = {
    sqlite,
    databasePath: path,
    closeAsync: async () => {
      if (sqlite.isOpen) sqlite.close();
    },
    getFirstAsync: async (sql: string) => sqlite.prepare(sql).get() ?? null,
  };
  handles.push(handle);
  return handle;
}

function asExpo(handle: DatabaseHandle): SQLiteDatabase {
  return handle as unknown as SQLiteDatabase;
}

beforeEach(() => {
  jest.resetAllMocks();
  directory = mkdtempSync(join(tmpdir(), 'cashio-backup-test-'));
  mockCacheUri = pathToFileURL(directory + '/').href;

  jest.mocked(Crypto.randomUUID).mockImplementation(randomUUID);
  jest.mocked(Crypto.digestStringAsync).mockImplementation(async (_, value) =>
    createHash('sha256').update(value).digest('hex')
  );
  jest.mocked(openDatabaseAsync).mockImplementation(async (name, _, dir) =>
    asExpo(makeDatabase(join(dir ?? directory, name)))
  );
  jest.mocked(backupDatabaseAsync).mockImplementation(async ({ sourceDatabase, destDatabase }) => {
    const source = sourceDatabase as unknown as DatabaseHandle;
    await backup(source.sqlite, destDatabase.databasePath);
  });
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => ({
    exists: true,
    isDirectory: false,
    modificationTime: 0,
    size: statSync(fileURLToPath(uri)).size,
    uri,
  }));
  jest.mocked(FileSystem.readAsStringAsync).mockImplementation(async (uri) =>
    readFileSync(fileURLToPath(uri), 'base64')
  );
  jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, value) => {
    writeFileSync(fileURLToPath(uri), value, 'base64');
  });
  jest.mocked(FileSystem.copyAsync).mockImplementation(async ({ from, to }) => {
    copyFileSync(fileURLToPath(from), fileURLToPath(to));
  });
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async (uri) => {
    rmSync(fileURLToPath(uri), { force: true });
  });
});

afterEach(async () => {
  for (const handle of handles.splice(0).reverse()) await handle.closeAsync();
  rmSync(directory, { recursive: true, force: true });
});

test('restores a committed movement still in WAL while a reader pins an older snapshot', async () => {
  const source = makeDatabase(join(directory, 'live.db'));
  source.sqlite.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE transactions (id INTEGER PRIMARY KEY, description TEXT NOT NULL);
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  const reader = makeDatabase(source.databasePath);
  reader.sqlite.exec('BEGIN');
  expect(reader.sqlite.prepare('SELECT id FROM transactions').all()).toEqual([]);
  source.sqlite.exec("INSERT INTO transactions VALUES (1, 'Synthetic movement')");
  expect(source.sqlite.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy).toBe(1);

  const snapshot = await createLocalBackup(asExpo(source));
  expect(handles[2].sqlite.isOpen).toBe(false);
  expect(source.sqlite.isOpen).toBe(true);
  expect(FileSystem.copyAsync).not.toHaveBeenCalled();

  await restoreLocalBackup(snapshot);
  const restored = makeDatabase(join(directory, 'cashio.db'));
  expect(restored.sqlite.prepare('SELECT * FROM transactions').all()).toEqual([
    { id: 1, description: 'Synthetic movement' },
  ]);
  reader.sqlite.exec('ROLLBACK');
  await removeLocalBackupFile(snapshot.localUri);
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(snapshot.localUri, { idempotent: true });
});

test('rejects and deletes an empty snapshot even if the native backup reports success', async () => {
  const source = makeDatabase(join(directory, 'live.db'));
  source.sqlite.exec('CREATE TABLE transactions (id INTEGER PRIMARY KEY)');
  jest.mocked(backupDatabaseAsync).mockResolvedValue(undefined);

  await expect(createLocalBackup(asExpo(source))).rejects.toThrow('backupPrepareFailed');
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled();
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
    expect.stringMatching(/cashio-backup-.*\.db$/),
    { idempotent: true }
  );
  expect(handles[1].sqlite.isOpen).toBe(false);
  expect(source.sqlite.isOpen).toBe(true);
});

test('cleans up a failed snapshot and propagates the backup error', async () => {
  const source = makeDatabase(join(directory, 'live.db'));
  const error = new Error('SQLite backup failed');
  jest.mocked(backupDatabaseAsync).mockRejectedValue(error);

  await expect(createLocalBackup(asExpo(source))).rejects.toBe(error);
  expect(FileSystem.readAsStringAsync).not.toHaveBeenCalled();
  expect(FileSystem.deleteAsync).toHaveBeenCalled();
  expect(handles[1].sqlite.isOpen).toBe(false);
});
