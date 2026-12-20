import fs from 'node:fs/promises';

/** Pembaca berkas akses-acak agar media besar dapat diproses tanpa dimuat utuh ke memori. */
export class FileReader {
  static async open(filePath) {
    const handle = await fs.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      return new FileReader(handle, size);
    } catch (err) {
      await handle.close().catch(() => {});
      throw err;
    }
  }

  constructor(handle, size) {
    this.handle = handle;
    this.size = size;
  }

  async read(offset, length) {
    if (length <= 0 || offset >= this.size) return Buffer.alloc(0);
    if (offset < 0) throw new RangeError('Posisi baca di luar berkas.');
    const wanted = Math.min(length, this.size - offset);
    const buffer = Buffer.allocUnsafe(wanted);
    let total = 0;
    while (total < wanted) {
      const { bytesRead } = await this.handle.read(buffer, total, wanted - total, offset + total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return total === wanted ? buffer : buffer.subarray(0, total);
  }

  async close() {
    await this.handle.close().catch(() => {});
  }
}
