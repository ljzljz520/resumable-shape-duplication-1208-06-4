#!/usr/bin/env node
// 从 src/core.js 的同一生成器产出样例文件 sample/interleaved-fragments-5000.json
import { createRequire } from 'node:module';
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Core = require('../src/core.js');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const fragments = Core.buildFragments(Core.SAMPLE_FRAGMENT_COUNT, 20261209, 3);
const bytes = Core.bytesFromFragments(fragments);
const checksum = Core.fnv1aHex(bytes);

const sample = {
  meta: {
    name: 'interleaved-fragments-5000',
    description: '5000 个交错片段：序号 i 按 i % 3 在 A/B/C 三条通道间交错，每片段携带 1 个确定字节',
    fragmentCount: fragments.length,
    byteCount: bytes.length,
    laneCount: 3,
    lanes: Core.LANES,
    seed: 20261209,
    checksumFnv1a32: checksum,
    replayModes: Core.REPLAY_MODES
  },
  // 紧凑三元组/四元组：[seq, laneIndex, laneSeq, byte]
  fragments: fragments.map((f) => [f.seq, Core.LANES.indexOf(f.lane), f.laneSeq, f.byte])
};

const outPath = join(root, 'sample', 'interleaved-fragments-5000.json');
await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify(sample), 'utf8');
console.log(`written ${outPath}`);
console.log(`fragments=${sample.meta.fragmentCount} checksum=${checksum} bytes=${bytes.length}`);
console.log('plans:', {
  byte: Core.buildChunkPlan(5000, 'byte').length,
  septet: Core.buildChunkPlan(5000, 'septet').length,
  segment: Core.buildChunkPlan(5000, 'segment').length
});
