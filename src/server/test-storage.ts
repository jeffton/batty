import { tmpdir } from "node:os";

// Real per-test SQLite/WAL files, including on reopen, without physical disk flushes.
// Executable fixtures still use the host's configured temporary directory.
export const storageRoot = process.platform === "linux" ? "/dev/shm" : tmpdir();
