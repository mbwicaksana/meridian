import fs from "fs";
import path from "path";
import crypto from "crypto";

/**
 * Atomically write JSON to a file: write and fsync a temporary file, then rename.
 * @param {string} filePath — destination file
 * @param {*} data — JSON-serializable data
 * @param {number} [spaces=2] — JSON.stringify indent
 */
export function atomicWriteJson(filePath, data, spaces = 2, tempOwnerIdentity = null, options = {}) {
  const directory = path.dirname(filePath);
  const ownerSegment = typeof tempOwnerIdentity === "string" && /^[a-f0-9]{16}$/.test(tempOwnerIdentity)
    ? `.${tempOwnerIdentity}`
    : "";
  const tmp = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}${ownerSegment}.${crypto.randomUUID()}.tmp`,
  );
  const serialized = JSON.stringify(data, null, spaces);
  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, serialized, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
    renamed = true;

    try {
      const dirFd = fs.openSync(directory, "r");
      try {
        (options.fsyncDirectory || fs.fsyncSync)(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch (error) {
      if (options.strictDirectoryFsync) throw error;
      if (fs.readFileSync(filePath, "utf8") !== serialized) throw error;
    }

    if (fs.readFileSync(filePath, "utf8") !== serialized) {
      throw new Error(`Post-write verification failed for ${filePath}`);
    }
  } catch (error) {
    if (options.strictDirectoryFsync) throw error;
    if (!renamed || fs.readFileSync(filePath, "utf8") !== serialized) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export function atomicWriteText(filePath, contents) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tmp = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
    const dirFd = fs.openSync(directory, "r");
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export function atomicWriteJsonExclusive(filePath, data, spaces = 2) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const serialized = `${JSON.stringify(data, null, spaces)}\n`;
  const tmp = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, serialized, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(tmp, filePath);
    fs.unlinkSync(tmp);
    const dirFd = fs.openSync(directory, "r");
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    return serialized;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
