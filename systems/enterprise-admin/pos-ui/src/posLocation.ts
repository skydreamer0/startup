/** Same build base for SPA navigation, reloads and auxiliary POS windows. */
export function posLocation(path:'/'|'/login'|'/customer-display', base:string=import.meta.env.BASE_URL) {
  return base.replace(/\/+$/, '') + path;
}
