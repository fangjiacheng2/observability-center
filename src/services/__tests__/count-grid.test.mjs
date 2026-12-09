// countGrid / cascadePool 测试：count 类卡片级联收敛与行/列聚合的纯逻辑回归锚定。
// P1 回归点：级联只收敛筛选维度，行/列维度取值域必须完整保留（热力图形态可达）。
import assert from 'node:assert/strict';
import { cascadePool, countGrid, MISSING, dimValue } from '../prom-query.js';

const row = (labels, value) => ({ m: labels, value });
const TYPE = 'gen_ai_agent_a2at_workflow_type';
const STATUS = 'gen_ai_agent_a2at_workflow_status';
const L = (type, status, service = 'complaint-waimo') => ({ [TYPE]: type, [STATUS]: status, service_name: service });

// 1. 无筛选维度：3 条 series（2 type × 2 status）→ 2×2 值域完整，格值与行合计正确
{
    const rows = [
        row(L('repair', 'completed'), 5),
        row(L('repair', 'failed'), 3),
        row(L('diagnosis', 'completed', 'complaint-west'), 2),
    ];
    const { filtered } = cascadePool(rows, []);
    assert.equal(filtered.length, 3);
    const grid = countGrid(filtered, TYPE, STATUS);
    assert.deepEqual(grid.rowKeys, ['diagnosis', 'repair']);
    assert.deepEqual(grid.colKeys, ['completed', 'failed']); // 热力图分支可达（P1 回归锚定）
    assert.equal(grid.cellMap.get('repair|completed'), 5);
    assert.equal(grid.cellMap.get('repair|failed'), 3);
    assert.equal(grid.cellMap.get('diagnosis|completed'), 2);
    assert.equal(grid.cellMap.get('diagnosis|failed') || 0, 0);
    assert.equal(grid.rowTotals.get('repair'), 8);
    assert.equal(grid.rowTotals.get('diagnosis'), 2);
}

// 2. 级联只收敛筛选维度：行/列值域不塌缩（P1 核心断言）
{
    const rows = [
        row(L('repair', 'completed', 'complaint-waimo'), 5),
        row(L('repair', 'failed', 'complaint-waimo'), 3),
        row(L('repair', 'completed', 'complaint-west'), 2),
        row(L('diagnosis', 'completed', 'complaint-west'), 7),
    ];
    const { domains, filtered } = cascadePool(rows, ['service_name']);
    assert.deepEqual(domains[0].values, ['complaint-waimo', 'complaint-west']);
    assert.equal(domains[0].value, 'complaint-waimo'); // 默认取联动后第一个值
    assert.equal(filtered.length, 2); // 只剩该 service 的序列
    const grid = countGrid(filtered, TYPE, STATUS);
    assert.deepEqual(grid.rowKeys, ['repair']); // 该切片下的行域
    assert.deepEqual(grid.colKeys, ['completed', 'failed']); // 列域完整，不塌缩成单值
}

// 3. 用户选择失效 → 回退联动后第一个值；合法选择 → 过滤生效
{
    const rows = [
        row(L('repair', 'completed', 'complaint-waimo'), 5),
        row(L('diagnosis', 'completed', 'complaint-west'), 2),
    ];
    const stale = cascadePool(rows, ['service_name'], { service_name: 'gone' });
    assert.equal(stale.domains[0].value, 'complaint-waimo');
    const chosen = cascadePool(rows, ['service_name'], { service_name: 'complaint-west' });
    assert.equal(chosen.filtered.length, 1);
    assert.equal(chosen.filtered[0].m[TYPE], 'diagnosis');
}

// 4. colLabel 缺省 → 柱状图分支（colKeys=[null]）；rowLabel 缺省 → MISSING 单行
{
    const rows = [row(L('repair', 'completed'), 5), row(L('diagnosis', 'completed'), 7)];
    const bars = countGrid(rows, TYPE, null);
    assert.deepEqual(bars.colKeys, [null]);
    assert.equal(bars.rowTotals.get('repair'), 5);
    assert.equal(bars.rowTotals.get('diagnosis'), 7);
    const single = countGrid(rows, null, STATUS);
    assert.deepEqual(single.rowKeys, [MISSING]);
    assert.equal(single.cellMap.get(`${MISSING}|completed`), 12);
    assert.equal(dimValue({}, 'nope'), MISSING);
}

console.log('count-grid checks passed');
