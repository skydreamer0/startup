const paths = {
    pill: 'M5.5 9.3 9.3 5.5a6.5 6.5 0 0 1 9.2 9.2l-3.8 3.8a6.5 6.5 0 0 1-9.2-9.2ZM8.5 7.5l8 8',
    home: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    stock: 'm3 7 9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4m-9 4v10',
    draft: 'M6 3h10l3 4v14H6zM9 10h7M9 14h5',
    check: 'm4 8 4 4 7-7M9 17h11',
    return: 'M9 5 4 9l5 4M4 9h10a5 5 0 0 1 0 10h-3',
    users: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-8 8c0-6 4-7 8-7s8 1 8 7',
    time: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18Zm0 4v5l3 2',
    file: 'M6 3h9l3 3v15H6zM9 10h6M9 14h6',
    shop: 'M3 9h18l-2-6H5zm2 0v12h14V9M8 21v-6h5v6',
    arrow: 'M4 12h16m-6-6 6 6-6 6',
    info: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18Zm0 7v6m0-9v.1',
    warning: 'm12 3 10 18H2zM12 9v5m0 3v.1',
    menu: 'M3 6h18M3 12h18M3 18h18',
    right: 'm9 5 7 7-7 7',
    down: 'm6 9 6 6 6-6',
    left: 'm15 5-7 7 7 7',
    list: 'M4 5h3v3H4zM10 6h10M4 11h3v3H4zM10 12h10M4 17h3v3H4zM10 18h10',
    batch: 'm4 8 8-4 8 4-8 4zM4 12l8 4 8-4M4 16l8 4 8-4',
    search: 'M20 20l-5-5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
    close: 'm6 6 12 12M18 6 6 18',
    plus: 'M12 4v16M4 12h16',
    edit: 'm5 15-1 5 5-1L20 8l-4-4zM13 7l4 4',
    tag: 'M3 4h8l10 10-7 7L3 10zM7 7h.01',
    chart: 'M3 3v18h18M7 16v-4m5 4V7m5 9v-6',
    lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
    message: 'M3 4h18v13H9l-6 4z',
    logout: 'M9 4H4v16h5M9 12h12m-5-5 5 5-5 5',
    sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2',
    moon: 'M20.5 13A8.5 8.5 0 0 1 11 3.5a9 9 0 1 0 9.5 9.5',
} as const;

export type WorkstationIconName = keyof typeof paths;

export function WorkstationIcon({ name, size = 20 }: { name: WorkstationIconName; size?: number }) {
    return (
        <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
            <path d={paths[name]} />
        </svg>
    );
}
