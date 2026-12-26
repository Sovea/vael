const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  "node_modules",
  ".next",
  ".turbo",
  "__pycache__",
  ".venv",
]);

const IGNORED_FILE_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

interface WebkitFileSystemEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebkitFileSystemEntry[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
}

function readAllDirectoryEntries(
  reader: NonNullable<WebkitFileSystemEntry["createReader"]> extends () => infer R ? R : never,
): Promise<WebkitFileSystemEntry[]> {
  return new Promise((resolve) => {
    const collected: WebkitFileSystemEntry[] = [];
    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(collected);
            return;
          }
          collected.push(...batch);
          readBatch();
        },
        () => resolve(collected),
      );
    };
    readBatch();
  });
}

async function collectEntryFiles(
  entry: WebkitFileSystemEntry,
  out: File[],
  maxCollect: number,
  depth = 0,
): Promise<void> {
  if (out.length >= maxCollect || depth > 12) return;
  const lowerName = entry.name.toLowerCase();

  if (entry.isFile && entry.file) {
    if (IGNORED_FILE_NAMES.has(lowerName)) return;
    const file = await new Promise<File | null>((resolve) => {
      entry.file?.(
        (f) => resolve(f),
        () => resolve(null),
      );
    });
    if (file && file.size > 0) {
      out.push(file);
    }
    return;
  }

  if (entry.isDirectory && entry.createReader) {
    if (IGNORED_DIRECTORY_NAMES.has(lowerName)) return;
    const children = await readAllDirectoryEntries(entry.createReader());
    for (const child of children) {
      if (out.length >= maxCollect) break;
      await collectEntryFiles(child, out, maxCollect, depth + 1);
    }
  }
}

/**
 * Extract files from a DragEvent's DataTransfer, recursively traversing dropped folders
 * via `webkitGetAsEntry()` while skipping noisy build/VCS directories and OS metadata files.
 */
export async function extractDroppedFiles(
  dataTransfer: DataTransfer,
  maxCollect = 500,
): Promise<File[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries: WebkitFileSystemEntry[] = [];
  for (const item of items) {
    if (item.kind !== "file") continue;
    const rawEntry =
      typeof item.webkitGetAsEntry === "function"
        ? (item.webkitGetAsEntry() as unknown as WebkitFileSystemEntry | null)
        : null;
    if (rawEntry) entries.push(rawEntry);
  }

  if (entries.length > 0 && entries.some((e) => e.isDirectory)) {
    const collected: File[] = [];
    for (const entry of entries) {
      if (collected.length >= maxCollect) break;
      await collectEntryFiles(entry, collected, maxCollect, 0);
    }
    return collected;
  }

  return Array.from(dataTransfer.files ?? []).filter(
    (f) => !IGNORED_FILE_NAMES.has(f.name.toLowerCase()),
  );
}
