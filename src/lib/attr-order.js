/** 属性键排序比较器：目录（order，gen-catalog 按 source 分组生成 ATTR_ORDER）内的键按目录序在前；
 *  目录外排最后，同级字母序兜底。供 inspector 属性表排序与单测共用。 */
export function attrKeyComparator(order) {
    const rank = new Map(order.map((n, i) => [n, i]));
    return (a, b) => (rank.get(a) ?? rank.size) - (rank.get(b) ?? rank.size) || a.localeCompare(b);
}
