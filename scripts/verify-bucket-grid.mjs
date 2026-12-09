// 纯函数验证：bucketGridCells / groupHistograms（native 桶 min-scale 归并）
// 数据 = 12-08 17:06 run 的真实桶（实测抓取时保存的边界）
import { bucketGridCells, gridLower } from '../src/services/prom-query.js';

const series = [
    { name: 'WAIMO', buckets: [
        { lower: 15.657152993403198, upper: 16.0, count: 1 },
        { lower: 25.767845311188065, upper: 26.332087650463432, count: 1 },
        { lower: 42.407572581111715, upper: 43.336177501980565, count: 1 },
        { lower: 57.43069040009941, upper: 58.68825876509895, count: 1 },
        { lower: 98.70149282610821, upper: 100.86277408690472, count: 1 },
    ] },  // scale 5（桶宽比 1.0219）
    { name: 'SelectedOMC', buckets: [
        { lower: 248.48780665966595, upper: 249.1615254501418, count: 1 },
        { lower: 251.8747165738464, upper: 252.5576182086699, count: 1 },
        { lower: 253.92898110082803, upper: 254.61745241181, count: 1 },
    ] },  // scale 8（桶宽比 1.00271）
    { name: 'West', buckets: [
        { lower: 861.0779292198035, upper: 863.4125483255773, count: 1 },
    ] },  // scale 8
];

// 全局网格：格宽 = 最粗桶宽（scale 5 → log2 宽 ≈ 0.0312）
const { width, cells } = bucketGridCells(series.map((s) => s.buckets));
const idxs = [...cells.keys()].sort((a, b) => a - b);
console.log(`全局格宽 log2 = ${width.toFixed(4)}（≈ 2^(-5) ✓ ${Math.abs(width - 1 / 32) < 0.001}）`);
console.log('全局网格（idx → 下边界 → 计数）：');
for (const i of idxs) console.log(`  idx=${i}  lower=${gridLower(i, width).toFixed(1)}  count=${cells.get(i)}`);

// 期望：WAIMO 5 个值落 5 个格；SelectedOMC 3 个值（248/252/254）应合并进更少的格：
// 251.87/253.93 与 248.49 的 log2 差 / (1/32) 分别 ≈ 0.51/0.79 → floor 后同格或邻格
console.log('\n按 series 归并（验证细桶无损落格）：');
for (const s of series) {
    const g = bucketGridCells([s.buckets], width);
    const row = [...g.cells.keys()].sort((a, b) => a - b).map((i) => `${gridLower(i, width).toFixed(1)}:${g.cells.get(i)}`);
    console.log(`  ${s.name.padEnd(12)} ${row.join('  ')}`);
}

// 计数守恒：全局格计数总和 = 全部桶计数总和
const total = idxs.reduce((a, i) => a + cells.get(i), 0);
const expect = series.reduce((a, s) => a + s.buckets.reduce((x, b) => x + b.count, 0), 0);
console.log(`\n计数守恒：${total} == ${expect} → ${total === expect}`);
