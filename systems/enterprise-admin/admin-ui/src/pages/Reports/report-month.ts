// The store's operating month is Taipei's calendar month, not UTC or browser-local.
const taipeiMonth = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit',
});
export function currentTaipeiReportMonth() {
    return taipeiMonth.format(new Date());
}
