import { posLocation } from '../posLocation';
import { isImeKey } from '../lib/ime';
import { useEffect, useRef, useState } from 'react';
import { loginAdminV1, loginPosStaffV1 } from '../api/contract-client.generated';
import { decodeIdentity, identityPayloadV1, loginSchema, readAdminLoginV1 } from '../../../packages/contracts/src/v1/identity';
import { readStaffLogin, staffLoginBody } from '../../../packages/contracts/src/v1/till';
import brandMarkLight from '../assets/brand/flow-capsule-v1/mark-light.svg?no-inline';

export default function POSLoginPage() {
  const [code, setCode] = useState('');
  const [manager,setManager] = useState(false);
  const [password,setPassword]=useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const mounted = useRef(false);
  const activeRequest = useRef<{ controller: AbortController; previousToken: string | null } | null>(null);
  const focusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mounted.current = true;
    inputRef.current?.focus();
    return () => {
      mounted.current = false;
      activeRequest.current?.controller.abort();
      activeRequest.current = null;
      if (focusTimer.current !== null) clearTimeout(focusTimer.current);
      focusTimer.current = null;
    };
  }, []);

  async function handleLogin(employeeCode: string) {
    if (!employeeCode.trim() || (manager&&!password) || !mounted.current || activeRequest.current) return;
    if (focusTimer.current !== null) clearTimeout(focusTimer.current);
    focusTimer.current = null;
    const request = { controller: new AbortController(), previousToken: localStorage.getItem('pos_accessToken') };
    activeRequest.current = request;
    const ownsResult = () => mounted.current && activeRequest.current === request
      && !request.controller.signal.aborted
      && localStorage.getItem('pos_accessToken') === request.previousToken;
    setLoading(true);
    setError('');
    try {
      const subject = employeeCode.trim();
      const options = { signal: request.controller.signal };
      // A kiosk never owns or persists a manager's refresh token.
      let token: string;
      if (manager) {
        const body = decodeIdentity(loginSchema, { email: subject, password });
        token = readAdminLoginV1(identityPayloadV1(await loginAdminV1(body, options)), subject).accessToken;
      } else {
        const body = staffLoginBody.parse({ employeeCode: subject });
        token = readStaffLogin(identityPayloadV1(await loginPosStaffV1(body, options))).accessToken;
      }
      if (!ownsResult()) return;
      if (!/^\S+$/.test(token)) throw new Error('Invalid login response');
      localStorage.setItem('pos_accessToken', token);
      window.location.href = posLocation('/');
    } catch {
      if (!ownsResult()) return;
      setError(manager?'登入失敗，請確認帳號與密碼':'登入失敗，請確認員工代碼後再試');
      setCode('');setPassword('');
      focusTimer.current = setTimeout(() => {
        focusTimer.current = null;
        if (mounted.current && !activeRequest.current
            && localStorage.getItem('pos_accessToken') === request.previousToken) inputRef.current?.focus();
      }, 50);
    } finally {
      if (activeRequest.current === request) {
        activeRequest.current = null;
        if (mounted.current) setLoading(false);
      }
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' && !isImeKey(e.nativeEvent)) handleLogin(code);
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', background: 'var(--bg-app)', fontFamily: 'Inter, sans-serif' }}>
      <div style={{ background: 'var(--bg-card)', borderRadius: 'var(--radius-lg)', padding: '48px 44px', width: 400, boxShadow: 'var(--shadow-lg)', textAlign: 'center', border: '1.5px solid var(--border)' }}>
        <img src={brandMarkLight} alt="" width={68} height={68} style={{ display: 'block', margin: '0 auto 20px', borderRadius: 22 }} />
        <h2 style={{ margin: '0 0 4px', fontSize: 22, fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '-0.01em' }}>PharmaSaaS POS</h2>
        <p style={{ margin: '0 0 6px', color: 'var(--text-muted)', fontSize: 13 }}>健康生活藥局</p>
        <p style={{ margin: '0 0 28px', color: 'var(--text-muted)', fontSize: 13 }}>
          {manager?'請使用門市帳號及密碼登入':'請掃描員工條碼或輸入員工代碼登入'}
        </p>

        <input
          ref={inputRef}
          data-testid="login-employee-code-input"
          aria-label={manager?'電子信箱':'員工條碼 / 員工代碼'}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={manager?'電子信箱':'員工條碼 / 員工代碼'}
          disabled={loading}
          style={{
            width: '100%', padding: '13px 16px', fontSize: 15,
            border: `1.5px solid ${error ? 'var(--danger)' : 'var(--border)'}`,
            borderRadius: 'var(--radius-sm)', boxSizing: 'border-box',
            textAlign: 'center', background: 'var(--bg-app)', color: 'var(--text-primary)',
            outline: 'none',
          }}
        />

        {manager && <label>密碼 <input type="password" autoComplete="current-password" value={password} disabled={loading} onKeyDown={handleKeyDown} onChange={e=>setPassword(e.target.value)}/></label>}

        {error && (
          <div role="alert" style={{ color: 'var(--danger)', fontSize: 13, marginTop: 10, background: 'var(--danger-bg)', padding: '8px 12px', borderRadius: 'var(--radius-xs)' }}>
            {error}
          </div>
        )}

        <button
          type="button"
          data-testid="login-submit-button"
          onClick={() => handleLogin(code)}
          disabled={loading || !code.trim() || (manager&&!password)}
          style={{
            marginTop: 14, width: '100%', padding: '14px', border: 'none',
            borderRadius: 'var(--radius-full)',
            background: loading || !code.trim() ? 'var(--border)' : 'linear-gradient(135deg, #D97706, #F59E0B)',
            color: loading || !code.trim() ? 'var(--text-muted)' : '#fff',
            fontSize: 15, fontWeight: 800,
            cursor: loading || !code.trim() ? 'not-allowed' : 'pointer',
            boxShadow: loading || !code.trim() ? 'none' : '0 4px 14px rgba(217,119,6,0.35)',
          }}
        >
          {loading ? '登入中...' : '登入 →'}
        </button>
        <button type="button" disabled={loading} onClick={()=>{setManager(!manager);setCode('');setPassword('');setError('');}}>{manager?'改用員工條碼':'門市帳號密碼登入'}</button>
      </div>
    </div>
  );
}
