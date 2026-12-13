import { useContext, useState, useSyncExternalStore } from 'react';
import { currentAuthGeneration, subscribeAuthGeneration } from '../../api/authSession';
import { AuthContext } from '../../hooks/authContext';

export function usePostedMode() {
  const auth = useContext(AuthContext);
  const [selectedReader, setSelectedReader] = useState<string | null>(null);
  const generation = useSyncExternalStore(subscribeAuthGeneration, currentAuthGeneration, currentAuthGeneration);
  const reader = auth?.user?.id && generation + ':' + auth.user.id;
  const allowed = auth && !auth.loading && reader &&
    ['read:reports','read:products','read:shifts'].every(permission => auth.hasPermission(permission));
  const active = Boolean(allowed && selectedReader === reader);
  const switcher = allowed ? <button className="btn btn-primary posted-margin-switch" type="button"
    onClick={() => setSelectedReader(active ? null : reader)}>
    {active ? '返回目前成本估算' : '核對已過帳毛利與庫存'}
  </button> : null;
  return { active, switcher };
}
