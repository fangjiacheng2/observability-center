import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * 可拖拽列宽：每列的宽度都是表格宽度的百分比，各列合计始终为 100。
 *
 * - 未拖过的列使用调用方给出的默认百分比
 * - 拖动某一列时，增减的宽度由其余各列按原有比例分摊
 * - 拖过的宽度按百分比保存到 localStorage；双击手柄恢复该列的默认宽度，其余列相应调整
 */
const MIN_PERCENT = 3;
const MAX_PERCENT = 70;
const RESIZING_CLASS = 'obs-col-resizing';

function round(value) {
    return Math.round(value * 100) / 100;
}

function readSaved(storageKey, defaults) {
    try {
        const raw = window.localStorage.getItem(storageKey);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return {};
        const saved = {};
        let total = 0;
        for (const key of Object.keys(defaults)) {
            const value = parsed[key];
            if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_PERCENT || value > MAX_PERCENT) return {};
            saved[key] = value;
            total += value;
        }
        return Math.abs(total - 100) < 0.5 ? saved : {};
    } catch {
        return {};
    }
}

export function useResizableColumns(storageKey, defaults) {
    const [saved, setSaved] = useState(() => readSaved(storageKey, defaults));
    const dragRef = useRef(null);

    useEffect(() => {
        try {
            window.localStorage.setItem(storageKey, JSON.stringify(saved));
        } catch {
            /* localStorage 不可用（隐私模式等）时静默忽略 */
        }
    }, [storageKey, saved]);

    // 卸载兜底：拖拽途中离开页面时清掉 body 上的拖拽标记
    useEffect(() => () => document.body.classList.remove(RESIZING_CLASS), []);

    const widths = useMemo(() => ({ ...defaults, ...saved }), [defaults, saved]);

    const onHandlePointerDown = useCallback((event, key) => {
        if (event.button !== 0) return;
        // 表头行横跨整个表格，它的宽度就是各列百分比的计算基数
        const headerRow = event.currentTarget.parentElement.parentElement;
        dragRef.current = { key, startX: event.clientX, base: widths, tableWidth: headerRow.getBoundingClientRect().width };
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        // 拖拽期间给 body 打标记：样式表据此锁定光标并禁用文字选择
        document.body.classList.add(RESIZING_CLASS);
    }, [widths]);

    const onHandlePointerMove = useCallback((event) => {
        const drag = dragRef.current;
        if (!drag) return;
        const moved = ((event.clientX - drag.startX) / drag.tableWidth) * 100;
        // 其余各列中最窄的一列分摊后不能低于下限，由此得出本列的上限
        const others = Object.entries(drag.base).filter(([column]) => column !== drag.key);
        const rest = 100 - drag.base[drag.key];
        const narrowest = Math.min(...others.map(([, value]) => value));
        const upper = Math.min(MAX_PERCENT, 100 - (MIN_PERCENT * rest) / narrowest);
        const next = Math.min(upper, Math.max(MIN_PERCENT, drag.base[drag.key] + moved));
        // 本列增减的宽度由其余列按原有比例分摊，合计保持 100
        const factor = (100 - next) / rest;
        setSaved(Object.fromEntries(Object.entries(drag.base).map(([column, value]) => [
            column, round(column === drag.key ? next : value * factor),
        ])));
    }, []);

    const onHandlePointerUp = useCallback((event) => {
        dragRef.current = null;
        event.currentTarget.releasePointerCapture?.(event.pointerId);
        document.body.classList.remove(RESIZING_CLASS);
    }, []);

    const resetColumn = useCallback((key) => {
        setSaved((previous) => {
            const current = { ...defaults, ...previous };
            const others = Object.keys(current).filter((column) => column !== key);
            const total = others.reduce((sum, column) => sum + current[column], 0);
            const factor = total ? (100 - defaults[key]) / total : 1;
            return Object.fromEntries(Object.keys(current).map((column) => [
                column, round(column === key ? defaults[key] : current[column] * factor),
            ]));
        });
    }, [defaults]);

    const resetAll = useCallback(() => setSaved({}), []);

    return { widths, onHandlePointerDown, onHandlePointerMove, onHandlePointerUp, resetColumn, resetAll };
}
