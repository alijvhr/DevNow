/** Pure helpers for TokenUsagePopover: number formatting and skill grouping. */
export type Skill = { name: string; source: string; plugin: string | null; tokens: number };

/** 950 -> "950", 12_345 -> "12.3k", 2_400_000 -> "2.4M". */
export function formatTokens(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return '0';
    if (value >= 999_500) return `${(value / 1_000_000).toFixed(1)}M`;
    if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 99_950 ? 0 : 1)}k`;
    return String(Math.round(value));
}

export const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Groups by plugin (null plugin -> "User/Project"), largest group first, items largest first. */
export function groupByPlugin<T extends { plugin: string | null; tokens: number }>(items: T[]) {
    const groups = new Map<string, T[]>();
    for (const item of items) {
        const key = item.plugin ?? 'User/Project';
        groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    const sum = (list: T[]) => list.reduce((total, item) => total + item.tokens, 0);
    return [...groups]
        .map(([plugin, list]) => ({ plugin, tokens: sum(list), items: [...list].sort((a, b) => b.tokens - a.tokens) }))
        .sort((a, b) => b.tokens - a.tokens);
}

/** Percent widths for the stacked bar: used categories first, then free space; sums to <= 100. */
export function barSegments(categories: { id: string; kind: string; tokens: number }[], max: number) {
    if (!(max > 0)) return [];
    return categories
        .filter((category) => (category.kind === 'used' || category.kind === 'free') && category.tokens > 0)
        .sort((a, b) => Number(a.kind === 'free') - Number(b.kind === 'free'))
        .map((category) => ({ ...category, percent: Math.min(100, (category.tokens / max) * 100) }));
}
