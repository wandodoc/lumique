import { useState } from 'react';
import { useAuth } from '../context/AuthContext';

// 관리 화면 보호: 로그인(서버 비밀번호와 대조 완료)한 경우에만 자식 화면을 그린다.
// 로그인 전에는 화면도, 그 화면이 불러오는 데이터도 열지 않는다.
export default function RequireAdmin({ children }) {
  const { isAdmin, authStatus, login } = useAuth();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (isAdmin && authStatus === 'ok') return children;

  const wrap = { minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20, background: '#f8fafc' };

  if (authStatus === 'checking') {
    return (
      <div style={{ ...wrap, flexDirection: 'column', gap: 16 }}>
        <div className="loading-spinner" style={{ width: 40, height: 40, borderWidth: 4 }} />
        <div className="loading-text">로그인 상태를 확인하는 중입니다...</div>
        <div className="loading-hint">로딩이 오래 걸리면 새로고침해 주세요.</div>
      </div>
    );
  }

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError('');
    try {
      const ok = await login(password);
      if (!ok) { setError('비밀번호가 일치하지 않습니다.'); setPassword(''); }
    } catch (err) {
      setError(err?.message || '서버에 연결할 수 없습니다.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={wrap}>
      <form onSubmit={handleSubmit} style={{ width: 'min(100%, 380px)', background: '#fff', border: '1px solid #e2e8f0', borderRadius: 16, padding: 24, display: 'grid', gap: 12, boxShadow: '0 8px 24px rgba(15, 23, 42, .06)' }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 800, color: '#0f172a' }}>관리자 로그인</h1>
          <p style={{ margin: '6px 0 0', fontSize: 13, color: '#64748b', lineHeight: 1.5 }}>이 화면은 관리자만 볼 수 있습니다. 관리자 비밀번호를 입력해 주세요.</p>
        </div>
        {authStatus === 'error' && !error && (
          <div style={{ fontSize: 12, color: '#b45309', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '8px 10px' }}>서버에서 로그인 정보를 확인하지 못했습니다. 네트워크를 확인한 뒤 다시 로그인해 주세요.</div>
        )}
        <input type="password" value={password} onChange={event => setPassword(event.target.value)} placeholder="비밀번호 입력" autoFocus autoComplete="current-password" aria-label="관리자 비밀번호"
          style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', borderRadius: 10, border: `1px solid ${error ? '#ef4444' : '#cbd5e1'}`, fontSize: 16, outline: 'none' }} />
        {error && <div style={{ fontSize: 13, color: '#dc2626' }}>{error}</div>}
        <button type="submit" disabled={busy || !password} style={{ height: 46, borderRadius: 10, border: 'none', background: '#111827', color: '#fff', fontSize: 15, fontWeight: 800, cursor: busy ? 'default' : 'pointer', opacity: busy || !password ? 0.6 : 1 }}>{busy ? '확인 중…' : '로그인'}</button>
      </form>
    </div>
  );
}
